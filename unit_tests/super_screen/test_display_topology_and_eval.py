from __future__ import annotations

import contextlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import psutil
import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SUPER_SCREEN_DIR = REPO_ROOT / "super-screen"
if str(SUPER_SCREEN_DIR) not in sys.path:
    sys.path.insert(0, str(SUPER_SCREEN_DIR))

from display_topology import THIRD_PARTY_PROTECTED_RE, Win32DisplayTopologyProvider, main as topology_main  # noqa: E402
from evaluate_superscreen import (  # noqa: E402
    _find_own_leaked_ffmpeg_pids,
    _list_ffmpeg_pids,
    _terminate_proc_strict,
    evaluate_superscreen,
)


def test_list_displays_active_and_protected_virtual() -> None:
    provider = Win32DisplayTopologyProvider()
    active = provider.list_displays(include_detached=False)
    assert len(active) >= 1
    primary = next((d for d in active if d["isPrimary"]), active[0])
    assert primary["id"].startswith("\\\\.\\DISPLAY")
    assert primary["width"] > 0 and primary["height"] > 0
    assert primary["refreshHz"] > 0
    assert primary["isAttached"] is True
    assert isinstance(primary["isThirdPartyProtected"], bool)
    assert isinstance(primary["isVirtual"], bool)
    assert isinstance(primary["bounds"], dict) and primary["bounds"].get("width", 0) > 0

    all_displays = provider.list_displays(include_detached=True)
    assert len(all_displays) >= len(active)
    protected = [
        d
        for d in all_displays
        if THIRD_PARTY_PROTECTED_RE.search(f"{d.get('adapterName', '')} {d.get('deviceString', '')} {d.get('name', '')}")
    ]
    # Host has GameViewer Virtual Display Adapter slots (oem165.inf)
    for d in protected:
        assert d["isThirdPartyProtected"] is True
        assert d["isVirtual"] is True

    # Deterministic override with physical non-protected primary + protected virtual display
    override_provider = Win32DisplayTopologyProvider(
        displays_override=[
            {
                "id": r"\\.\DISPLAY1",
                "name": "27M2",
                "adapterName": "NVIDIA GeForce RTX 4060 Laptop GPU",
                "width": 2560,
                "height": 1440,
                "refreshHz": 60,
                "isPrimary": True,
                "isVirtual": False,
                "isThirdPartyProtected": False,
                "isAttached": True,
                "bounds": {"x": 0, "y": 0, "width": 2560, "height": 1440},
            },
            {
                "id": r"\\.\DISPLAY5",
                "name": "S2719DGF",
                "adapterName": "GameViewer Virtual Display Adapter",
                "width": 2800,
                "height": 1840,
                "refreshHz": 144,
                "isPrimary": False,
                "isVirtual": True,
                "isThirdPartyProtected": True,
                "isAttached": False,
                "bounds": {"x": 2560, "y": 0, "width": 2800, "height": 1840},
            },
        ],
        metrics_override={
            "isAdminElevated": False,
            "ram": {"totalGiB": 15.8, "availableGiB": 6.0, "usedPct": 62.0},
            "gpu": {"present": True, "memoryFreeMiB": 5000},
            "campusVddDriver": {"installed": False, "driverName": None},
        },
    )
    override_active = override_provider.list_displays(include_detached=False)
    assert len(override_active) == 1
    assert override_active[0]["isThirdPartyProtected"] is False
    detach_res = override_provider.detach_virtual_display(r"\\.\DISPLAY5")
    assert detach_res["decision"] == "DEFER"
    assert "THIRD_PARTY_DRIVER_PROTECTED" in detach_res["failedGates"]


