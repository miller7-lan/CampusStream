"""Platform screen capture, low-latency encoding, overlapped swap & Secure Desktop."""

from __future__ import annotations

from collections import deque
import ctypes
from ctypes import wintypes
from dataclasses import dataclass, replace
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
from typing import Any, Callable

from clock import qpc_us, sleep_until_us
from ffmpeg_setup import require_ffmpeg_paths
from nal_parser import AccessUnitCleaner, NutStreamReader, ParsedAccessUnit
from presets import StreamPreset, resolve_preset
from test_pattern import TestPatternRing

if sys.platform == "darwin":
    from capture_darwin import avfoundation_input, macos_supports_cbr, videotoolbox_encoder
    from display_darwin import get_display_by_id
else:
    from display_win32 import get_display_by_id
    from input_win32 import ERROR_ACCESS_DENIED, get_input_desktop_name, is_pid_elevated

DEFAULT_SOURCE = "avfoundation" if sys.platform == "darwin" else "ddagrab"
HARDWARE_ENCODER = "videotoolbox" if sys.platform == "darwin" else "nvenc"

_SECURE_DESKTOP_RE = re.compile(
    r"887a0026|DXGI_ERROR_ACCESS_LOST|AcquireNextFrame failed|Desktop duplication access denied",
    re.IGNORECASE,
)
_DUPLICATE_LIMIT_RE = re.compile(
    r"DXGI_ERROR_NOT_CURRENTLY_AVAILABLE|887a0027|DuplicateOutput",
    re.IGNORECASE,
)
_SCALE_CUDA_ERR_RE = re.compile(r"scale_cuda|hwmap|Impossible to convert between", re.IGNORECASE)
_NVENC_ERR_RE = re.compile(
    r"nvenc|nvcuda|OpenEncodeSessionEx|No capable devices|Cannot load|InitializeEncoder",
    re.IGNORECASE,
)
_VIDEOTOOLBOX_ERR_RE = re.compile(
    r"videotoolbox|VTCompression|kVT|Error initializing output stream|"
    r"prio_speed|constant_bit_rate|Unrecognized option|Option not found|"
    r"Error setting option|Error while opening encoder",
    re.IGNORECASE,
)
_DARWIN_PERMISSION_ERR_RE = re.compile(
    r"Operation not permitted|not authorized|permission denied|screen\s*recording|TCC|kTCC",
    re.IGNORECASE,
)

_JOB_LOCK = threading.Lock()
_FFMPEG_JOB_HANDLE: int | None = None


def _get_ffmpeg_job_object() -> int | None:
    """Create a singleton Win32 Job Object with KILL_ON_JOB_CLOSE so child ffmpeg.exe never orphans."""
    global _FFMPEG_JOB_HANDLE
    if sys.platform != "win32":
        return None
    with _JOB_LOCK:
        if _FFMPEG_JOB_HANDLE is not None:
            return _FFMPEG_JOB_HANDLE
        try:
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

            class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
                _fields_ = [
                    ("PerProcessUserTimeLimit", ctypes.c_int64),
                    ("PerJobUserTimeLimit", ctypes.c_int64),
                    ("LimitFlags", wintypes.DWORD),
                    ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t),
                    ("ActiveProcessLimit", wintypes.DWORD),
                    ("Affinity", ctypes.c_size_t),
                    ("PriorityClass", wintypes.DWORD),
                    ("SchedulingClass", wintypes.DWORD),
                ]

            class IO_COUNTERS(ctypes.Structure):
                _fields_ = [
                    ("ReadOperationCount", ctypes.c_uint64),
                    ("WriteOperationCount", ctypes.c_uint64),
                    ("OtherOperationCount", ctypes.c_uint64),
                    ("ReadTransferCount", ctypes.c_uint64),
                    ("WriteTransferCount", ctypes.c_uint64),
                    ("OtherTransferCount", ctypes.c_uint64),
                ]

            class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
                _fields_ = [
                    ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
                    ("IoInfo", IO_COUNTERS),
                    ("ProcessMemoryLimit", ctypes.c_size_t),
                    ("JobMemoryLimit", ctypes.c_size_t),
                    ("PeakProcessMemoryUsed", ctypes.c_size_t),
                    ("PeakJobMemoryUsed", ctypes.c_size_t),
                ]

            job = kernel32.CreateJobObjectW(None, None)
            if not job:
                return None
            info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
            info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            ok = kernel32.SetInformationJobObject(
                job,
                9,  # JobObjectExtendedLimitInformation
                ctypes.byref(info),
                ctypes.sizeof(info),
            )
            if not ok:
                kernel32.CloseHandle(job)
                return None
            _FFMPEG_JOB_HANDLE = int(job)
            return _FFMPEG_JOB_HANDLE
        except Exception:
            return None


def _assign_proc_to_job(proc: subprocess.Popen[bytes]) -> None:
    if sys.platform != "win32":
        return
    job = _get_ffmpeg_job_object()
    if not job:
        return
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        handle = getattr(proc, "_handle", None)
        if handle:
            kernel32.AssignProcessToJobObject(wintypes.HANDLE(job), wintypes.HANDLE(int(handle)))
    except Exception:
        pass


@dataclass(frozen=True)
class VideoFrameEvent:
    seq: int
    is_keyframe: bool
    codec: str
    width: int
    height: int
    preset_id: str
    t_cap_us: int
    t_enc_start_us: int
    t_enc_end_us: int
    payload: bytes

    def to_meta_dict(self) -> dict[str, Any]:
        return {
            "seq": self.seq,
            "isKeyframe": self.is_keyframe,
            "codec": self.codec,
            "width": self.width,
            "height": self.height,
            "presetId": self.preset_id,
            "tCapUs": self.t_cap_us,
            "tEncStartUs": self.t_enc_start_us,
            "tEncEndUs": self.t_enc_end_us,
            "payloadBytes": len(self.payload),
        }


def wire_codec_name(encoder_codec: str) -> str:
    c = encoder_codec.lower()
    return "hevc" if ("hevc" in c or "265" in c) else "h264"


