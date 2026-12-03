"""Tests for portable FFmpeg, presets, NVENC/CPU fallback, testpattern saturation, swap, IDR, and Secure Desktop."""

from __future__ import annotations

import io
import os
from pathlib import Path
import subprocess
import threading
import time
import zipfile

import psutil
import pytest

import capture_encode
from capture_encode import (
    VideoCaptureEngine,
    VideoFrameEvent,
    build_ffmpeg_command,
)
from clock import qpc_us
from ffmpeg_setup import (
    compute_sha256,
    extract_ffmpeg_archive,
    require_ffmpeg_paths,
)
from input_win32 import ERROR_ACCESS_DENIED, get_input_desktop_name, get_thread_desktop_name
from nal_parser import AccessUnitCleaner, split_annexb_nals
from presets import list_presets, resolve_preset


def test_portable_ffmpeg_binaries_encoders_and_filters() -> None:
    paths = require_ffmpeg_paths()
    assert paths["ffmpeg"].is_file()
    assert paths["ffprobe"].is_file()

    enc_out = subprocess.run(
        [str(paths["ffmpeg"]), "-hide_banner", "-encoders"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    for expected in ("h264_nvenc", "hevc_nvenc", "libx264", "libopus"):
        assert expected in enc_out

    flt_out = subprocess.run(
        [str(paths["ffmpeg"]), "-hide_banner", "-filters"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    for expected in ("ddagrab", "scale_cuda"):
        assert expected in flt_out


def test_ffmpeg_extract_archive_sha256_verification(tmp_path: Path) -> None:
    zpath = tmp_path / "fake_ffmpeg.zip"
    with zipfile.ZipFile(zpath, "w") as zf:
        zf.writestr("ffmpeg-9.1/bin/ffmpeg.exe", b"MZ_FFMPEG")
        zf.writestr("ffmpeg-9.1/bin/ffprobe.exe", b"MZ_FFPROBE")
        zf.writestr("ffmpeg-9.1/LICENSE", b"GPLv3")
    digest = compute_sha256(zpath)

    out_dir = tmp_path / "vendor"
    extract_ffmpeg_archive(zpath, out_dir, expected_sha256=digest)
    assert (out_dir / "bin" / "ffmpeg.exe").read_bytes() == b"MZ_FFMPEG"
    assert (out_dir / "bin" / "ffprobe.exe").read_bytes() == b"MZ_FFPROBE"

    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        extract_ffmpeg_archive(zpath, tmp_path / "bad", expected_sha256="0" * 64)


def test_presets_schema_and_validation() -> None:
    presets = list_presets()
    ids = {p["id"] for p in presets}
    assert {"smooth", "balanced", "ultra", "max"}.issubset(ids)

    p_smooth = resolve_preset("smooth")
    assert (p_smooth.width, p_smooth.height, p_smooth.fps, p_smooth.bitrate_kbps) == (1280, 720, 30, 4000)

    p_max = resolve_preset("max", fps=120, bitrate_kbps=250000, native_rect={"width": 3840, "height": 2160})
    assert (p_max.width, p_max.height, p_max.fps, p_max.bitrate_kbps) == (3840, 2160, 120, 250000)

    with pytest.raises(ValueError):
        resolve_preset("max", bitrate_kbps=300000)
    with pytest.raises(KeyError):
        resolve_preset("nonexistent_preset")


def test_qpc_clock_monotonic() -> None:
    samples = [qpc_us() for _ in range(200)]
    assert all(samples[i] <= samples[i + 1] for i in range(len(samples) - 1))
    assert samples[-1] >= samples[0]


def test_testpattern_160mbps_vcl_saturation_and_clean_nals() -> None:
    frames: list[VideoFrameEvent] = []
    statuses: list[tuple[str, dict]] = []
    ev_lock = threading.Lock()

    def on_frame(f: VideoFrameEvent) -> None:
        with ev_lock:
            frames.append(f)

    engine = VideoCaptureEngine(
        on_frame=on_frame,
        on_status=lambda t, d: statuses.append((t, d)),
    )
    try:
        res = engine.start_stream(
            preset_id="max",
            width=2560,
            height=1440,
            fps=60,
            bitrate_kbps=160000,
            encoder_mode="nvenc",
            source="testpattern",
        )
        assert res["ok"] is True
        assert res["encoderMode"] == "nvenc"
        time.sleep(1.1)
    finally:
        engine.stop_stream()

    assert len(frames) >= 40
    assert frames[0].is_keyframe is True
    assert frames[0].codec == "h264"
    assert [f.seq for f in frames] == list(range(len(frames)))

    # Verify AUD (9) and Filler (12) are stripped and SPS+PPS precede IDR
    first_nals = split_annexb_nals(frames[0].payload)
    first_types = [n[0] & 0x1F for n in first_nals]
    assert 7 in first_types and 8 in first_types and 5 in first_types
    for f in frames[:15]:
        t_list = [n[0] & 0x1F for n in split_annexb_nals(f.payload)]
        assert 9 not in t_list
        assert 12 not in t_list
        assert f.t_cap_us <= f.t_enc_start_us <= f.t_enc_end_us

    # Compute steady-state VCL bitrate over frames[5:]
    steady = frames[5:]
    dur_s = max(0.05, (steady[-1].t_enc_end_us - steady[0].t_enc_end_us) / 1_000_000.0)
    total_bits = sum(len(f.payload) for f in steady[:-1]) * 8
    vcl_mbps = total_bits / (dur_s * 1_000_000.0)
    assert vcl_mbps >= 128.0, f"Expected >= 80% of 160 Mbps (128 Mbps), got {vcl_mbps:.2f} Mbps"


def test_cpu_libx264_fallback_on_nvenc_failure() -> None:
    frames: list[VideoFrameEvent] = []
    statuses: list[tuple[str, dict]] = []

    engine = VideoCaptureEngine(
        on_frame=lambda f: frames.append(f),
        on_status=lambda t, d: statuses.append((t, d)),
    )
    try:
        # Force auto mode with an invalid codec name? Use direct libx264 first, then simulate NVENC error
        res = engine.start_stream(
            preset_id="smooth",
            encoder_mode="cpu",
            source="testpattern",
        )
        assert res["encoderMode"] == "cpu"
        time.sleep(0.45)
        assert len(frames) >= 5
        assert frames[0].is_keyframe is True
    finally:
        engine.stop_stream()

    # Now test automatic ENCODER_FALLBACK_CPU when NVENC fails in auto mode (mock-failing NVENC)
    frames2: list[VideoFrameEvent] = []
    statuses2: list[tuple[str, dict]] = []
    spawned2 = []
    base_ffmpeg_pids = {
        p.pid for p in psutil.process_iter(["name"]) if (p.info["name"] or "").lower() == "ffmpeg.exe"
    }
    engine2 = VideoCaptureEngine(
        on_frame=lambda f: frames2.append(f),
        on_status=lambda t, d: statuses2.append((t, d)),
    )
    orig_spawn = engine2._spawn_worker

    def _fail_first_nvenc(preset, *, use_cpu, use_scale_cuda):
        if not use_cpu:
            # Build a failing FFmpeg command using invalid nvenc option to trigger real auto fallback
            bad_cmd = [str(engine2._ffmpeg_exe), "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "nullsrc", "-c:v", "h264_nvenc", "-invalid_nvenc_opt", "1", "-f", "null", "-"]
            from capture_encode import _EncoderWorker
            w = _EncoderWorker(
                worker_id=999,
                cmd=bad_cmd,
                preset=preset,
                source="testpattern",
                use_cpu=False,
                pattern_ring=None,
                on_au=engine2._handle_worker_au,
                on_exit=engine2._handle_worker_exit,
            )
            spawned2.append(w)
            return w
        w = orig_spawn(preset, use_cpu=use_cpu, use_scale_cuda=use_scale_cuda)
        spawned2.append(w)
        return w

    engine2._spawn_worker = _fail_first_nvenc  # type: ignore[method-assign]
    try:
        t0 = time.perf_counter()
        res2 = engine2.start_stream(preset_id="smooth", encoder_mode="auto", source="testpattern")
        dt_start = time.perf_counter() - t0
        time.sleep(0.35)
        assert dt_start < 1.5, f"Expected < 1.5s fallback startup, got {dt_start:.2f}s"
        assert res2["encoderMode"] == "cpu"
        assert res2["preset"]["codec"] == "libx264"
        assert engine2.active_preset is not None and engine2.active_preset.codec == "libx264"
        fallback_events = [d for t, d in statuses2 if t == "ENCODER_FALLBACK_CPU"]
        assert len(fallback_events) == 1, f"Expected 1 ENCODER_FALLBACK_CPU, got {statuses2}"
        assert len(spawned2) == 2
        assert len(frames2) >= 5
    finally:
        engine2.stop_stream()

    assert all(w.proc.poll() is not None for w in spawned2)
    leaked_mock = {
        p.pid for p in psutil.process_iter(["name"]) if (p.info["name"] or "").lower() == "ffmpeg.exe"
    } - base_ffmpeg_pids
    assert not leaked_mock, f"Leaked ffmpeg.exe processes after mock fallback: {leaked_mock}"

    # Also verify real 4100x720 h264_nvenc (>4096 max width) auto fallback to libx264
    frames3: list[VideoFrameEvent] = []
    statuses3: list[tuple[str, dict]] = []
    engine3 = VideoCaptureEngine(
        on_frame=lambda f: frames3.append(f),
        on_status=lambda t, d: statuses3.append((t, d)),
    )
    try:
        t0_real = time.perf_counter()
        res3 = engine3.start_stream(
            preset_id="smooth",
            width=4100,
            height=720,
            fps=30,
            bitrate_kbps=4000,
            codec="h264_nvenc",
            encoder_mode="auto",
            source="testpattern",
        )
        dt_real = time.perf_counter() - t0_real
        time.sleep(0.35)
        assert dt_real < 1.5, f"Expected < 1.5s real 4100x720 fallback startup, got {dt_real:.2f}s"
        assert res3["encoderMode"] == "cpu"
        assert res3["preset"]["codec"] == "libx264"
        assert engine3.active_preset is not None and engine3.active_preset.codec == "libx264"
        fallback_events3 = [d for t, d in statuses3 if t == "ENCODER_FALLBACK_CPU"]
        assert len(fallback_events3) == 1, f"Expected 1 ENCODER_FALLBACK_CPU, got {statuses3}"
        assert len(frames3) >= 3
        assert frames3[0].codec == "h264" and frames3[0].width == 4100 and frames3[0].height == 720
    finally:
        engine3.stop_stream()

    leaked_real = {
        p.pid for p in psutil.process_iter(["name"]) if (p.info["name"] or "").lower() == "ffmpeg.exe"
    } - base_ffmpeg_pids
    assert not leaked_real, f"Leaked ffmpeg.exe processes after real 4100x720 fallback: {leaked_real}"


def test_live_set_preset_under_250ms_and_request_idr() -> None:
    frames: list[VideoFrameEvent] = []
    lock = threading.Lock()

    def on_frame(f: VideoFrameEvent) -> None:
        with lock:
            frames.append(f)

    engine = VideoCaptureEngine(
        on_frame=on_frame,
        on_status=lambda _t, _d: None,
    )
    try:
        engine.start_stream(preset_id="smooth", encoder_mode="nvenc", source="testpattern")
        time.sleep(0.35)

        for target_id, exp_w, exp_h in (("balanced", 1920, 1080), ("ultra", 2560, 1440)):
            with lock:
                before_count = len(frames)
            t0 = time.perf_counter()
            swap_res = engine.set_preset(preset_id=target_id)
            assert swap_res["ok"] is True
            # Verify frame gap at switch boundary <= 250ms and clean IDR emitted
            deadline = time.perf_counter() + 1.0
            while time.perf_counter() < deadline:
                with lock:
                    new_frames = frames[before_count:]
                if any(f.width == exp_w and f.height == exp_h and f.is_keyframe for f in new_frames):
                    break
                time.sleep(0.01)

            with lock:
                new_frames = frames[before_count:]
                idx = next(i for i, f in enumerate(new_frames) if f.width == exp_w and f.height == exp_h)
                idr_frame = new_frames[idx]
                prev_frame = frames[before_count + idx - 1] if (before_count + idx) > 0 else None

            assert idr_frame.is_keyframe is True
            nals = [n[0] & 0x1F for n in split_annexb_nals(idr_frame.payload)]
            assert 7 in nals and 8 in nals and 5 in nals
            if prev_frame is not None:
                gap_ms = (idr_frame.t_enc_end_us - prev_frame.t_enc_end_us) / 1000.0
                assert gap_ms <= 250.0, f"Preset swap gap {gap_ms:.1f} ms exceeded 250 ms"
            time.sleep(0.2)

        # request_idr check
        with lock:
            before_idr = len(frames)
        t_req = time.perf_counter()
        idr_res = engine.request_idr()
        assert idr_res["ok"] is True
        dt_idr_ms = (time.perf_counter() - t_req) * 1000.0
        assert dt_idr_ms <= 500.0
        with lock:
            after_idr = frames[before_idr:]
        assert any(f.is_keyframe for f in after_idr)
        assert [f.seq for f in frames] == list(range(len(frames)))
    finally:
        engine.stop_stream()


def test_ddagrab_live_or_secure_desktop_detection() -> None:
    frames: list[VideoFrameEvent] = []
    statuses: list[tuple[str, dict]] = []

    t_desk = get_thread_desktop_name()
    in_desk, in_err = get_input_desktop_name()

    engine = VideoCaptureEngine(
        on_frame=lambda f: frames.append(f),
        on_status=lambda t, d: statuses.append((t, d)),
    )
    try:
        res = engine.start_stream(preset_id="balanced", encoder_mode="nvenc", source="ddagrab")
        if t_desk == in_desk == "Default" and in_err == 0:
            time.sleep(0.5)
            assert len(frames) >= 5
            assert frames[0].is_keyframe is True
        else:
            # Isolated exebox-... desktop triggers Desktop duplication access denied -> SECURE_DESKTOP_ACTIVE
            assert res["secureDesktopActive"] is True or any(t == "SECURE_DESKTOP_ACTIVE" for t, _ in statuses)
    finally:
        engine.stop_stream()


def test_secure_desktop_detection_and_recovery_simulation() -> None:
    statuses: list[tuple[str, dict]] = []
    state = {"desktop": ("Winlogon", ERROR_ACCESS_DENIED)}

    engine = VideoCaptureEngine(
        on_frame=lambda _f: None,
        on_status=lambda t, d: statuses.append((t, d)),
        desktop_probe_fn=lambda: state["desktop"],
    )
    engine._source = "ddagrab"
    engine._streaming = True
    engine._preset = resolve_preset("smooth")
    engine._monitor_stop.clear()
    engine._monitor_thread = threading.Thread(target=engine._monitor_loop, daemon=True)
    engine._monitor_thread.start()

    try:
        engine._enter_secure_desktop("AcquireNextFrame failed: 887a0026")
        assert any(t == "SECURE_DESKTOP_ACTIVE" for t, _ in statuses)

        # Simulate user dismissing UAC / returning to Default desktop
        # Swap worker starter to avoid real ddagrab failure if running on exebox
        restarted = threading.Event()
        engine._start_active_worker = lambda *_a, **_kw: restarted.set()  # type: ignore[method-assign]
        state["desktop"] = ("Default", 0)
        assert restarted.wait(timeout=1.5)
        assert any(t == "SECURE_DESKTOP_CLEARED" for t, _ in statuses)
    finally:
        engine.stop_stream()


def test_access_unit_cleaner_prepends_cached_params_and_hevc() -> None:
    cleaner = AccessUnitCleaner("h264")
    sps = b"\x67\x64\x00\x20"
    pps = b"\x68\xeb\xef\x20"
    idr = b"\x65\x88\x84\x21"
    aud = b"\x09\x10"
    filler = b"\x0c\xff\xff\x80"

    raw_1 = b"\x00\x00\x00\x01" + aud + b"\x00\x00\x00\x01" + sps + b"\x00\x00\x00\x01" + pps + b"\x00\x00\x00\x01" + idr + b"\x00\x00\x00\x01" + filler
    au1 = cleaner.process_au(raw_1)
    assert au1 is not None and au1.is_keyframe and au1.had_param_sets
    assert 9 not in au1.nal_types and 12 not in au1.nal_types

    # Subsequent IDR lacking inline SPS/PPS must get cached [SPS, PPS] prepended
    raw_2 = b"\x00\x00\x00\x01" + aud + b"\x00\x00\x00\x01" + idr
    au2 = cleaner.process_au(raw_2)
    assert au2 is not None and au2.is_keyframe and au2.had_param_sets
    nals2 = split_annexb_nals(au2.payload)
    assert nals2 == [sps, pps, idr]

    # Verify HEVC VPS(32)/SPS(33)/PPS(34) nal_types bookkeeping when prepended to IDR(19)
    hevc = AccessUnitCleaner("hevc")
    vps = bytes([(32 << 1), 0x01, 0xAA])
    h_sps = bytes([(33 << 1), 0x01, 0xBB])
    h_pps = bytes([(34 << 1), 0x01, 0xCC])
    h_idr = bytes([(19 << 1), 0x01, 0xDD])
    h_aud = bytes([(35 << 1), 0x01, 0x10])
    raw_h1 = b"\x00\x00\x00\x01" + vps + b"\x00\x00\x00\x01" + h_sps + b"\x00\x00\x00\x01" + h_pps + b"\x00\x00\x00\x01" + h_idr
    hau1 = hevc.process_au(raw_h1)
    assert hau1 is not None and hau1.had_param_sets and hau1.nal_types == (32, 33, 34, 19)

    raw_h2 = b"\x00\x00\x00\x01" + h_aud + b"\x00\x00\x00\x01" + h_idr
    hau2 = hevc.process_au(raw_h2)
    assert hau2 is not None and hau2.is_keyframe and hau2.had_param_sets
    assert hau2.nal_types == (32, 33, 34, 19)
    assert split_annexb_nals(hau2.payload) == [vps, h_sps, h_pps, h_idr]


def test_overlapped_swap_wakes_immediately_on_candidate_early_exit(monkeypatch: pytest.MonkeyPatch) -> None:
    frames: list[VideoFrameEvent] = []
    engine = VideoCaptureEngine(
        on_frame=lambda f: frames.append(f),
        on_status=lambda _t, _d: None,
    )
    orig_build = capture_encode.build_ffmpeg_command
    calls = {"n": 0}

    def _fail_swap_candidate(**kwargs):
        calls["n"] += 1
        # Monkeypatched after start_stream, so first call is the overlapped swap candidate
        if calls["n"] == 1:
            return [
                str(engine._ffmpeg_exe),
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "nullsrc",
                "-c:v",
                "h264_nvenc",
                "-invalid_opt_swap",
                "1",
                "-f",
                "null",
                "-",
            ]
        return orig_build(**kwargs)

    try:
        engine.start_stream(preset_id="smooth", encoder_mode="cpu", source="testpattern")
        time.sleep(0.25)
        monkeypatch.setattr(capture_encode, "build_ffmpeg_command", _fail_swap_candidate)
        t0 = time.perf_counter()
        with pytest.raises(RuntimeError, match="Swap/IDR failed"):
            engine.set_preset(preset_id="balanced")
        dt = time.perf_counter() - t0
        assert dt < 0.5, f"Overlapped swap stalled {dt:.2f}s instead of waking immediately on early exit"
    finally:
        engine.stop_stream()


def test_hevc_nvenc_testpattern_stream() -> None:
    frames: list[VideoFrameEvent] = []
    engine = VideoCaptureEngine(
        on_frame=lambda f: frames.append(f),
        on_status=lambda _t, _d: None,
    )
    try:
        res = engine.start_stream(
            preset_id="smooth",
            codec="hevc_nvenc",
            encoder_mode="nvenc",
            source="testpattern",
        )
        assert res["ok"] is True
        time.sleep(0.4)
    finally:
        engine.stop_stream()

    assert len(frames) >= 5
    assert frames[0].codec == "hevc" and frames[0].is_keyframe is True
    nal_types = [(n[0] >> 1) & 0x3F for n in split_annexb_nals(frames[0].payload)]
    assert 32 in nal_types and 33 in nal_types and 34 in nal_types
    assert any(t in (19, 20, 21) for t in nal_types)
    assert 35 not in nal_types and 38 not in nal_types


def test_concurrent_set_preset_no_ffmpeg_leak() -> None:
    me = psutil.Process(os.getpid())
    base_pids = {c.pid for c in me.children(recursive=True) if "ffmpeg" in (c.name() or "").lower()}
    frames: list[VideoFrameEvent] = []
    lock = threading.Lock()

    def on_frame(f: VideoFrameEvent) -> None:
        with lock:
            frames.append(f)

    engine = VideoCaptureEngine(
        on_frame=on_frame,
        on_status=lambda _t, _d: None,
    )
    results: list[dict] = []
    errors: list[BaseException] = []
    res_lock = threading.Lock()
    try:
        engine.start_stream(preset_id="smooth", encoder_mode="nvenc", source="testpattern")
        time.sleep(0.25)

        barrier = threading.Barrier(2)

        def _worker(pid: str) -> None:
            try:
                barrier.wait(timeout=2.0)
                r = engine.set_preset(preset_id=pid)
                with res_lock:
                    results.append(r)
            except BaseException as exc:  # pragma: no cover
                with res_lock:
                    errors.append(exc)

        t1 = threading.Thread(target=_worker, args=("balanced",))
        t2 = threading.Thread(target=_worker, args=("ultra",))
        t1.start()
        t2.start()
        t1.join(timeout=6.0)
        t2.join(timeout=6.0)
        assert not t1.is_alive() and not t2.is_alive()
        assert not errors, f"Concurrent set_preset raised errors: {errors}"
        assert len(results) == 2 and all(r.get("ok") is True for r in results)
        assert engine.active_preset is not None and engine.active_preset.id in ("balanced", "ultra")
    finally:
        engine.stop_stream()

    time.sleep(0.5)
    leaked = [
        c.pid
        for c in me.children(recursive=True)
        if "ffmpeg" in (c.name() or "").lower() and c.pid not in base_pids
    ]
    assert not leaked, f"Leaked ffmpeg.exe child processes after concurrent set_preset + stop_stream: {leaked}"
    with lock:
        assert [f.seq for f in frames] == list(range(len(frames)))


def test_stop_stream_interrupts_inflight_swap_promptly(monkeypatch: pytest.MonkeyPatch) -> None:
    me = psutil.Process(os.getpid())
    base_pids = {c.pid for c in me.children(recursive=True) if "ffmpeg" in (c.name() or "").lower()}
    engine = VideoCaptureEngine(
        on_frame=lambda _f: None,
        on_status=lambda _t, _d: None,
    )
    orig_build = capture_encode.build_ffmpeg_command
    calls = {"n": 0}

    def _delayed_swap_cmd(**kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            # Real FFmpeg process that runs cleanly for 5s without emitting any video packet yet
            return [
                str(engine._ffmpeg_exe),
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=s=64x64:r=10",
                "-vf",
                "select='gte(t,5)'",
                "-c:v",
                "libx264",
                "-f",
                "nut",
                "pipe:1",
            ]
        return orig_build(**kwargs)

    swap_outcome: dict[str, object] = {}

    def _run_swap() -> None:
        t0 = time.perf_counter()
        try:
            swap_outcome["res"] = engine.set_preset(preset_id="balanced")
        except BaseException as exc:
            swap_outcome["exc"] = exc
        finally:
            swap_outcome["elapsed"] = time.perf_counter() - t0

    try:
        engine.start_stream(preset_id="smooth", encoder_mode="cpu", source="testpattern")
        time.sleep(0.2)
        monkeypatch.setattr(capture_encode, "build_ffmpeg_command", _delayed_swap_cmd)

        t_swap = threading.Thread(target=_run_swap)
        t_swap.start()

        deadline = time.perf_counter() + 1.5
        while time.perf_counter() < deadline:
            with engine._lock:
                if engine._inflight_swap_events:
                    break
            time.sleep(0.005)
        assert engine._inflight_swap_events, "Swap did not enter inflight wait state"
        time.sleep(0.02)

        t_stop0 = time.perf_counter()
        engine.stop_stream()
        stop_dt = time.perf_counter() - t_stop0
        t_swap.join(timeout=2.0)

        assert not t_swap.is_alive()
        assert stop_dt < 0.5, f"stop_stream took {stop_dt:.3f}s"
        assert isinstance(swap_outcome.get("exc"), RuntimeError)
        swap_dt = float(swap_outcome["elapsed"])  # type: ignore[arg-type]
        assert swap_dt < 0.5, f"Interrupted set_preset stalled {swap_dt:.3f}s (expected < 0.5s)"
    finally:
        engine.stop_stream()

    leaked = [
        c.pid
        for c in me.children(recursive=True)
        if "ffmpeg" in (c.name() or "").lower() and c.pid not in base_pids
    ]
    assert not leaked, f"Leaked ffmpeg.exe processes after interrupted swap: {leaked}"


def test_post_cpu_fallback_set_preset_normalizes_codec_to_libx264() -> None:
    me = psutil.Process(os.getpid())
    base_pids = {c.pid for c in me.children(recursive=True) if "ffmpeg" in (c.name() or "").lower()}
    frames: list[VideoFrameEvent] = []
    statuses: list[tuple[str, dict]] = []

    engine = VideoCaptureEngine(
        on_frame=lambda f: frames.append(f),
        on_status=lambda t, d: statuses.append((t, d)),
    )
    try:
        res = engine.start_stream(
            preset_id="smooth",
            width=4100,
            height=720,
            fps=30,
            bitrate_kbps=4000,
            codec="h264_nvenc",
            encoder_mode="auto",
            source="testpattern",
        )
        assert res["encoderMode"] == "cpu"
        assert res["preset"]["codec"] == "libx264"

        swap_res = engine.set_preset(preset_id="balanced", codec="h264_nvenc")
        assert swap_res["ok"] is True
        assert swap_res["preset"]["codec"] == "libx264"
        assert engine.active_preset is not None and engine.active_preset.codec == "libx264"
        assert engine.active_encoder_mode == "cpu"
        time.sleep(0.2)
    finally:
        engine.stop_stream()

    leaked = [
        c.pid
        for c in me.children(recursive=True)
        if "ffmpeg" in (c.name() or "").lower() and c.pid not in base_pids
    ]
    assert not leaked, f"Leaked ffmpeg.exe processes after post-fallback set_preset: {leaked}"


def test_v130_nvenc_dpb1_vbr_and_zero_copy_ddagrab() -> None:
    paths = require_ffmpeg_paths()
    ff = paths["ffmpeg"]

    p_balanced = resolve_preset("balanced")
    p_ultra_native = resolve_preset("ultra", native_rect={"width": 2560, "height": 1440})
    p_max = resolve_preset("max", native_rect={"width": 2560, "height": 1440})

    assert p_balanced.rc == "vbr"
    assert p_ultra_native.native is True and p_ultra_native.rc == "vbr"
    assert p_max.rc == "cbr"

    cmd_ultra = build_ffmpeg_command(
        ffmpeg_exe=ff,
        preset=p_ultra_native,
        source="ddagrab",
        src_width=2560,
        src_height=1440,
    )
    fg_ultra = cmd_ultra[cmd_ultra.index("-filter_complex") + 1]
    assert "hwdownload" not in fg_ultra
    assert "hwmap=" not in fg_ultra
    assert "scale=" not in fg_ultra
    assert cmd_ultra[cmd_ultra.index("-dpb_size") + 1] == "1"
    assert cmd_ultra[cmd_ultra.index("-rc") + 1] == "vbr"
    assert "-minrate" not in cmd_ultra

    cmd_balanced = build_ffmpeg_command(
        ffmpeg_exe=ff,
        preset=p_balanced,
        source="ddagrab",
        src_width=2560,
        src_height=1440,
    )
    fg_balanced = cmd_balanced[cmd_balanced.index("-filter_complex") + 1]
    assert "hwmap=mode=direct" not in fg_balanced
    assert "format=nv12" in fg_balanced
    assert cmd_balanced[cmd_balanced.index("-filter_threads") + 1] == "4"
    assert cmd_balanced[cmd_balanced.index("-filter_complex_threads") + 1] == "4"
    assert cmd_balanced[cmd_balanced.index("-dpb_size") + 1] == "1"
    assert cmd_balanced[cmd_balanced.index("-rc") + 1] == "vbr"
    assert cmd_balanced[cmd_balanced.index("-maxrate") + 1] == "18000k"
    assert "-minrate" not in cmd_balanced

    cmd_max = build_ffmpeg_command(
        ffmpeg_exe=ff,
        preset=p_max,
        source="ddagrab",
        src_width=2560,
        src_height=1440,
    )
    assert cmd_max[cmd_max.index("-rc") + 1] == "cbr"
    assert "-minrate" in cmd_max
    assert cmd_max[cmd_max.index("-dpb_size") + 1] == "1"

    # Real NVENC verification: static screen in VBR should drop far below 1 Mbps, and SPS max_dec_frame_buffering == 1
    static_proc = subprocess.run(
        [
            str(ff),
            "-hide_banner",
            "-loglevel",
            "info",
            "-f",
            "lavfi",
            "-i",
            "color=c=0x1e1e1e:s=1920x1080:r=60",
            "-t",
            "1",
            "-pix_fmt",
            "nv12",
            "-c:v",
            "h264_nvenc",
            "-preset",
            "p2",
            "-tune",
            "ull",
            "-zerolatency",
            "1",
            "-bf",
            "0",
            "-dpb_size",
            "1",
            "-rc",
            "vbr",
            "-cq",
            "22",
            "-b:v",
            "12000k",
            "-maxrate",
            "18000k",
            "-bufsize",
            "18000k",
            "-g",
            "60",
            "-bsf:v",
            "trace_headers",
            "-f",
            "h264",
            "-",
        ],
        capture_output=True,
        check=True,
    )
    assert len(static_proc.stdout) < 125_000, f"Expected static VBR 1s < 1 Mbps (125KB), got {len(static_proc.stdout)}B"
    trace_err = static_proc.stderr.decode("utf-8", errors="replace")
    assert "max_dec_frame_buffering" in trace_err
    for line in trace_err.splitlines():
        if "max_dec_frame_buffering" in line:
            assert line.strip().endswith("= 1"), f"Expected max_dec_frame_buffering = 1, got: {line}"
            break


def test_v140_dynamic_rc_gop_nvenc_preset_and_ultra_25000k() -> None:
    paths = require_ffmpeg_paths()
    ff = paths["ffmpeg"]

    presets_by_id = {p["id"]: p for p in list_presets()}
    assert presets_by_id["smooth"]["bitrateKbps"] == 4000
    assert presets_by_id["balanced"]["bitrateKbps"] == 12000
    assert presets_by_id["ultra"]["bitrateKbps"] == 25000
    assert presets_by_id["max"]["bitrateKbps"] == 120000
    assert presets_by_id["max"]["rc"] == "cbr"
    assert presets_by_id["max"]["native"] is True
    for p in presets_by_id.values():
        assert p["gopSeconds"] == 3
        assert p["nvencPreset"] == "p2"
        assert p["fecPercent"] == 15

    # Ultra defaults: 25000k with 1.5x VBR cap = 37500k, gopSeconds=3 -> -g 180, nvencPreset=p2
    p_ultra = resolve_preset("ultra")
    assert p_ultra.bitrate_kbps == 25000
    assert p_ultra.rc == "vbr"
    assert p_ultra.gop_seconds == 3
    assert p_ultra.nvenc_preset == "p2"
    assert p_ultra.fec_percent == 15

    cmd_ultra = build_ffmpeg_command(
        ffmpeg_exe=ff,
        preset=p_ultra,
        source="ddagrab",
        src_width=2560,
        src_height=1440,
    )
    assert cmd_ultra[cmd_ultra.index("-b:v") + 1] == "25000k"
    assert cmd_ultra[cmd_ultra.index("-maxrate") + 1] == "37500k"
    assert cmd_ultra[cmd_ultra.index("-preset") + 1] == "p2"
    assert cmd_ultra[cmd_ultra.index("-g") + 1] == "180"
    assert cmd_ultra[cmd_ultra.index("-keyint_min") + 1] == "180"

    # Dynamic rc, gopSeconds, nvencPreset, fecPercent overrides
    p_dyn = resolve_preset(
        "balanced",
        fps=120,
        bitrate_kbps=40000,
        codec="hevc",
        rc="cbr",
        gop_seconds=5,
        nvenc_preset="p4",
        fec_percent=25,
    )
    assert p_dyn.codec == "hevc_nvenc"
    assert p_dyn.rc == "cbr"
    assert p_dyn.gop_seconds == 5
    assert p_dyn.nvenc_preset == "p4"
    assert p_dyn.fec_percent == 25
    assert p_dyn.to_dict()["gopSeconds"] == 5
    assert p_dyn.to_dict()["nvencPreset"] == "p4"
    assert p_dyn.to_dict()["fecPercent"] == 25

    cmd_dyn = build_ffmpeg_command(
        ffmpeg_exe=ff,
        preset=p_dyn,
        source="testpattern",
        use_scale_cuda=True,
    )
    assert cmd_dyn[cmd_dyn.index("-c:v") + 1] == "hevc_nvenc"
    assert cmd_dyn[cmd_dyn.index("-rc") + 1] == "cbr"
    assert cmd_dyn[cmd_dyn.index("-minrate") + 1] == "40000k"
    assert cmd_dyn[cmd_dyn.index("-preset") + 1] == "p4"
    assert cmd_dyn[cmd_dyn.index("-g") + 1] == "600"
    assert cmd_dyn[cmd_dyn.index("-keyint_min") + 1] == "600"

    # Validation checks
    with pytest.raises(ValueError):
        resolve_preset("balanced", rc="abr")
    with pytest.raises(ValueError):
        resolve_preset("balanced", gop_seconds=0)
    with pytest.raises(ValueError):
        resolve_preset("balanced", gop_seconds=6)
    with pytest.raises(ValueError):
        resolve_preset("balanced", nvenc_preset="p5")
    with pytest.raises(ValueError):
        resolve_preset("balanced", fec_percent=-1)
    with pytest.raises(ValueError):
        resolve_preset("balanced", fec_percent=31)

    # Live VideoCaptureEngine dynamic start_stream + set_preset with rc, gopSeconds, nvencPreset, fecPercent
    engine = VideoCaptureEngine(on_frame=lambda _f: None, on_status=lambda _t, _d: None)
    try:
        start_res = engine.start_stream(
            preset_id="smooth",
            fps=60,
            rc="cbr",
            gop_seconds=2,
            nvenc_preset="p1",
            fec_percent=20,
            encoder_mode="nvenc",
            source="testpattern",
        )
        assert start_res["preset"]["rc"] == "cbr"
        assert start_res["preset"]["gopSeconds"] == 2
        assert start_res["preset"]["nvencPreset"] == "p1"
        assert start_res["preset"]["fecPercent"] == 20

        # FEC-only update applies without error and updates preset dict
        fec_res = engine.set_preset(fec_percent=30)
        assert fec_res["ok"] is True
        assert fec_res["preset"]["fecPercent"] == 30
        assert fec_res["preset"]["gopSeconds"] == 2
        assert fec_res["preset"]["rc"] == "cbr"

        # Full dynamic set_preset swap
        swap_res = engine.set_preset(
            preset_id="balanced",
            rc="vbr",
            gop_seconds=4,
            nvenc_preset="p3",
            fec_percent=10,
        )
        assert swap_res["ok"] is True
        assert swap_res["preset"]["rc"] == "vbr"
        assert swap_res["preset"]["gopSeconds"] == 4
        assert swap_res["preset"]["nvencPreset"] == "p3"
        assert swap_res["preset"]["fecPercent"] == 10
    finally:
        engine.stop_stream()