def test_host_metrics_and_go_defer_gates_non_mutating() -> None:
    provider = Win32DisplayTopologyProvider()
    metrics = provider.get_host_metrics()

    assert "isAdminElevated" in metrics
    assert metrics["ram"]["totalGiB"] > 0
    assert metrics["ram"]["availableGiB"] > 0
    assert metrics["iddCx"]["exists"] is True
    assert metrics["campusVddDriver"]["installed"] is False

    oem165 = Path(r"C:\Windows\INF\oem165.inf")
    before_mtime = oem165.stat().st_mtime_ns if oem165.is_file() else None

    attach_res = provider.attach_virtual_display(3840, 2160, 120)
    assert attach_res["supported"] is False
    assert attach_res["decision"] == "DEFER"
    assert "DRIVER_AVAILABILITY" in attach_res["failedGates"]
    if not metrics["isAdminElevated"]:
        assert "ADMIN_ELEVATION" in attach_res["failedGates"]

    detach_protected = provider.detach_virtual_display(r"\\.\DISPLAY5")
    assert detach_protected["ok"] is False
    assert detach_protected["supported"] is False
    assert detach_protected["decision"] == "DEFER"
    if any(d["id"].lower() == r"\\.\display5" and d["isThirdPartyProtected"] for d in provider.list_displays(include_detached=True)):
        assert "THIRD_PARTY_DRIVER_PROTECTED" in detach_protected["reason"]

    if before_mtime is not None:
        assert oem165.stat().st_mtime_ns == before_mtime

    with pytest.raises(ValueError):
        provider.attach_virtual_display(100, 100, 60)


def test_set_active_stream_display_and_switch_topology_guards() -> None:
    provider = Win32DisplayTopologyProvider()
    res_default = provider.set_active_stream_display(None)
    assert res_default["ok"] is True
    assert res_default["displayId"].startswith("\\\\.\\DISPLAY")

    res_missing = provider.set_active_stream_display(r"\\.\DISPLAY99")
    assert res_missing["ok"] is False
    assert res_missing["error"] == "ERR_DISPLAY_NOT_ATTACHED"

    res_empty = provider.set_active_stream_display("")
    assert res_empty["ok"] is False
    assert res_empty["error"] == "ERR_INVALID_DISPLAY_ID"

    res_ws = provider.set_active_stream_display("   ")
    assert res_ws["ok"] is False
    assert res_ws["error"] == "ERR_INVALID_DISPLAY_ID"

    # Non-input desktop or dry-run guard must never crash or leave desktop detached
    topo_res = provider.switch_topology("internal", dry_run=True)
    assert topo_res["mode"] == "internal"
    assert topo_res["applied"] is False
    assert "desktopContext" in topo_res

    with pytest.raises(ValueError):
        provider.switch_topology("invalid_mode")


def test_evaluate_superscreen_live_zero_leaked_ffmpeg(tmp_path: Path) -> None:
    pre_pids = _list_ffmpeg_pids()
    out_json = tmp_path / "eval.json"
    out_md = tmp_path / "eval.md"

    report = evaluate_superscreen(
        duration_s=0.6,
        testpattern_sec=0.5,
        skip_testpattern=False,
        output_json=out_json,
        output_md=out_md,
    )

    assert out_json.is_file()
    assert out_md.is_file()
    assert report["schemaVersion"] == 1
    assert report["decision"]["win32MultiMonitorControl"] == "IMPLEMENT"
    assert report["decision"]["virtualDisplayDriver"] in ("DEFER", "GO")

    lavfi = report["nvencBenchmarks"]["lavfiCases"]
    assert [c["id"] for c in lavfi] == ["1440p60", "4k60", "4k120"]
    for c in lavfi:
        assert c["rc"] == 0
        assert c["framesEncoded"] > 0
        assert c["achievedFps"] > 0

    tp = report["nvencBenchmarks"]["testpatternCases"]
    assert len(tp) == 3
    for c in tp:
        assert c["framesEmitted"] > 0
        assert c["encLatencyMsP50"] > 0

    assert report["processAudit"]["leakedFfmpegCount"] == 0
    assert len(report["processAudit"]["spawnedFfmpegPids"]) >= 6
    post_pids = _list_ffmpeg_pids()
    own_leaked = [p for p in post_pids if p in set(report["processAudit"]["spawnedFfmpegPids"])]
    assert own_leaked == []