def build_ffmpeg_command(
    *,
    ffmpeg_exe: Path | str,
    preset: StreamPreset,
    source: str = DEFAULT_SOURCE,
    output_idx: int = 0,
    src_width: int = 2560,
    src_height: int = 1440,
    use_cpu_encoder: bool = False,
    use_scale_cuda: bool = True,
) -> list[str]:
    """Construct the low-latency FFmpeg capture-to-NUT command."""
    w, h, fps, kbps = preset.width, preset.height, preset.fps, preset.bitrate_kbps
    gop_seconds = max(1, min(5, int(getattr(preset, "gop_seconds", 3) or 3)))
    gop = max(30, fps * gop_seconds)
    buf_kbps = max(kbps, (kbps * 2) // max(1, fps))
    nvenc_preset = str(getattr(preset, "nvenc_preset", "p2") or "p2").strip().lower()
    if nvenc_preset not in ("p1", "p2", "p3", "p4"):
        nvenc_preset = "p2"

    encoder = "libx264" if use_cpu_encoder else preset.codec
    if encoder == "libx264":
        use_cpu_encoder = True
    is_hevc = "hevc" in encoder.lower()
    bsf_name = "hevc_mp4toannexb" if is_hevc else "h264_mp4toannexb"

    cmd: list[str] = [str(ffmpeg_exe), "-hide_banner", "-loglevel", "error"]

    if source == "testpattern":
        cmd.extend([
            "-f", "rawvideo",
            "-pix_fmt", "yuv420p",
            "-s", f"{w}x{h}",
            "-r", str(fps),
            "-i", "pipe:0",
            "-pix_fmt", "yuv420p" if use_cpu_encoder else "nv12",
        ])
    elif sys.platform == "darwin" and source == "avfoundation":
        cmd.extend(avfoundation_input(output_idx, preset, cpu=use_cpu_encoder))
    elif sys.platform != "darwin" and source == "ddagrab":
        needs_scale = (w != src_width) or (h != src_height)
        dda = f"ddagrab=output_idx={int(output_idx)}:framerate={fps}:draw_mouse=1:output_fmt=bgra:dup_frames=1"
        if not needs_scale and not use_cpu_encoder:
            # Pure zero-copy D3D11 GPU surface directly into NVENC (avoids broken hwmap=direct:cuda on Windows)
            fg = dda
            cmd.extend(["-init_hw_device", "d3d11va", "-filter_complex", fg])
        else:
            out_pix = "yuv420p" if use_cpu_encoder else "nv12"
            scale_part = f"scale={w}:{h}:flags=bilinear," if needs_scale else ""
            fg = f"{dda},hwdownload,format=bgra,{scale_part}format={out_pix}"
            cmd.extend(["-init_hw_device", "d3d11va"])
            if needs_scale:
                cmd.extend(["-filter_threads", "4", "-filter_complex_threads", "4"])
            cmd.extend(["-filter_complex", fg])
    else:
        raise ValueError(f"Unsupported capture source '{source}'; expected '{DEFAULT_SOURCE}' or 'testpattern'")

    if use_cpu_encoder:
        cmd.extend([
            "-c:v", "libx264",
            "-preset", "ultrafast",
            "-tune", "zerolatency",
            "-bf", "0",
            "-g", str(gop),
            "-keyint_min", str(gop),
            "-x264-params", f"repeat-headers=1:aud=1:vbv-maxrate={kbps}:vbv-bufsize={buf_kbps}",
            "-colorspace", "bt709",
            "-color_primaries", "bt709",
            "-color_trc", "bt709",
            "-color_range", "tv",
            "-b:v", f"{kbps}k",
            "-maxrate", f"{kbps}k",
            "-bufsize", f"{buf_kbps}k",
        ])
    elif sys.platform == "darwin":
        cmd.extend(videotoolbox_encoder(preset, gop, supports_cbr=macos_supports_cbr()))
    else:
        is_vbr = (preset.rc or "cbr").strip().lower() == "vbr"
        cmd.extend([
            "-c:v", encoder,
            "-profile:v", "main" if is_hevc else "high",
            "-preset", nvenc_preset,
            "-tune", "ull",
            "-zerolatency", "1",
            "-delay:v", "0",
            "-bf", "0",
            "-dpb_size", "1",
        ])
        if is_vbr:
            max_kbps = min(250_000, max(kbps, int(round(kbps * 1.5))))
            vbr_buf_kbps = max(max_kbps, (max_kbps * 2) // max(1, fps))
            cq_val = "23" if is_hevc else "22"
            cmd.extend([
                "-rc", "vbr",
                "-cq", cq_val,
                "-b:v", f"{kbps}k",
                "-maxrate", f"{max_kbps}k",
                "-bufsize", f"{vbr_buf_kbps}k",
            ])
        else:
            cmd.extend([
                "-rc", "cbr",
                "-b:v", f"{kbps}k",
                "-minrate", f"{kbps}k",
                "-maxrate", f"{kbps}k",
                "-bufsize", f"{buf_kbps}k",
            ])
        cmd.extend([
            "-spatial-aq", "1",
            "-aq-strength", "8",
            "-colorspace", "bt709",
            "-color_primaries", "bt709",
            "-color_trc", "bt709",
            "-color_range", "tv",
            "-g", str(gop),
            "-keyint_min", str(gop),
            "-forced-idr", "1",
            "-no-scenecut", "1",
            "-aud", "1",
        ])

    cmd.extend([
        "-bsf:v", bsf_name,
        "-fflags", "+nobuffer+flush_packets",
    ])
    # FFmpeg's videotoolboxenc rejects -constant_bit_rate 1 when AV_CODEC_FLAG_LOW_DELAY
    # is set; videotoolbox_encoder() already enforces -realtime 1 -prio_speed 1 -bf 0.
    if not (sys.platform == "darwin" and not use_cpu_encoder):
        cmd.extend(["-flags", "low_delay"])
    cmd.extend([
        "-max_delay", "0",
        "-f", "nut",
        "-flush_packets", "1",
        "pipe:1",
    ])
    return cmd


class _EncoderWorker:
    """Single FFmpeg subprocess instance with feeder (optional), reader, and stderr monitor."""

    def __init__(
        self,
        *,
        worker_id: int,
        cmd: list[str],
        preset: StreamPreset,
        source: str,
        use_cpu: bool,
        pattern_ring: TestPatternRing | None,
        on_au: Callable[[_EncoderWorker, ParsedAccessUnit, int, int, int], None],
        on_exit: Callable[[_EncoderWorker, int | None, str], None],
        ready_or_exit_event: threading.Event | None = None,
    ) -> None:
        self.worker_id = worker_id
        self.cmd = cmd
        self.preset = preset
        self.source = source
        self.use_cpu = use_cpu
        self._pattern_ring = pattern_ring
        self._on_au = on_au
        self._on_exit = on_exit

        self._stop = threading.Event()
        self.first_keyframe_event = threading.Event()
        self.exited_event = threading.Event()
        self.ready_or_exit_event = ready_or_exit_event or threading.Event()
        self.stderr_lines: list[str] = []
        self._ts_queue: deque[tuple[int, int]] = deque(maxlen=64)
        self._ts_lock = threading.Lock()
        self._stream_start_us = qpc_us()
        self.frames_emitted = 0
        self.last_frame_mono = time.monotonic()

        creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self.proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE if source == "testpattern" else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
            creationflags=creation_flags,
        )
        _assign_proc_to_job(self.proc)

        self._threads: list[threading.Thread] = []
        if source == "testpattern" and pattern_ring is not None:
            t_feed = threading.Thread(target=self._feeder_loop, name=f"PatternFeed-{worker_id}", daemon=True)
            self._threads.append(t_feed)
            t_feed.start()

        t_err = threading.Thread(target=self._stderr_loop, name=f"FFErr-{worker_id}", daemon=True)
        t_out = threading.Thread(target=self._reader_loop, name=f"FFOut-{worker_id}", daemon=True)
        self._err_thread = t_err
        self._threads.extend([t_err, t_out])
        t_err.start()
        t_out.start()

    def _feeder_loop(self) -> None:
        assert self.proc.stdin is not None
        assert self._pattern_ring is not None
        fps = max(1, self.preset.fps)
        step_us = 1_000_000 // fps
        t0 = qpc_us()
        idx = 0
        try:
            while not self._stop.is_set():
                if idx == 0:
                    frame_bytes = self._pattern_ring.get_frame(0)
                    split = max(0, len(frame_bytes) - 4096)
                    if split > 0:
                        self.proc.stdin.write(frame_bytes[:split])
                    t_cap = qpc_us()
                    self.proc.stdin.write(frame_bytes[split:])
                    self.proc.stdin.flush()
                    t_enc_start = qpc_us()
                    with self._ts_lock:
                        self._ts_queue.append((t_cap, t_enc_start))
                    idx = 1
                    deadline = time.monotonic() + 0.35
                    while (
                        not self._stop.is_set()
                        and not self.exited_event.is_set()
                        and not self.first_keyframe_event.is_set()
                        and not self.stderr_lines
                        and time.monotonic() < deadline
                    ):
                        self.first_keyframe_event.wait(timeout=0.01)
                    t0 = qpc_us()
                    continue

                target_us = t0 + idx * step_us
                now_us = qpc_us()
                if now_us - target_us > step_us:
                    t0 = now_us - idx * step_us
                else:
                    sleep_until_us(target_us)
                if self._stop.is_set():
                    break
                frame_bytes = self._pattern_ring.get_frame(idx)
                t_cap = qpc_us()
                self.proc.stdin.write(frame_bytes)
                self.proc.stdin.flush()
                t_enc_start = qpc_us()
                with self._ts_lock:
                    self._ts_queue.append((t_cap, t_enc_start))
                idx += 1
        except (BrokenPipeError, OSError, ValueError):
            pass
        finally:
            try:
                self.proc.stdin.close()
            except Exception:
                pass

    def _stderr_loop(self) -> None:
        assert self.proc.stderr is not None
        try:
            while True:
                line = self.proc.stderr.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").strip()
                if text:
                    self.stderr_lines.append(text)
        except Exception:
            pass

    def _reader_loop(self) -> None:
        assert self.proc.stdout is not None
        codec_kind = wire_codec_name(self.preset.codec if not self.use_cpu else "libx264")
        cleaner = AccessUnitCleaner(codec_kind)
        reader = NutStreamReader(self.proc.stdout)
        extradata_seeded = False
        try:
            for hint_kf, raw_pkt, t_end_us in reader.iter_packets():
                if self._stop.is_set():
                    break
                if not extradata_seeded and reader.extradata:
                    cleaner.seed_extradata(reader.extradata)
                    extradata_seeded = True
                au = cleaner.process_au(raw_pkt, hint_keyframe=hint_kf)
                if au is None:
                    continue

                if self.source == "testpattern":
                    with self._ts_lock:
                        if self._ts_queue:
                            t_cap_us, t_enc_start_us = self._ts_queue.popleft()
                        else:
                            t_enc_start_us = max(self._stream_start_us, t_end_us - 1500)
                            t_cap_us = max(self._stream_start_us, t_enc_start_us - 500)
                else:
                    t_enc_start_us = max(self._stream_start_us, t_end_us - 2000)
                    t_cap_us = max(self._stream_start_us, t_enc_start_us - 1000)

                self.frames_emitted += 1
                self.last_frame_mono = time.monotonic()
                if au.is_keyframe:
                    self.first_keyframe_event.set()
                    self.ready_or_exit_event.set()
                self._on_au(self, au, t_cap_us, t_enc_start_us, t_end_us)
        except Exception as exc:
            self.stderr_lines.append(f"ReaderError: {exc}")
        finally:
            rc = None
            try:
                rc = self.proc.poll()
                if rc is None and not self._stop.is_set():
                    rc = self.proc.wait(timeout=1.0)
            except Exception:
                pass
            if self._err_thread.is_alive() and threading.current_thread() is not self._err_thread:
                self._err_thread.join(timeout=0.2)
            try:
                if not self._stop.is_set():
                    err_text = "\n".join(self.stderr_lines[-20:])
                    self._on_exit(self, rc, err_text)
            finally:
                self.exited_event.set()
                self.ready_or_exit_event.set()

    def stop(self) -> None:
        self._stop.set()
        self.ready_or_exit_event.set()
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
        except Exception:
            pass
        try:
            if self.proc.poll() is None:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=0.6)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
                    self.proc.wait(timeout=0.5)
        except Exception:
            pass
        for t in self._threads:
            if t.is_alive() and threading.current_thread() is not t:
                t.join(timeout=0.5)
        self.exited_event.set()


