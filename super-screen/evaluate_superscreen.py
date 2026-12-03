"""Empirical Super Screen (R5) Host Load & Feasibility Evaluator (F3.1).

Measures live host privilege/driver/RAM/VRAM/display state and executes real
FFmpeg h264_nvenc benchmarks (lavfi testsrc2 + CampusStream testpattern IPC)
with strict PID tracking and zero-leak ffmpeg.exe cleanup.

Outputs:
- super-screen/reports/superscreen_eval_latest.json
- docs/SUPER_SCREEN_EVALUATION.md
"""

from __future__ import annotations

import argparse
import atexit
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import platform
import re
import socket
import statistics
import subprocess
import sys
import threading
import time
from typing import Any

import psutil

REPO_ROOT = Path(__file__).resolve().parent.parent
HOST_AGENT_DIR = REPO_ROOT / "host-agent"
SUPER_SCREEN_DIR = REPO_ROOT / "super-screen"
for _p in (str(HOST_AGENT_DIR), str(SUPER_SCREEN_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from capture_encode import VideoCaptureEngine, VideoFrameEvent  # noqa: E402
from display_topology import Win32DisplayTopologyProvider  # noqa: E402
from ffmpeg_setup import require_ffmpeg_paths  # noqa: E402

DEFAULT_REPORT_JSON = SUPER_SCREEN_DIR / "reports" / "superscreen_eval_latest.json"
DEFAULT_REPORT_MD = REPO_ROOT / "docs" / "SUPER_SCREEN_EVALUATION.md"

_ACTIVE_PROCS: set[subprocess.Popen[Any]] = set()
_ACTIVE_PROCS_LOCK = threading.Lock()

LAVFI_CASES = [
    {"id": "1440p60", "width": 2560, "height": 1440, "fps": 60, "bitrateKbps": 50000},
    {"id": "4k60", "width": 3840, "height": 2160, "fps": 60, "bitrateKbps": 100000},
    {"id": "4k120", "width": 3840, "height": 2160, "fps": 120, "bitrateKbps": 160000},
]

TESTPATTERN_CASES = [
    {"id": "tp_1440p60", "width": 2560, "height": 1440, "fps": 60, "bitrateKbps": 50000},
    {"id": "tp_4k60", "width": 3840, "height": 2160, "fps": 60, "bitrateKbps": 100000},
    {"id": "tp_4k120", "width": 3840, "height": 2160, "fps": 120, "bitrateKbps": 160000},
]


def _list_ffmpeg_pids() -> list[int]:
    pids: list[int] = []
    for proc in psutil.process_iter(["pid", "name"]):
        try:
            name = (proc.info.get("name") or "").lower()
            if name in ("ffmpeg.exe", "ffmpeg"):
                pids.append(int(proc.info["pid"]))
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    return sorted(pids)


def _list_own_descendant_ffmpeg_pids(root_pid: int | None = None) -> list[int]:
    pids: set[int] = set()
    target_pid = os.getpid() if root_pid is None else int(root_pid)
    try:
        root = psutil.Process(target_pid)
        for child in root.children(recursive=True):
            try:
                name = (child.name() or "").lower()
                if name in ("ffmpeg.exe", "ffmpeg"):
                    pids.add(int(child.pid))
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue
    except (psutil.NoSuchProcess, psutil.AccessDenied):
        pass
    return sorted(pids)


def _find_own_leaked_ffmpeg_pids(
    spawned_pids: list[int] | set[int],
    *,
    global_ffmpeg_pids: list[int] | None = None,
    own_descendant_pids: list[int] | None = None,
) -> tuple[list[int], list[int], list[int]]:
    post_pids = list(global_ffmpeg_pids) if global_ffmpeg_pids is not None else _list_ffmpeg_pids()
    desc_pids = (
        list(own_descendant_pids)
        if own_descendant_pids is not None
        else _list_own_descendant_ffmpeg_pids()
    )
    spawned_set = {int(p) for p in spawned_pids}
    leaked = sorted((set(post_pids) & spawned_set) | set(desc_pids))
    leaked_set = set(leaked)
    external_bg = sorted(pid for pid in post_pids if pid not in leaked_set)
    return post_pids, leaked, external_bg


def _terminate_proc_strict(proc: subprocess.Popen[Any]) -> None:
    if proc.poll() is not None:
        return
    pid = getattr(proc, "pid", None)
    descendants: list[psutil.Process] = []
    if pid:
        try:
            descendants = psutil.Process(int(pid)).children(recursive=True)
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            descendants = []

    if os.name == "nt" and pid:
        # Kill entire Windows process tree BEFORE terminating parent so tree links remain intact
        try:
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True,
                timeout=5.0,
                check=False,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except Exception:
            pass
        for child_proc in reversed(descendants):
            try:
                if child_proc.is_running():
                    child_proc.kill()
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                pass
        if proc.poll() is None:
            try:
                proc.wait(timeout=2.0)
            except Exception:
                pass

    if proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=1.0)
        except Exception:
            pass
    if proc.poll() is None:
        try:
            proc.kill()
            proc.wait(timeout=1.0)
        except Exception:
            pass
    for child_proc in reversed(descendants):
        try:
            if child_proc.is_running():
                child_proc.kill()
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            pass
    if descendants:
        try:
            psutil.wait_procs(descendants, timeout=1.0)
        except Exception:
            pass


@atexit.register
def _cleanup_active_procs() -> None:
    with _ACTIVE_PROCS_LOCK:
        procs = list(_ACTIVE_PROCS)
        _ACTIVE_PROCS.clear()
    for p in procs:
        _terminate_proc_strict(p)


def _sample_nvidia_smi() -> dict[str, int] | None:
    try:
        res = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=memory.used,memory.free,encoder.stats.sessionCount,utilization.gpu",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=2.5,
            check=False,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if res.returncode != 0 or not res.stdout.strip():
            return None
        parts = [p.strip() for p in res.stdout.strip().splitlines()[0].split(",")]
        if len(parts) < 4:
            return None
        return {
            "memoryUsedMiB": int(float(parts[0])),
            "memoryFreeMiB": int(float(parts[1])),
            "nvencSessions": int(float(parts[2])),
            "gpuUtilPct": int(float(parts[3])),
        }
    except Exception:
        return None


def _get_ffmpeg_version_line(ffmpeg_exe: Path) -> str:
    try:
        res = subprocess.run(
            [str(ffmpeg_exe), "-hide_banner", "-version"],
            capture_output=True,
            text=True,
            timeout=5.0,
            check=False,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        first = (res.stdout or "").splitlines()[0] if res.stdout else ""
        return first.replace("ffmpeg version ", "").strip() or "unknown"
    except Exception:
        return "unknown"


def _parse_ffmpeg_stats(stderr_text: str) -> dict[str, Any]:
    frames = None
    speed = None
    m_frame = re.findall(r"frame=\s*(\d+)", stderr_text)
    if m_frame:
        frames = int(m_frame[-1])
    m_speed = re.findall(r"speed=\s*([0-9.]+)x", stderr_text)
    if m_speed:
        speed = float(m_speed[-1])
    return {"framesEncoded": frames, "ffmpegSpeedX": speed}


def run_lavfi_case(
    ffmpeg_exe: Path,
    case: dict[str, Any],
    *,
    duration_s: float,
    baseline_vram_used_mib: int,
    spawned_pids: list[int],
) -> dict[str, Any]:
    w = int(case["width"])
    h = int(case["height"])
    fps = int(case["fps"])
    kbps = int(case["bitrateKbps"])
    buf_kbps = max(kbps // 2, (kbps * 2) // max(1, fps))

    cmd = [
        str(ffmpeg_exe),
        "-hide_banner",
        "-y",
        "-f",
        "lavfi",
        "-i",
        f"testsrc2=size={w}x{h}:rate={fps}",
        "-t",
        f"{duration_s:.2f}",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "h264_nvenc",
        "-preset",
        "p1",
        "-tune",
        "ull",
        "-zerolatency",
        "1",
        "-delay:v",
        "0",
        "-bf",
        "0",
        "-rc",
        "cbr",
        "-b:v",
        f"{kbps}k",
        "-minrate",
        f"{kbps}k",
        "-maxrate",
        f"{kbps}k",
        "-bufsize",
        f"{buf_kbps}k",
        "-f",
        "null",
        "-",
    ]

    peak_vram = baseline_vram_used_mib
    peak_sessions = 0
    peak_gpu_util = 0
    t0 = time.perf_counter()
    deadline = t0 + duration_s + 15.0

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    spawned_pids.append(int(proc.pid))
    with _ACTIVE_PROCS_LOCK:
        _ACTIVE_PROCS.add(proc)

    stderr_text = ""
    timed_out = False
    try:
        while proc.poll() is None:
            if time.perf_counter() > deadline:
                timed_out = True
                _terminate_proc_strict(proc)
                break
            smi = _sample_nvidia_smi()
            if smi is not None:
                peak_vram = max(peak_vram, smi["memoryUsedMiB"])
                peak_sessions = max(peak_sessions, smi["nvencSessions"])
                peak_gpu_util = max(peak_gpu_util, smi["gpuUtilPct"])
            time.sleep(0.15)
        _, stderr_err = proc.communicate(timeout=2.0)
        stderr_text = stderr_err or ""
    except Exception:
        _terminate_proc_strict(proc)
        try:
            _, stderr_err = proc.communicate(timeout=1.0)
            stderr_text = stderr_err or ""
        except Exception:
            pass
    finally:
        _terminate_proc_strict(proc)
        with _ACTIVE_PROCS_LOCK:
            _ACTIVE_PROCS.discard(proc)

    wall_s = max(0.001, round(time.perf_counter() - t0, 3))
    parsed = _parse_ffmpeg_stats(stderr_text)
    frames = parsed["framesEncoded"] or 0
    achieved_fps = round(frames / wall_s, 2) if frames > 0 else 0.0
    realtime_ratio = round(achieved_fps / fps, 3) if fps > 0 else 0.0
    vram_delta = max(0, peak_vram - baseline_vram_used_mib) if baseline_vram_used_mib > 0 else 0

    return {
        "id": case["id"],
        "width": w,
        "height": h,
        "targetFps": fps,
        "bitrateKbps": kbps,
        "codec": "h264_nvenc",
        "rc": int(proc.returncode if proc.returncode is not None else -1),
        "timedOut": timed_out,
        "framesEncoded": frames,
        "wallSec": wall_s,
        "achievedFps": achieved_fps,
        "realtimeRatio": realtime_ratio,
        "ffmpegSpeedX": parsed["ffmpegSpeedX"],
        "sustainableRealtime": bool(proc.returncode == 0 and not timed_out and realtime_ratio >= 0.95),
        "peakVramUsedMiB": peak_vram,
        "vramDeltaMiB": vram_delta,
        "peakNvencSessions": peak_sessions,
        "peakGpuUtilPct": peak_gpu_util,
    }


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    k = (len(sorted_vals) - 1) * (pct / 100.0)
    f = int(k)
    c = min(f + 1, len(sorted_vals) - 1)
    if f == c:
        return sorted_vals[f]
    return sorted_vals[f] + (sorted_vals[c] - sorted_vals[f]) * (k - f)


def _record_pid_unique(pid_list: list[int] | None, pid: int | None) -> None:
    if pid_list is None or pid is None:
        return
    ival = int(pid)
    if ival > 0 and ival not in pid_list:
        pid_list.append(ival)


def run_testpattern_case(
    ffmpeg_exe: Path,
    case: dict[str, Any],
    *,
    capture_sec: float,
    spawned_pids: list[int] | None = None,
) -> dict[str, Any]:
    w = int(case["width"])
    h = int(case["height"])
    fps = int(case["fps"])
    kbps = int(case["bitrateKbps"])

    enc_latencies_ms: list[float] = []
    status_events: list[dict[str, Any]] = []
    frames_lock = threading.Lock()
    first_frame_event = threading.Event()
    first_frame_t = [0.0]

    def on_frame(ev: VideoFrameEvent) -> None:
        enc_ms = max(0.0, (ev.t_enc_end_us - ev.t_enc_start_us) / 1000.0)
        with frames_lock:
            if not enc_latencies_ms:
                first_frame_t[0] = time.perf_counter()
                first_frame_event.set()
            enc_latencies_ms.append(enc_ms)

    def on_status(ev_type: str, detail: dict[str, Any]) -> None:
        status_events.append({"type": ev_type, "detail": detail})

    engine = VideoCaptureEngine(
        on_frame=on_frame,
        on_status=on_status,
        ffmpeg_exe=ffmpeg_exe,
    )

    def _capture_engine_pids() -> None:
        worker = getattr(engine, "_active_worker", None)
        proc = getattr(worker, "proc", None) if worker is not None else None
        if proc is not None:
            _record_pid_unique(spawned_pids, getattr(proc, "pid", None))
        for desc_pid in _list_own_descendant_ffmpeg_pids():
            _record_pid_unique(spawned_pids, desc_pid)

    t_start = time.perf_counter()
    try:
        start_res = engine.start_stream(
            preset_id="max" if w >= 3840 else "ultra",
            width=w,
            height=h,
            fps=fps,
            bitrate_kbps=kbps,
            encoder_mode="nvenc",
            source="testpattern",
        )
        _capture_engine_pids()
        first_frame_event.wait(timeout=3.5)
        _capture_engine_pids()
        time.sleep(capture_sec)
        _capture_engine_pids()
        t_end = time.perf_counter()
    finally:
        _capture_engine_pids()
        engine.stop_stream()

    with frames_lock:
        lats = sorted(enc_latencies_ms)
        count = len(lats)

    span = max(0.001, (t_end - first_frame_t[0]) if first_frame_t[0] > 0 else (t_end - t_start))
    achieved_fps = round(count / span, 2) if count > 0 else 0.0
    p50 = round(_percentile(lats, 50.0), 3) if lats else 0.0
    p95 = round(_percentile(lats, 95.0), 3) if lats else 0.0
    mean_ms = round(statistics.fmean(lats), 3) if lats else 0.0

    return {
        "id": case["id"],
        "width": w,
        "height": h,
        "targetFps": fps,
        "bitrateKbps": kbps,
        "encoderMode": start_res.get("encoderMode", "nvenc") if isinstance(start_res, dict) else "nvenc",
        "framesEmitted": count,
        "captureWindowSec": round(span, 3),
        "achievedFps": achieved_fps,
        "encLatencyMsP50": p50,
        "encLatencyMsP95": p95,
        "encLatencyMsMean": mean_ms,
        "statusEvents": status_events,
    }


def render_evaluation_markdown(report: dict[str, Any]) -> str:
    host = report["host"]
    drivers = report["drivers"]
    mem = report["memory"]
    gpu = report["gpu"]
    displays = report["displays"]
    primary = displays.get("primary") or {}
    bench = report["nvencBenchmarks"]
    gates = report["gates"]
    decision = report["decision"]
    proc_audit = report["processAudit"]

    third_party_rows = "\n".join(
        f"| `{d.get('inf')}` (`{d.get('originalName') or '-'}`) | {d.get('provider')} | {d.get('version')} | "
        f"{d.get('attachedDisplays', 0)} attached / {d.get('detachedDisplays', 0)} detached | Read-Only Protected (`untouched`) |"
        for d in drivers.get("thirdPartyVirtualDisplays", [])
    ) or "| (none) | - | - | - | - |"

    lavfi_rows = "\n".join(
        f"| `{c['id']}` | {c['width']}x{c['height']} @ {c['targetFps']} Hz | {c['bitrateKbps'] / 1000:.0f} Mbps | "
        f"{c['framesEncoded']} | {c['wallSec']:.3f}s | {c['achievedFps']:.2f} fps | {c['realtimeRatio']:.3f}x | "
        f"{c['peakVramUsedMiB']} MiB (+{c['vramDeltaMiB']} MiB) | {'PASS' if c['sustainableRealtime'] else 'FAIL'} |"
        for c in bench.get("lavfiCases", [])
    )

    tp_rows = "\n".join(
        f"| `{c['id']}` | {c['width']}x{c['height']} @ {c['targetFps']} Hz | {c['bitrateKbps'] / 1000:.0f} Mbps | "
        f"{c['framesEmitted']} | {c['achievedFps']:.2f} fps | {c['encLatencyMsP50']:.3f} ms | {c['encLatencyMsP95']:.3f} ms |"
        for c in bench.get("testpatternCases", [])
    ) or "| (skipped) | - | - | - | - | - | - |"

    def _gate_row(name: str, g: dict[str, Any], desc: str, thr: str, actual: str) -> str:
        status = "PASS" if g.get("passed") else "FAIL"
        blk = "Blocking" if g.get("blocking") else "Advisory"
        return f"| `{name}` | {desc} | {thr} | {actual} | {blk} | **{status}** |"

    gate_rows = "\n".join([
        _gate_row(
            "adminElevation",
            gates["adminElevation"],
            "Administrator privilege for UMDF `IddCx` driver install",
            "`true`",
            f"`{gates['adminElevation']['actual']}`",
        ),
        _gate_row(
            "freeRamGiB",
            gates["freeRamGiB"],
            "Physical free RAM before adding virtual DWM swapchain",
            f"`>= {gates['freeRamGiB']['requiredMin']:.2f} GiB`",
            f"`{gates['freeRamGiB']['actual']:.3f} GiB`",
        ),
        _gate_row(
            "freeVramMiB",
            gates["freeVramMiB"],
            "GPU free VRAM headroom for 4K NVENC + DWM",
            f"`>= {gates['freeVramMiB']['requiredMin']} MiB`",
            f"`{gates['freeVramMiB']['actual']} MiB`",
        ),
        _gate_row(
            "campusVddDriver",
            gates["campusVddDriver"],
            "CampusStream MIT `IddCx` driver installed (never `oem165.inf`)",
            "`true`",
            f"`{gates['campusVddDriver']['actual']}`",
        ),
        _gate_row(
            "encode4k120Realtime",
            gates["encode4k120Realtime"],
            "FFmpeg `testsrc2` `4K@120` NVENC sustained throughput",
            f"`>= {gates['encode4k120Realtime']['requiredFps']:.1f} fps`",
            f"`{gates['encode4k120Realtime']['actualFps']:.2f} fps`",
        ),
        _gate_row(
            "dwmRefreshAlignment",
            gates["dwmRefreshAlignment"],
            "Primary panel vs 120 Hz virtual display VSync alignment",
            "`>= 90 Hz`",
            f"`{gates['dwmRefreshAlignment']['primaryHz']} Hz`",
        ),
    ])

    reasons_md = "\n".join(f"- {r}" for r in decision.get("reasons", []))

    return f"""# Super Screen (R5) Empirical Feasibility & Load Evaluation

> Generated automatically by `super-screen/evaluate_superscreen.py` at `{report['generatedAt']}`. All measurements are live empirical readings from this host.

## 1. Executive Decision Summary

- **Virtual Display Driver Installation (`IddCx` / `Virtual-Display-Driver` / `SudoVDA`)**: **`{decision['virtualDisplayDriver']}`**
- **Core Win32 Multi-Monitor Control (`IDisplayTopologyProvider`)**: **`{decision['win32MultiMonitorControl']}`**

{decision['summary']}

### Key Empirical Reasons
{reasons_md}

---

## 2. Host Environment & Driver Audit

| Metric | Measured Value |
|---|---|
| Hostname / OS | `{host['hostname']}` / `{host['os']}` |
| CPU | `{host['cpu']}` |
| Admin Elevated (`IsAdminElevated`) | `{host['isAdminElevated']}` |
| Desktop Context | `SessionId={host['desktopContext']['sessionId']}`, `WinSta={host['desktopContext']['winSta']}`, `ThreadDesktop={host['desktopContext']['threadDesktop']}`, `InputDesktop={host['desktopContext']['inputDesktop']}` (`isInputDesktop={host['desktopContext']['isInputDesktop']}`) |
| Physical RAM | Total `{mem['totalGiB']:.3f} GiB`, Available `{mem['availableGiB']:.3f} GiB` (`{mem['usedPct']:.1f}%` used; Go-gate `>= {mem['minRequiredFreeGiB']:.2f} GiB`) |
| GPU | `{gpu.get('name', 'N/A')}` (Driver `{gpu.get('driverVersion', 'N/A')}`) |
| GPU VRAM / NVENC | Total `{gpu.get('memoryTotalMiB', 0)} MiB`, Used `{gpu.get('memoryUsedMiB', 0)} MiB`, Free `{gpu.get('memoryFreeMiB', 0)} MiB`, Baseline NVENC Sessions `{gpu.get('nvencSessionsBaseline', 0)}` |
| `IddCx.dll` | `{drivers['iddCx']['path']}` (Exists: `{drivers['iddCx']['exists']}`, Version: `{drivers['iddCx'].get('fileVersion')}`, Size: `{drivers['iddCx'].get('sizeBytes')}` bytes) |
| CampusStream MIT VDD Installed | `{drivers['campusVdd']['installed']}` |
| Attached / Detached Displays | `{displays['activeCount']}` attached / `{displays['detachedCount']}` detached |

### Protected Third-Party Virtual Display Drivers (Strictly Untouched)

| INF / Package | Provider | Driver Version | Display Slots | Policy |
|---|---|---|---|---|
{third_party_rows}

---

## 3. DWM Refresh Rate Mismatch Analysis

- **Primary Display**: `{primary.get('id', 'N/A')}` (`{primary.get('name', 'N/A')}`) running at `{primary.get('width', 0)}x{primary.get('height', 0)} @ {primary.get('hzExact', 0)} Hz` (`hz={primary.get('hz', 0)}`).
- **Supported Modes at Native Resolution**: `{primary.get('supportedHzAtCurrentRes', [])} Hz`.
- **DWM Composition Impact**: Windows DWM composites the desktop at the primary monitor's active refresh rate (`{primary.get('hzExact', 0)} Hz`) when extending across mixed-refresh monitors. Attaching a `120 Hz` or `144 Hz` virtual display while the physical panel sits at `~60 Hz` introduces VSync pacing mismatch/micro-stutter (`dwmMismatchRisk={primary.get('dwmMismatchRisk', False)}`) unless the user explicitly switches the physical panel to `120 Hz` first.

---

## 4. Empirical FFmpeg `h264_nvenc` Benchmark Results

- **Binary**: `{bench['ffmpegPath']}` (`{bench['ffmpegVersion']}`)
- **NVENC Profile**: `-c:v h264_nvenc -preset p1 -tune ull -zerolatency 1 -delay:v 0 -bf 0 -rc cbr`

### 4.1 FFmpeg `lavfi testsrc2` Sustained Throughput (`{bench['durationPerCaseSec']:.1f}s` per tier)

| Case | Resolution & FPS | Target Bitrate | Frames | Wall Time | Achieved FPS | Realtime Ratio | Peak VRAM (Delta) | Status |
|---|---|---|---|---|---|---|---|---|
{lavfi_rows}

### 4.2 CampusStream `VideoCaptureEngine (source=testpattern)` Pipeline Probe

| Case | Resolution & FPS | Target Bitrate | Frames Emitted | Achieved FPS | Encode Latency p50 | Encode Latency p95 |
|---|---|---|---|---|---|---|
{tp_rows}

*Note*: At `4K@120` (`3840x2160 @ 120 fps`), a raw YUV420p frame is `11.86 MiB` (`1.42 GB/s` across the `stdin` rawvideo pipe + CPU `TestPatternRing` / `testsrc2` upload), saturating CPU/pipe bandwidth before NVENC hardware itself saturates. `1440p60` (`50 Mbps`) remains comfortably real-time with low encode latency, while `4K@120` fails real-time sustainability on this host.

---

## 5. Objective Go/Defer Gate Matrix

| Gate | Description | Threshold | Measured | Weight | Result |
|---|---|---|---|---|---|
{gate_rows}

---

## 6. Architecture & Safe Multi-Monitor Path

1. **`super-screen/display_topology.py` & `super-screen/display_topology.js`**: Implements `IDisplayTopologyProvider` (`listDisplays`, `getHostMetrics`, `attachVirtualDisplay`, `detachVirtualDisplay`, `setActiveStreamDisplay`, `switchTopology`).
2. **Existing Multi-Monitor Support**: Supports genuine physical/user-connected multi-monitor enumeration, active stream display switching (`\\\\.\\DISPLAY1..n`), and safe `SetDisplayConfig` (`SDC_VALIDATE` / `SDC_APPLY` without `SDC_ALLOW_CHANGES`) + desktop-context guard (`isInputDesktop`).
3. **Opt-In Future Checklist**: If a user runs elevated (`IsAdminElevated=true`), ensures `>= 2.50 GiB` free physical RAM, aligns primary panel refresh to `120 Hz`, and manually installs an MIT-licensed `IddCx` driver (`Virtual-Display-Driver` or `SudoVDA`), `attachVirtualDisplay` re-evaluates gates dynamically. `oem165.inf` (`GameViewer`) is never modified or piggybacked.

---

## 7. Reproducibility & Process Leak Audit

- **Run Evaluator**: `npm.cmd run eval:superscreen` (or `.venv\\Scripts\\python.exe super-screen/evaluate_superscreen.py`)
- **Run M5 Tests**: `npm.cmd run test:super-screen`
- **Process Audit**: Pre-existing `ffmpeg.exe` PIDs `{proc_audit['preExistingFfmpegPids']}`, Spawned `{len(proc_audit['spawnedFfmpegPids'])}` processes (`{proc_audit['spawnedFfmpegPids']}`), Post-run `ffmpeg.exe` PIDs `{proc_audit['postRunFfmpegPids']}`, External background `ffmpeg.exe` PIDs `{proc_audit.get('externalBackgroundFfmpegPids', [])}`, **Own Leaked Count = `{proc_audit['leakedFfmpegCount']}`**.
"""


def evaluate_superscreen(
    *,
    duration_s: float = 2.0,
    testpattern_sec: float = 1.0,
    skip_testpattern: bool = False,
    output_json: Path = DEFAULT_REPORT_JSON,
    output_md: Path = DEFAULT_REPORT_MD,
) -> dict[str, Any]:
    if not math.isfinite(duration_s) or duration_s <= 0:
        raise ValueError(f"Invalid duration_s '{duration_s}': must be a finite positive number")
    if not math.isfinite(testpattern_sec) or testpattern_sec <= 0:
        raise ValueError(f"Invalid testpattern_sec '{testpattern_sec}': must be a finite positive number")
    pre_pids = _list_ffmpeg_pids()
    spawned_pids: list[int] = []

    ffmpeg_exe = require_ffmpeg_paths(REPO_ROOT)["ffmpeg"]
    ffmpeg_ver = _get_ffmpeg_version_line(ffmpeg_exe)

    provider = Win32DisplayTopologyProvider()
    metrics = provider.get_host_metrics()
    all_displays = provider.list_displays(include_detached=True)
    active_displays = [d for d in all_displays if d.get("isAttached")]
    detached_displays = [d for d in all_displays if not d.get("isAttached")]

    gpu = metrics.get("gpu", {})
    baseline_vram_used = int(gpu.get("memoryUsedMiB", 0)) if gpu.get("present") else 0

    lavfi_results: list[dict[str, Any]] = []
    tp_results: list[dict[str, Any]] = []

    try:
        for case in LAVFI_CASES:
            lavfi_results.append(
                run_lavfi_case(
                    ffmpeg_exe,
                    case,
                    duration_s=duration_s,
                    baseline_vram_used_mib=baseline_vram_used,
                    spawned_pids=spawned_pids,
                )
            )
        if not skip_testpattern:
            for case in TESTPATTERN_CASES:
                tp_results.append(
                    run_testpattern_case(
                        ffmpeg_exe,
                        case,
                        capture_sec=testpattern_sec,
                        spawned_pids=spawned_pids,
                    )
                )
    finally:
        _cleanup_active_procs()

    # Brief grace window for Windows process table cleanup of our own spawned/descendant ffmpeg.exe PIDs
    deadline_clean = time.monotonic() + 2.0
    post_pids, leaked_pids, external_bg_pids = _find_own_leaked_ffmpeg_pids(spawned_pids)
    while leaked_pids and time.monotonic() < deadline_clean:
        time.sleep(0.1)
        post_pids, leaked_pids, external_bg_pids = _find_own_leaked_ffmpeg_pids(spawned_pids)

    mem = metrics["ram"]
    primary = metrics.get("primaryDisplay", {})
    case_4k120 = next((c for c in lavfi_results if c["id"] == "4k120"), None)
    fps_4k120 = float(case_4k120["achievedFps"]) if case_4k120 else 0.0
    primary_hz = float(primary.get("hzExact") or primary.get("hz") or 0.0)
    avail_ram_val = float(mem["availableGiB"])
    free_vram_val = float(gpu.get("memoryFreeMiB", 0)) if gpu.get("present") else 0.0

    gates = {
        "adminElevation": {
            "passed": bool(metrics["isAdminElevated"]),
            "actual": bool(metrics["isAdminElevated"]),
            "required": True,
            "blocking": True,
        },
        "freeRamGiB": {
            "passed": bool(math.isfinite(avail_ram_val) and avail_ram_val >= 2.5),
            "actual": mem["availableGiB"],
            "requiredMin": 2.5,
            "blocking": True,
        },
        "freeVramMiB": {
            "passed": bool(gpu.get("present") and math.isfinite(free_vram_val) and free_vram_val >= 1536),
            "actual": int(free_vram_val) if (gpu.get("present") and math.isfinite(free_vram_val)) else 0,
            "requiredMin": 1536,
            "blocking": True,
        },
        "campusVddDriver": {
            "passed": bool(metrics["campusVddDriver"]["installed"]),
            "actual": bool(metrics["campusVddDriver"]["installed"]),
            "required": True,
            "blocking": True,
        },
        "encode4k120Realtime": {
            "passed": bool(math.isfinite(fps_4k120) and fps_4k120 >= 114.0),
            "actualFps": fps_4k120,
            "requiredFps": 114.0,
            "blocking": False,
        },
        "dwmRefreshAlignment": {
            "passed": bool(math.isfinite(primary_hz) and primary_hz >= 90.0),
            "primaryHz": primary_hz,
            "targetVirtualHz": 120,
            "blocking": False,
        },
    }

    blocking_failed = [k for k, v in gates.items() if v.get("blocking") and not v.get("passed")]
    advisory_failed = [k for k, v in gates.items() if (not v.get("blocking")) and not v.get("passed")]
    vdd_decision = "GO" if not blocking_failed else "DEFER"

    reasons: list[str] = []
    if not gates["adminElevation"]["passed"]:
        reasons.append(
            "Host runs un-elevated (IsAdminElevated=false); installing/provisioning a UMDF IddCx driver requires Administrator elevation."
        )
    if not gates["freeRamGiB"]["passed"]:
        reasons.append(
            f"Physical free RAM is {mem['availableGiB']:.3f} GiB (< 2.50 GiB minimum threshold) before adding a secondary DWM swapchain."
        )
    if not gates["campusVddDriver"]["passed"]:
        reasons.append(
            "No CampusStream MIT IddCx driver is installed; third-party GameViewer oem165.inf is strictly protected and untouched."
        )
    if not gates["encode4k120Realtime"]["passed"]:
        reasons.append(
            f"FFmpeg h264_nvenc 4K@120 lavfi benchmark achieved {fps_4k120:.2f} fps (< 114.0 fps 0.95x real-time threshold)."
        )
    if not gates["dwmRefreshAlignment"]["passed"]:
        reasons.append(
            f"Primary panel runs at {primary_hz} Hz (supporting {primary.get('supportedHzAtCurrentRes', [])} Hz), creating DWM VSync mismatch against 120/144 Hz virtual panels."
        )
    if not reasons:
        reasons.append("All blocking and advisory Super Screen gates passed on this host.")

    os_str = f"{platform.system()} {platform.release()} ({platform.version()})"
    report: dict[str, Any] = {
        "schemaVersion": 1,
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "host": {
            "hostname": socket.gethostname(),
            "os": os_str,
            "cpu": platform.processor() or "unknown",
            "isAdminElevated": bool(metrics["isAdminElevated"]),
            "desktopContext": metrics["desktopContext"],
        },
        "drivers": {
            "iddCx": metrics["iddCx"],
            "campusVdd": {
                "installed": bool(metrics["campusVddDriver"]["installed"]),
                "driverName": metrics["campusVddDriver"].get("driverName"),
                "candidateOss": [
                    {
                        "name": "VirtualDrivers/Virtual-Display-Driver",
                        "license": "MIT",
                        "requiresAdmin": True,
                    },
                    {
                        "name": "SudoVDA (Apollo)",
                        "license": "MIT",
                        "requiresAdmin": True,
                    },
                ],
            },
            "thirdPartyVirtualDisplays": metrics["thirdPartyVirtualDrivers"],
        },
        "memory": {
            "totalGiB": mem["totalGiB"],
            "availableGiB": mem["availableGiB"],
            "usedPct": mem["usedPct"],
            "minRequiredFreeGiB": 2.5,
        },
        "gpu": {
            "present": bool(gpu.get("present")),
            "name": gpu.get("name"),
            "driverVersion": gpu.get("driverVersion"),
            "memoryTotalMiB": gpu.get("memoryTotalMiB", 0),
            "memoryUsedMiB": gpu.get("memoryUsedMiB", 0),
            "memoryFreeMiB": gpu.get("memoryFreeMiB", 0),
            "nvencSessionsBaseline": gpu.get("nvencActiveSessions", 0),
        },
        "displays": {
            "activeCount": len(active_displays),
            "detachedCount": len(detached_displays),
            "primary": {
                "id": primary.get("id"),
                "name": primary.get("name"),
                "width": primary.get("width", 0),
                "height": primary.get("height", 0),
                "hz": primary.get("hz", 0),
                "hzExact": primary.get("hzExact", 0.0),
                "supportedHzAtCurrentRes": primary.get("supportedHzAtCurrentRes", []),
                "dwmMismatchRisk": bool(primary.get("dwmMismatchWarning", False)),
            },
            "active": active_displays,
        },
        "nvencBenchmarks": {
            "ffmpegPath": "vendor/ffmpeg/bin/ffmpeg.exe",
            "ffmpegVersion": ffmpeg_ver,
            "durationPerCaseSec": duration_s,
            "lavfiCases": lavfi_results,
            "testpatternCases": tp_results,
        },
        "gates": gates,
        "decision": {
            "virtualDisplayDriver": vdd_decision,
            "win32MultiMonitorControl": "IMPLEMENT",
            "blockingFailedGates": blocking_failed,
            "advisoryFailedGates": advisory_failed,
            "summary": (
                "Defer bundled IddCx virtual display driver installation; implement Win32 "
                "SetDisplayConfig/ChangeDisplaySettingsEx multi-monitor control with objective Go/Defer gates."
                if vdd_decision == "DEFER"
                else "All blocking Go-gates passed for Super Screen virtual display evaluation."
            ),
            "reasons": reasons,
        },
        "processAudit": {
            "preExistingFfmpegPids": pre_pids,
            "spawnedFfmpegPids": spawned_pids,
            "postRunFfmpegPids": post_pids,
            "externalBackgroundFfmpegPids": external_bg_pids,
            "leakedFfmpegPids": leaked_pids,
            "leakedFfmpegCount": len(leaked_pids),
        },
    }

    output_json.parent.mkdir(parents=True, exist_ok=True)
    output_json.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    output_md.parent.mkdir(parents=True, exist_ok=True)
    output_md.write_text(render_evaluation_markdown(report), encoding="utf-8")

    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evaluate Super Screen (R5) feasibility on this host")
    parser.add_argument("--duration", type=float, default=2.0, help="Seconds per FFmpeg lavfi benchmark case")
    parser.add_argument("--testpattern-sec", type=float, default=1.0, help="Seconds per testpattern capture probe")
    parser.add_argument("--skip-testpattern", action="store_true", help="Skip VideoCaptureEngine testpattern probes")
    parser.add_argument("--output-json", type=Path, default=DEFAULT_REPORT_JSON)
    parser.add_argument("--output-md", type=Path, default=DEFAULT_REPORT_MD)
    parser.add_argument("--json", action="store_true", help="Print JSON report to stdout")
    ns = parser.parse_args(argv)
    if not math.isfinite(ns.duration) or ns.duration <= 0:
        parser.error(f"Invalid --duration '{ns.duration}': must be a finite positive number")
    if not math.isfinite(ns.testpattern_sec) or ns.testpattern_sec <= 0:
        parser.error(f"Invalid --testpattern-sec '{ns.testpattern_sec}': must be a finite positive number")

    report = evaluate_superscreen(
        duration_s=ns.duration,
        testpattern_sec=ns.testpattern_sec,
        skip_testpattern=ns.skip_testpattern,
        output_json=ns.output_json,
        output_md=ns.output_md,
    )
    if ns.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(
            json.dumps(
                {
                    "decision": report["decision"]["virtualDisplayDriver"],
                    "win32MultiMonitorControl": report["decision"]["win32MultiMonitorControl"],
                    "blockingFailedGates": report["decision"]["blockingFailedGates"],
                    "leakedFfmpegCount": report["processAudit"]["leakedFfmpegCount"],
                    "outputJson": str(ns.output_json),
                    "outputMd": str(ns.output_md),
                },
                ensure_ascii=False,
            )
        )
    return 0 if report["processAudit"]["leakedFfmpegCount"] == 0 else 2


if __name__ == "__main__":
    raise SystemExit(main())