def test_display_topology_rejects_non_int_bool_and_nan_go_gates() -> None:
    provider = Win32DisplayTopologyProvider(
        metrics_override={
            "isAdminElevated": True,
            "ram": {"totalGiB": 15.8, "availableGiB": float("nan"), "usedPct": 50.0},
            "gpu": {"present": True, "memoryFreeMiB": float("inf")},
            "campusVddDriver": {"installed": True, "driverName": "Virtual-Display-Driver"},
        }
    )

    for bad_w, bad_h, bad_hz in [
        (1920.5, 1080, 60),
        (1920, 1080.5, 60),
        (1920, 1080, 60.5),
        (True, 1080, 60),
        (1920, 1080, True),
        (float("nan"), 1080, 60),
        (1920, 1080, float("inf")),
    ]:
        with pytest.raises(ValueError):
            provider.attach_virtual_display(bad_w, bad_h, bad_hz)  # type: ignore[arg-type]

    for bad_args in (
        '{"width": 1920.5, "height": 1080, "hz": 60}',
        '{"width": 1920, "height": 1080, "hz": 60.5}',
        '{"width": true, "height": 1080, "hz": 60}',
    ):
        err_buf = io.StringIO()
        with contextlib.redirect_stderr(err_buf):
            rc = topology_main(["--cmd", "attach_virtual_display", "--args", bad_args])
        assert rc == 1
        err_payload = json.loads(err_buf.getvalue().strip())
        assert err_payload["ok"] is False
        assert isinstance(err_payload["error"], str) and len(err_payload["error"]) > 0

    nan_res = provider.attach_virtual_display(2560, 1440, 60, dry_run=True)
    assert nan_res["decision"] == "DEFER"
    assert "FREE_RAM" in nan_res["failedGates"]
    assert "FREE_VRAM" in nan_res["failedGates"]


def test_terminate_proc_strict_kills_entire_process_tree(tmp_path: Path) -> None:
    gc_pid_file = tmp_path / "gc_pid.txt"
    child_code = (
        "import pathlib, subprocess, sys, time; "
        "gc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'], "
        "creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)); "
        f"pathlib.Path({str(gc_pid_file)!r}).write_text(str(gc.pid), encoding='utf-8'); "
        "time.sleep(30)"
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", child_code],
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    gc_pid: int | None = None
    try:
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if gc_pid_file.is_file():
                txt = gc_pid_file.read_text(encoding="utf-8").strip()
                if txt:
                    gc_pid = int(txt)
                    break
            time.sleep(0.05)
        assert gc_pid is not None, "Grandchild PID file was not written"
        assert psutil.pid_exists(proc.pid)
        assert psutil.pid_exists(gc_pid)

        _terminate_proc_strict(proc)
        time.sleep(0.15)
        assert proc.poll() is not None
        assert not psutil.pid_exists(proc.pid)
        assert not psutil.pid_exists(gc_pid)
    finally:
        for p_id in (gc_pid, proc.pid):
            if p_id and psutil.pid_exists(p_id):
                try:
                    psutil.Process(p_id).kill()
                except Exception:
                    pass


def test_find_own_leaked_ffmpeg_pids_ignores_unrelated_external_ffmpeg() -> None:
    post, leaked, external = _find_own_leaked_ffmpeg_pids(
        [1001, 1002],
        global_ffmpeg_pids=[1001, 9999],
        own_descendant_pids=[2002],
    )
    assert post == [1001, 9999]
    assert leaked == [1001, 2002]
    assert external == [9999]

    post2, leaked2, external2 = _find_own_leaked_ffmpeg_pids(
        [1001, 1002],
        global_ffmpeg_pids=[9999],
        own_descendant_pids=[],
    )
    assert post2 == [9999]
    assert leaked2 == []
    assert external2 == [9999]