class VideoCaptureEngine:
    """Manages live/testpattern video streaming, overlapped preset swap, IDR, and Secure Desktop."""

    def __init__(
        self,
        *,
        on_frame: Callable[[VideoFrameEvent], None],
        on_status: Callable[[str, dict[str, Any]], None],
        ffmpeg_exe: Path | str | None = None,
        display_resolver: Callable[[str | None], dict[str, Any]] | None = None,
        desktop_probe_fn: Callable[[], tuple[str | None, int]] | None = None,
    ) -> None:
        self._on_frame = on_frame
        self._on_status = on_status
        self._ffmpeg_exe = Path(ffmpeg_exe) if ffmpeg_exe else require_ffmpeg_paths()["ffmpeg"]
        self._display_resolver = display_resolver or get_display_by_id
        if sys.platform != "darwin":
            self._desktop_probe_fn = desktop_probe_fn or get_input_desktop_name
            self._self_elevated, _, _ = is_pid_elevated(os.getpid())

        self._lock = threading.RLock()
        self._swap_op_lock = threading.Lock()
        self._seq = 0
        self._worker_counter = 0
        self._active_worker: _EncoderWorker | None = None
        self._startup_in_progress = False
        self._stopping_workers: dict[_EncoderWorker, threading.Thread] = {}
        self._inflight_candidates: set[_EncoderWorker] = set()
        self._pending_displaced_workers: set[_EncoderWorker] = set()
        self._inflight_swap_events: set[threading.Event] = set()
        self._streaming = False
        self._stopping = False

        self._display_id: str | None = None
        self._output_idx: int = 0
        self._src_width: int = 2560
        self._src_height: int = 1440
        self._source: str = DEFAULT_SOURCE
        self._encoder_mode: str = "auto"  # "auto" | "nvenc" | "cpu"
        self._use_cpu_active: bool = False
        self._use_scale_cuda: bool = True
        self._preset: StreamPreset | None = None
        self._pattern_ring: TestPatternRing | None = None
        self._pattern_rings: dict[tuple[int, int], TestPatternRing] = {}

        self._secure_desktop_active: bool = False
        self._monitor_thread: threading.Thread | None = None
        self._monitor_stop = threading.Event()

    @property
    def is_streaming(self) -> bool:
        with self._lock:
            return self._streaming

    @property
    def active_preset(self) -> StreamPreset | None:
        with self._lock:
            return self._preset

    @property
    def active_encoder_mode(self) -> str:
        with self._lock:
            return "cpu" if self._use_cpu_active else HARDWARE_ENCODER

    def _emit_status(self, event_type: str, detail: dict[str, Any]) -> None:
        try:
            self._on_status(event_type, detail)
        except Exception:
            pass

    def _get_or_build_pattern_ring(self, width: int, height: int) -> TestPatternRing:
        key = (width, height)
        cached = self._pattern_rings.get(key)
        if cached is not None:
            self._pattern_ring = cached
            return cached
        ring = TestPatternRing(width, height, num_frames=12)
        if len(self._pattern_rings) >= 4:
            self._pattern_rings.clear()
        self._pattern_rings[key] = ring
        self._pattern_ring = ring
        return ring

    def _next_seq(self) -> int:
        with self._lock:
            s = self._seq
            self._seq += 1
            return s

    def _spawn_worker(
        self,
        preset: StreamPreset,
        *,
        use_cpu: bool,
        use_scale_cuda: bool,
    ) -> _EncoderWorker:
        with self._lock:
            self._worker_counter += 1
            wid = self._worker_counter
        ring = (
            self._get_or_build_pattern_ring(preset.width, preset.height)
            if self._source == "testpattern"
            else None
        )
        cmd = build_ffmpeg_command(
            ffmpeg_exe=self._ffmpeg_exe,
            preset=preset,
            source=self._source,
            output_idx=self._output_idx,
            src_width=self._src_width,
            src_height=self._src_height,
            use_cpu_encoder=use_cpu,
            use_scale_cuda=use_scale_cuda,
        )
        return _EncoderWorker(
            worker_id=wid,
            cmd=cmd,
            preset=preset,
            source=self._source,
            use_cpu=use_cpu,
            pattern_ring=ring,
            on_au=self._handle_worker_au,
            on_exit=self._handle_worker_exit,
        )

    def _handle_worker_au(
        self,
        worker: _EncoderWorker,
        au: ParsedAccessUnit,
        t_cap_us: int,
        t_enc_start_us: int,
        t_enc_end_us: int,
    ) -> None:
        with self._lock:
            if worker is not self._active_worker:
                return
            preset = worker.preset
            codec = wire_codec_name("libx264" if worker.use_cpu else preset.codec)
            seq = self._seq
            self._seq += 1

        self._on_frame(
            VideoFrameEvent(
                seq=seq,
                is_keyframe=au.is_keyframe,
                codec=codec,
                width=preset.width,
                height=preset.height,
                preset_id=preset.id,
                t_cap_us=t_cap_us,
                t_enc_start_us=t_enc_start_us,
                t_enc_end_us=t_enc_end_us,
                payload=au.payload,
            )
        )

    def _stop_worker_async(self, worker: _EncoderWorker) -> None:
        def _runner() -> None:
            try:
                worker.stop()
            finally:
                with self._lock:
                    self._stopping_workers.pop(worker, None)

        t = threading.Thread(target=_runner, name=f"StopWorker-{worker.worker_id}", daemon=True)
        with self._lock:
            self._stopping_workers[worker] = t
        t.start()

    def _emit_darwin_permission_denied(self, err_text: str) -> PermissionError:
        ffmpeg_path = str(Path(self._ffmpeg_exe).resolve())
        detail_reason = err_text[-400:] if err_text else "Operation not permitted"
        from tcc_darwin import build_tcc_status_payload, format_permission_error
        msg = format_permission_error("screenCapture", binary_path=ffmpeg_path, reason=detail_reason)
        self._emit_status(
            "TCC_PERMISSIONS",
            build_tcc_status_payload(
                denied_binaries=[{
                    "role": "videoCapture",
                    "path": ffmpeg_path,
                    "permission": "screenCapture",
                    "reason": detail_reason,
                }],
            ),
        )
        self._emit_status(
            "CAPTURE_ERROR",
            {
                "code": "PermissionError",
                "permission": "screenCapture",
                "binaryPath": ffmpeg_path,
                "reason": msg,
            },
        )
        return PermissionError(msg)

    def _handle_worker_exit(self, worker: _EncoderWorker, rc: int | None, err_text: str) -> None:
        with self._lock:
            if self._stopping or not self._streaming:
                return
            if self._startup_in_progress:
                return
            if worker is not self._active_worker:
                return

        if sys.platform == "darwin" and self._source == "avfoundation" and _DARWIN_PERMISSION_ERR_RE.search(err_text):
            with self._lock:
                if worker is self._active_worker:
                    self._active_worker = None
                self._streaming = False
                self._monitor_stop.set()
            self._emit_darwin_permission_denied(err_text)
            return

        if self._source == "ddagrab" and self._is_secure_desktop_error(err_text):
            self._enter_secure_desktop(reason=err_text.splitlines()[-1] if err_text else "DXGI_ACCESS_LOST")
            return

        if (
            not worker.use_cpu
            and worker.frames_emitted == 0
            and self._encoder_mode == "auto"
            and (
                (_VIDEOTOOLBOX_ERR_RE.search(err_text) is not None)
                if sys.platform == "darwin"
                else (_NVENC_ERR_RE.search(err_text) or rc not in (0, None))
            )
        ):
            if self._source == "ddagrab" and self._use_scale_cuda and _SCALE_CUDA_ERR_RE.search(err_text):
                with self._lock:
                    self._use_scale_cuda = False
                self._start_active_worker(worker.preset, use_cpu=False, wait_first_frame_s=3.0)
                return
            cpu_preset = replace(worker.preset, codec="libx264")
            with self._lock:
                self._use_cpu_active = True
                self._preset = cpu_preset
            hw_label = "VideoToolbox" if sys.platform == "darwin" else "NVENC"
            self._emit_status(
                "ENCODER_FALLBACK_CPU",
                {"reason": err_text[-400:] if err_text else f"{hw_label} exited with rc={rc}", "codec": "libx264"},
            )
            self._start_active_worker(cpu_preset, use_cpu=True, wait_first_frame_s=3.0)
            return

        with self._lock:
            if worker is self._active_worker:
                self._active_worker = None
            self._streaming = False
            self._monitor_stop.set()
        self._emit_status(
            "CAPTURE_ERROR",
            {
                "reason": err_text[-400:] if err_text else f"Capture worker exited unexpectedly (rc={rc})",
                "rc": rc,
                "framesEmitted": worker.frames_emitted,
            },
        )

    def _is_secure_desktop_error(self, err_text: str) -> bool:
        if _SECURE_DESKTOP_RE.search(err_text or ""):
            return True
        desk, err = self._desktop_probe_fn()
        return err == ERROR_ACCESS_DENIED or (desk is not None and desk.lower() != "default")

    def _enter_secure_desktop(self, reason: str) -> None:
        with self._lock:
            if self._secure_desktop_active:
                return
            self._secure_desktop_active = True
            old = self._active_worker
            self._active_worker = None
        if old is not None:
            self._stop_worker_async(old)

        in_desk, err = self._desktop_probe_fn()
        self._emit_status(
            "SECURE_DESKTOP_ACTIVE",
            {
                "isAdminElevated": self._self_elevated,
                "reason": reason,
                "inputDesktop": in_desk,
                "winerr": err,
            },
        )

    def _monitor_loop(self) -> None:
        while not self._monitor_stop.wait(0.25):
            with self._lock:
                if not self._streaming or self._stopping:
                    return
                source = self._source
                sec_active = self._secure_desktop_active
                active = self._active_worker
                preset = self._preset

            if source != "ddagrab":
                continue

            if sec_active:
                in_desk, err = self._desktop_probe_fn()
                if err == 0 and in_desk is not None and in_desk.lower() == "default":
                    if self._swap_op_lock.acquire(timeout=0.1):
                        try:
                            with self._lock:
                                if not self._streaming or self._stopping or not self._secure_desktop_active:
                                    continue
                                self._secure_desktop_active = False
                                target_preset = self._preset
                                use_cpu = self._use_cpu_active
                            if target_preset is not None:
                                self._emit_status("SECURE_DESKTOP_CLEARED", {"inputDesktop": in_desk})
                                try:
                                    self._start_active_worker(target_preset, use_cpu=use_cpu, wait_first_frame_s=3.0)
                                except Exception as exc:
                                    self._enter_secure_desktop(reason=str(exc))
                        finally:
                            self._swap_op_lock.release()
                continue

            # Signal 3: frame stall > 1500ms + denied/non-default input desktop
            if active is not None and (time.monotonic() - active.last_frame_mono) > 1.5:
                in_desk, err = self._desktop_probe_fn()
                if err == ERROR_ACCESS_DENIED or (in_desk is not None and in_desk.lower() != "default"):
                    self._enter_secure_desktop(reason="frame_stall_with_non_default_desktop")
            elif active is None and preset is not None and not sec_active:
                pass

    def _start_active_worker(
        self,
        preset: StreamPreset,
        *,
        use_cpu: bool,
        wait_first_frame_s: float = 3.0,
    ) -> None:
        cur_preset = preset
        cur_use_cpu = use_cpu
        with self._lock:
            self._startup_in_progress = True
        try:
            while True:
                with self._lock:
                    if self._stopping or not self._streaming:
                        return
                    old_w = self._active_worker
                    self._active_worker = None
                    scale_cuda = self._use_scale_cuda
                if old_w is not None:
                    old_w.stop()

                w = self._spawn_worker(cur_preset, use_cpu=cur_use_cpu, use_scale_cuda=scale_cuda)
                with self._lock:
                    if self._stopping or not self._streaming:
                        stop_immediately = True
                    else:
                        stop_immediately = False
                        self._active_worker = w
                if stop_immediately:
                    w.stop()
                    return

                w.ready_or_exit_event.wait(wait_first_frame_s)
                if w.first_keyframe_event.is_set():
                    return

                with self._lock:
                    displaced = self._active_worker is not None and self._active_worker is not w
                    if self._active_worker is w:
                        self._active_worker = None
                    stop_or_displaced = (
                        self._stopping
                        or not self._streaming
                        or self._secure_desktop_active
                        or displaced
                    )
                w.stop()
                if stop_or_displaced:
                    return

                err_text = "\n".join(w.stderr_lines)
                if sys.platform == "darwin" and self._source == "avfoundation" and _DARWIN_PERMISSION_ERR_RE.search(err_text):
                    perm_exc = self._emit_darwin_permission_denied(err_text)
                    with self._lock:
                        self._streaming = False
                        self._monitor_stop.set()
                    raise perm_exc
                if self._source == "ddagrab" and self._is_secure_desktop_error(err_text):
                    self._enter_secure_desktop(
                        reason=err_text.splitlines()[-1] if err_text else "ddagrab_access_denied"
                    )
                    return
                if (
                    not cur_use_cpu
                    and self._encoder_mode == "auto"
                    and (sys.platform != "darwin" or _VIDEOTOOLBOX_ERR_RE.search(err_text) is not None)
                ):
                    if self._source == "ddagrab" and self._use_scale_cuda and _SCALE_CUDA_ERR_RE.search(err_text):
                        with self._lock:
                            self._use_scale_cuda = False
                        continue
                    cur_use_cpu = True
                    cur_preset = replace(cur_preset, codec="libx264")
                    with self._lock:
                        self._use_cpu_active = True
                        self._preset = cur_preset
                    hw_label = "VideoToolbox" if sys.platform == "darwin" else "NVENC"
                    self._emit_status(
                        "ENCODER_FALLBACK_CPU",
                        {
                            "reason": err_text[-400:] if err_text else f"{hw_label} startup timeout",
                            "codec": "libx264",
                        },
                    )
                    continue
                detail_msg = err_text[-400:] if err_text else "Capture worker failed to emit initial keyframe"
                self._emit_status("CAPTURE_ERROR", {"reason": detail_msg})
                with self._lock:
                    self._streaming = False
                    self._monitor_stop.set()
                raise RuntimeError(f"Capture worker failed to start: {detail_msg}")
        finally:
            with self._lock:
                self._startup_in_progress = False

    def start_stream(
        self,
        *,
        display_id: str | None = None,
        preset_id: str | None = None,
        width: int | None = None,
        height: int | None = None,
        fps: int | None = None,
        bitrate_kbps: int | None = None,
        codec: str | None = None,
        rc: str | None = None,
        gop_seconds: int | None = None,
        nvenc_preset: str | None = None,
        fec_percent: int | None = None,
        encoder_mode: str = "auto",
        source: str = DEFAULT_SOURCE,
    ) -> dict[str, Any]:
        self.stop_stream()

        src = str(source or DEFAULT_SOURCE).lower()
        if src not in (DEFAULT_SOURCE, "testpattern"):
            raise ValueError(f"Unsupported capture source '{source}'; expected '{DEFAULT_SOURCE}' or 'testpattern'")
        mode = str(encoder_mode or "auto").lower()
        if mode not in ("auto", "nvenc", "cpu", HARDWARE_ENCODER):
            raise ValueError(f"Unsupported encoderMode '{encoder_mode}'")

        disp_rect: dict[str, int] | None = None
        output_idx = 0
        resolved_disp_id = display_id
        if src == DEFAULT_SOURCE:
            disp = self._display_resolver(display_id)
            resolved_disp_id = disp["id"]
            disp_rect = disp["rect"]
            if src == "avfoundation":
                disp_rect = {
                    "width": max(128, int(disp["pixelWidth"]) & ~1),
                    "height": max(128, int(disp["pixelHeight"]) & ~1),
                }
                output_idx = int(disp["avfoundationScreenIndex"])
            else:
                output_idx = int(disp.get("ddagrabOutputIdx") or 0)
        else:
            try:
                disp = self._display_resolver(display_id)
                resolved_disp_id = disp["id"]
                disp_rect = disp["rect"]
            except Exception:
                disp_rect = {"x": 0, "y": 0, "width": 2560, "height": 1440}
                resolved_disp_id = display_id or r"\\.\DISPLAY1"

        preset = resolve_preset(
            preset_id,
            width=width,
            height=height,
            fps=fps,
            bitrate_kbps=bitrate_kbps,
            codec=codec,
            rc=rc,
            gop_seconds=gop_seconds,
            nvenc_preset=nvenc_preset,
            fec_percent=fec_percent,
            native_rect=disp_rect,
        )
        if mode == "cpu":
            preset = resolve_preset(
                preset.id,
                width=preset.width,
                height=preset.height,
                fps=preset.fps,
                bitrate_kbps=preset.bitrate_kbps,
                codec="libx264",
                rc=preset.rc,
                gop_seconds=preset.gop_seconds,
                nvenc_preset=preset.nvenc_preset,
                fec_percent=preset.fec_percent,
                native_rect=disp_rect,
            )

        with self._swap_op_lock:
            with self._lock:
                self._stopping = False
                self._streaming = True
                self._display_id = resolved_disp_id
                self._output_idx = output_idx
                self._src_width = int(disp_rect["width"]) if disp_rect else preset.width
                self._src_height = int(disp_rect["height"]) if disp_rect else preset.height
                self._source = src
                self._encoder_mode = mode
                self._use_cpu_active = (mode == "cpu") or (preset.codec == "libx264")
                self._use_scale_cuda = True
                self._preset = preset
                self._secure_desktop_active = False

                self._monitor_stop.clear()
                if sys.platform != "darwin":
                    self._monitor_thread = threading.Thread(
                        target=self._monitor_loop,
                        name="CaptureMonitor",
                        daemon=True,
                    )
                    self._monitor_thread.start()

            self._start_active_worker(preset, use_cpu=self._use_cpu_active, wait_first_frame_s=4.0)
            active_preset = self.active_preset or preset
            return {
                "ok": True,
                "displayId": self._display_id,
                "source": self._source,
                "encoderMode": self.active_encoder_mode,
                "preset": active_preset.to_dict(),
                "secureDesktopActive": self._secure_desktop_active,
            }

    def set_preset(
        self,
        *,
        preset_id: str | None = None,
        width: int | None = None,
        height: int | None = None,
        fps: int | None = None,
        bitrate_kbps: int | None = None,
        codec: str | None = None,
        rc: str | None = None,
        gop_seconds: int | None = None,
        nvenc_preset: str | None = None,
        fec_percent: int | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            if not self._streaming or self._preset is None:
                raise RuntimeError("Cannot set_preset when stream is not running")
            if self._secure_desktop_active:
                return {
                    "ok": False,
                    "secureDesktopActive": True,
                    "error": "SECURE_DESKTOP_ACTIVE",
                    "preset": self._preset.to_dict(),
                }
            cur = self._preset
            keep_current = preset_id is None
            pid = preset_id or cur.id
            native_rect = {"width": self._src_width, "height": self._src_height}
            resolved_codec = (
                "libx264"
                if self._use_cpu_active
                else (codec if codec is not None else (cur.codec if keep_current else None))
            )
            target = resolve_preset(
                pid,
                width=width if width is not None else (cur.width if keep_current else None),
                height=height if height is not None else (cur.height if keep_current else None),
                fps=fps if fps is not None else (cur.fps if keep_current else None),
                bitrate_kbps=(
                    bitrate_kbps
                    if bitrate_kbps is not None
                    else (cur.bitrate_kbps if keep_current else None)
                ),
                codec=resolved_codec,
                rc=rc if rc is not None else (cur.rc if keep_current else None),
                gop_seconds=(
                    gop_seconds
                    if gop_seconds is not None
                    else (cur.gop_seconds if keep_current else None)
                ),
                nvenc_preset=(
                    nvenc_preset
                    if nvenc_preset is not None
                    else (cur.nvenc_preset if keep_current else None)
                ),
                fec_percent=(
                    fec_percent
                    if fec_percent is not None
                    else (cur.fec_percent if keep_current else None)
                ),
                native_rect=native_rect,
            )
            encoder_unchanged = (
                target.id == cur.id
                and target.width == cur.width
                and target.height == cur.height
                and target.fps == cur.fps
                and target.bitrate_kbps == cur.bitrate_kbps
                and target.codec == cur.codec
                and target.rc == cur.rc
                and target.gop_seconds == cur.gop_seconds
                and target.nvenc_preset == cur.nvenc_preset
            )
            if encoder_unchanged and target.fec_percent != cur.fec_percent:
                self._preset = target
                return {
                    "ok": True,
                    "preset": target.to_dict(),
                    "swapLatencyMs": 0.0,
                }
        return self._perform_overlapped_swap(target)

    def request_idr(self) -> dict[str, Any]:
        with self._lock:
            if not self._streaming or self._preset is None:
                raise RuntimeError("Cannot request_idr when stream is not running")
            if self._secure_desktop_active:
                return {
                    "ok": False,
                    "secureDesktopActive": True,
                    "error": "SECURE_DESKTOP_ACTIVE",
                    "preset": self._preset.to_dict(),
                }
            target = self._preset
        return self._perform_overlapped_swap(target)

    def _perform_overlapped_swap(self, target_preset: StreamPreset, wait_s: float = 2.5) -> dict[str, Any]:
        with self._swap_op_lock:
            with self._lock:
                if self._stopping or not self._streaming:
                    raise RuntimeError("Cannot swap preset when stream is not running")
                if self._secure_desktop_active:
                    return {
                        "ok": False,
                        "secureDesktopActive": True,
                        "error": "SECURE_DESKTOP_ACTIVE",
                        "preset": (self._preset.to_dict() if self._preset is not None else target_preset.to_dict()),
                    }
                use_cpu = self._use_cpu_active or (target_preset.codec == "libx264")
                if use_cpu and target_preset.codec != "libx264":
                    target_preset = replace(target_preset, codec="libx264")
                use_scale_cuda = self._use_scale_cuda
                self._worker_counter += 1
                wid = self._worker_counter

            swap_done = threading.Event()
            swap_lock = threading.Lock()
            swapped_holder: list[_EncoderWorker] = []
            displaced_holder: list[_EncoderWorker | None] = [None]
            swap_aborted = False
            retired_candidates: set[_EncoderWorker] = set()

            def _candidate_au(
                worker: _EncoderWorker,
                au: ParsedAccessUnit,
                t_cap_us: int,
                t_enc_start_us: int,
                t_enc_end_us: int,
            ) -> None:
                emit_now = False
                with swap_lock:
                    if swap_aborted or worker in retired_candidates:
                        return
                    if worker in swapped_holder:
                        emit_now = True
                    elif au.is_keyframe:
                        with self._lock:
                            if self._stopping or not self._streaming or self._secure_desktop_active:
                                swap_done.set()
                                return
                            displaced = self._active_worker
                            if displaced is not None and displaced is not worker:
                                self._pending_displaced_workers.add(displaced)
                            displaced_holder[0] = displaced
                            self._active_worker = worker
                            self._preset = worker.preset
                        swapped_holder.append(worker)
                        swap_done.set()
                        emit_now = True
                if emit_now:
                    self._handle_worker_au(worker, au, t_cap_us, t_enc_start_us, t_enc_end_us)

            def _candidate_exit(worker: _EncoderWorker, rc: int | None, err_text: str) -> None:
                with swap_lock:
                    if not swap_aborted and worker not in retired_candidates:
                        swap_done.set()
                self._handle_worker_exit(worker, rc, err_text)

            ring = (
                self._get_or_build_pattern_ring(target_preset.width, target_preset.height)
                if self._source == "testpattern"
                else None
            )
            # Display ordinals can change after hot-plug. Resolve the selected
            # display again before FFmpeg opens a second session for an IDR/swap.
            output_idx = self._output_idx
            if self._source == "avfoundation":
                display = self._display_resolver(self._display_id)
                output_idx = int(display["avfoundationScreenIndex"])
            cmd = build_ffmpeg_command(
                ffmpeg_exe=self._ffmpeg_exe,
                preset=target_preset,
                source=self._source,
                output_idx=output_idx,
                src_width=self._src_width,
                src_height=self._src_height,
                use_cpu_encoder=use_cpu,
                use_scale_cuda=use_scale_cuda,
            )

            candidate = _EncoderWorker(
                worker_id=wid,
                cmd=cmd,
                preset=target_preset,
                source=self._source,
                use_cpu=use_cpu,
                pattern_ring=ring,
                on_au=_candidate_au,
                on_exit=_candidate_exit,
            )
            with self._lock:
                if self._stopping or not self._streaming:
                    stop_early = True
                else:
                    stop_early = False
                    self._inflight_candidates.add(candidate)
                    self._inflight_swap_events.add(swap_done)
            if stop_early:
                with swap_lock:
                    swap_aborted = True
                    retired_candidates.add(candidate)
                candidate.stop()
                raise RuntimeError("Stream stopped during swap")

            t_swap_start = time.perf_counter()
            try:
                swap_done.wait(wait_s)
                with swap_lock:
                    swapped = len(swapped_holder) > 0
                    if not swapped:
                        swap_aborted = True
                        retired_candidates.add(candidate)

                if not swapped:
                    err_text = "\n".join(candidate.stderr_lines)
                    candidate.stop()
                    with self._lock:
                        self._inflight_candidates.discard(candidate)
                        if self._stopping or not self._streaming:
                            raise RuntimeError("Stream stopped during swap")
                        sec_active = self._secure_desktop_active
                        cur_preset = self._preset

                    if sec_active:
                        return {
                            "ok": False,
                            "secureDesktopActive": True,
                            "error": "SECURE_DESKTOP_ACTIVE",
                            "preset": (cur_preset.to_dict() if cur_preset is not None else target_preset.to_dict()),
                        }
                    if self._source == "ddagrab" and self._is_secure_desktop_error(err_text):
                        self._enter_secure_desktop(reason=err_text[-300:] if err_text else "DXGI_ACCESS_LOST")
                        with self._lock:
                            cur_preset = self._preset
                        return {
                            "ok": False,
                            "secureDesktopActive": True,
                            "error": "SECURE_DESKTOP_ACTIVE",
                            "preset": (cur_preset.to_dict() if cur_preset is not None else target_preset.to_dict()),
                        }

                    if _DUPLICATE_LIMIT_RE.search(err_text) or self._source in ("ddagrab", "avfoundation"):
                        with self._lock:
                            cur_active = self._active_worker
                            if cur_active is not None:
                                self._active_worker = None
                        if cur_active is not None:
                            cur_active.stop()
                        with self._lock:
                            if self._stopping or not self._streaming:
                                raise RuntimeError("Stream stopped during swap")
                            self._worker_counter += 1
                            wid2 = self._worker_counter
                        with swap_lock:
                            swap_aborted = False
                            swap_done.clear()
                        candidate = _EncoderWorker(
                            worker_id=wid2,
                            cmd=cmd,
                            preset=target_preset,
                            source=self._source,
                            use_cpu=use_cpu,
                            pattern_ring=ring,
                            on_au=_candidate_au,
                            on_exit=_candidate_exit,
                        )
                        with self._lock:
                            if self._stopping or not self._streaming:
                                stop_early2 = True
                            else:
                                stop_early2 = False
                                self._inflight_candidates.add(candidate)
                        if stop_early2:
                            with swap_lock:
                                swap_aborted = True
                                retired_candidates.add(candidate)
                            candidate.stop()
                            raise RuntimeError("Stream stopped during swap")
                        swap_done.wait(wait_s)
                        with swap_lock:
                            swapped = len(swapped_holder) > 0
                            if not swapped:
                                swap_aborted = True
                                retired_candidates.add(candidate)
                        if not swapped:
                            err2 = "\n".join(candidate.stderr_lines)
                            candidate.stop()
                            with self._lock:
                                if self._stopping or not self._streaming:
                                    raise RuntimeError("Stream stopped during swap")
                                sec_active2 = self._secure_desktop_active
                                cur_preset2 = self._preset
                            if sec_active2:
                                return {
                                    "ok": False,
                                    "secureDesktopActive": True,
                                    "error": "SECURE_DESKTOP_ACTIVE",
                                    "preset": (
                                        cur_preset2.to_dict() if cur_preset2 is not None else target_preset.to_dict()
                                    ),
                                }
                            if self._source == "ddagrab" and self._is_secure_desktop_error(err2):
                                self._enter_secure_desktop(reason=err2[-300:] if err2 else "DXGI_ACCESS_LOST")
                                with self._lock:
                                    cur_preset2 = self._preset
                                return {
                                    "ok": False,
                                    "secureDesktopActive": True,
                                    "error": "SECURE_DESKTOP_ACTIVE",
                                    "preset": (
                                        cur_preset2.to_dict() if cur_preset2 is not None else target_preset.to_dict()
                                    ),
                                }
                            raise RuntimeError(f"Swap/IDR failed: {err2[-400:]}")
                    else:
                        raise RuntimeError(f"Swap/IDR failed: {err_text[-400:]}")
            finally:
                with self._lock:
                    self._inflight_candidates.discard(candidate)
                    self._inflight_swap_events.discard(swap_done)

            swap_ms = round((time.perf_counter() - t_swap_start) * 1000.0, 2)
            displaced_worker = displaced_holder[0]
            if displaced_worker is not None and displaced_worker is not candidate:
                stop_sync = False
                with self._lock:
                    still_pending = displaced_worker in self._pending_displaced_workers
                    self._pending_displaced_workers.discard(displaced_worker)
                    if still_pending:
                        if self._stopping or not self._streaming:
                            stop_sync = True
                        else:
                            self._stop_worker_async(displaced_worker)
                if stop_sync:
                    displaced_worker.stop()

            return {
                "ok": True,
                "preset": target_preset.to_dict(),
                "swapLatencyMs": swap_ms,
            }

    def stop_stream(self) -> dict[str, Any]:
        with self._lock:
            self._stopping = True
            self._streaming = False
            self._secure_desktop_active = False
            active = self._active_worker
            self._active_worker = None
            inflight = list(self._inflight_candidates)
            pending_displaced = list(self._pending_displaced_workers)
            self._pending_displaced_workers.clear()
            swap_events = list(self._inflight_swap_events)
            mon = self._monitor_thread
            self._monitor_thread = None
            self._monitor_stop.set()
            stopping_items = list(self._stopping_workers.items())

        for ev in swap_events:
            ev.set()

        all_workers: list[_EncoderWorker] = []
        seen_ids: set[int] = set()
        for w in [*inflight, *( [active] if active is not None else [] ), *pending_displaced]:
            if w is not None and id(w) not in seen_ids:
                seen_ids.add(id(w))
                all_workers.append(w)

        # Signal stop & terminate all subprocesses in parallel first to avoid sequential wait timeouts
        for w in all_workers:
            w._stop.set()
            w.ready_or_exit_event.set()
            try:
                if w.proc.stdin:
                    w.proc.stdin.close()
            except Exception:
                pass
            try:
                if w.proc.poll() is None:
                    w.proc.terminate()
            except Exception:
                pass

        for w in all_workers:
            w.stop()
        for w, t in stopping_items:
            if t.is_alive() and threading.current_thread() is not t:
                t.join(timeout=1.0)
            if w.proc.poll() is None:
                w.stop()
        if mon is not None and mon.is_alive() and threading.current_thread() is not mon:
            mon.join(timeout=1.0)
        return {"ok": True}
