"""Tier-5 white-box adversarial unit tests for host-agent/ (GAP-H1..GAP-H10)."""

from __future__ import annotations

import io
from pathlib import Path
import sys
import threading
import time

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
HOST_AGENT_DIR = str(REPO_ROOT / "host-agent")
if HOST_AGENT_DIR not in sys.path:
    sys.path.insert(0, HOST_AGENT_DIR)

from agent import CrpcWriter, HostAgent  # noqa: E402
from audio_capture import AudioResamplerEncoder  # noqa: E402
from capture_encode import VideoCaptureEngine, _EncoderWorker  # noqa: E402
from clipboard_win32 import ClipboardError, set_clipboard  # noqa: E402
from input_win32 import INPUT, INPUT_KEYBOARD, InputInjector  # noqa: E402
from nal_parser import AccessUnitCleaner, NutStreamReader, split_annexb_nals  # noqa: E402
from presets import resolve_preset  # noqa: E402


def test_input_win32_vk_pause_release_order_and_key_id_consistency() -> None:
    recorded: list[INPUT] = []

    def fake_send(inputs: list[INPUT]) -> tuple[int, int]:
        recorded.extend(inputs)
        return len(inputs), 0

    inj = InputInjector(send_input_fn=fake_send)
    inj.inject_key({"scancode": 0x1D, "down": True})  # ControlLeft
    inj.inject_key({"scancode": 0x1E, "down": True})  # 'A'
    inj.inject_key({"vk": 0x13, "down": True})        # VK_PAUSE
    recorded.clear()

    rel = inj.release_all_keys()
    assert rel["keysReleased"] == 3
    assert inj.held_key_count == 0

    kb_ups = [(x.DUMMYUNIONNAME.ki.wVk, x.DUMMYUNIONNAME.ki.wScan) for x in recorded if x.type == INPUT_KEYBOARD]
    # Non-modifiers ('A' scan 0x1E, VK_PAUSE vk 0x13) MUST be released BEFORE ControlLeft (scan 0x1D)
    assert len(kb_ups) == 3
    assert kb_ups[-1] == (0, 0x1D)
    assert set(kb_ups[:2]) == {(0, 0x1E), (0x13, 0)}

    # Key ID consistency: down via vk=0x13, up via scancode=0x45 + vk=0x13
    inj.inject_key({"vk": 0x13, "down": True})
    assert inj.held_key_count == 1
    inj.inject_key({"scancode": 0x45, "vk": 0x13, "extended": False, "down": False})
    assert inj.held_key_count == 0


def test_input_win32_mouse_bounds_rejects_none_nan_inf_and_int32_overflow() -> None:
    inj = InputInjector(send_input_fn=lambda inputs: (len(inputs), 0))

    for bad in (
        {"mode": "abs", "xNorm": None, "yNorm": 0.5},
        {"mode": "abs", "xNorm": float("nan"), "yNorm": 0.5},
        {"mode": "abs", "xNorm": 0.5, "yNorm": float("inf")},
        {"mode": "rel", "dx": None, "dy": 0},
        {"mode": "rel", "dx": 10**12, "dy": 0},
        {"mode": "rel", "dx": 0, "dy": 0, "wheelY": 10**12},
    ):
        with pytest.raises(ValueError):
            inj.inject_mouse(bad)


def test_nal_parser_hvcc_seed_extradata_and_h264_param_order() -> None:
    # 1. hvcC non-Annex-B extradata seeding
    vps = bytes([(32 << 1), 0x01, 0xAA, 0xBB])
    sps = bytes([(33 << 1), 0x01, 0xCC, 0xDD])
    pps = bytes([(34 << 1), 0x01, 0xEE, 0xFF])
    idr = bytes([(19 << 1), 0x01, 0x99])

    arrays = bytearray()
    for ntype, nal in ((32, vps), (33, sps), (34, pps)):
        arrays.append(0x80 | ntype)
        arrays.extend((1).to_bytes(2, "big"))
        arrays.extend(len(nal).to_bytes(2, "big"))
        arrays.extend(nal)
    hvcc = bytes([1] + [0] * 21 + [3]) + bytes(arrays)

    hevc_cleaner = AccessUnitCleaner("hevc")
    hevc_cleaner.seed_extradata(hvcc)
    au_hevc = hevc_cleaner.process_au(b"\x00\x00\x00\x01" + idr)
    assert au_hevc is not None
    assert au_hevc.had_param_sets is True
    assert au_hevc.nal_types == (32, 33, 34, 19)
    assert split_annexb_nals(au_hevc.payload) == [vps, sps, pps, idr]

    # 2. H.264 inline SPS + missing PPS must match payload order (7, 8, 5)
    h264_cleaner = AccessUnitCleaner("h264")
    h_sps = b"\x67\x64\x00\x20"
    h_pps = b"\x68\xeb\xef\x20"
    h_idr = b"\x65\x88\x84\x21"
    h264_cleaner.process_au(
        b"\x00\x00\x00\x01" + h_sps + b"\x00\x00\x00\x01" + h_pps + b"\x00\x00\x00\x01" + h_idr
    )
    au_h264 = h264_cleaner.process_au(b"\x00\x00\x00\x01" + h_sps + b"\x00\x00\x00\x01" + h_idr)
    assert au_h264 is not None
    assert au_h264.nal_types == (7, 8, 5)
    assert tuple(n[0] & 0x1F for n in split_annexb_nals(au_h264.payload)) == (7, 8, 5)


def test_nut_reader_malformed_huge_count_bounded_time() -> None:
    def _enc_v(val: int) -> bytes:
        out = bytearray()
        out.append(val & 0x7F)
        val >>= 7
        while val:
            out.append(0x80 | (val & 0x7F))
            val >>= 7
        return bytes(reversed(out))

    payload = b"".join([
        _enc_v(3),           # ver
        _enc_v(1),           # stream_count
        _enc_v(1000),        # max_pts
        _enc_v(0),           # tb_cnt
        _enc_v(0),           # tf
        _enc_v(6),           # tfields
        _enc_v(0),           # pts
        _enc_v(1),           # mul
        _enc_v(0),           # stream
        _enc_v(0),           # size
        _enc_v(0),           # res
        _enc_v(50_000_000),  # huge count
    ])

    reader = NutStreamReader(io.BytesIO(b""))
    t0 = time.perf_counter()
    reader._parse_main_header(payload)
    dt_ms = (time.perf_counter() - t0) * 1000.0
    assert dt_ms < 50.0, f"_parse_main_header took {dt_ms:.1f} ms"


def test_agent_start_stream_failure_rolls_back_audio_and_watchdog() -> None:
    writer = CrpcWriter(io.BytesIO())
    agent = HostAgent(writer)
    try:
        resp = agent.handle_command({
            "id": 1,
            "cmd": "start_stream",
            "presetId": "INVALID",
            "audioEnabled": True,
            "audioSource": "synthetic",
            "source": "testpattern",
        })
        assert resp["ok"] is False
        assert agent.audio_engine.is_running is False
        wd = agent.input_injector._watchdog_thread
        assert wd is None or not wd.is_alive()
    finally:
        agent.cleanup()
        writer.close()


def test_capture_engine_midstream_crash_and_secure_desktop_set_preset() -> None:
    statuses: list[tuple[str, dict]] = []
    engine = VideoCaptureEngine(
        on_frame=lambda _f: None,
        on_status=lambda t, d: statuses.append((t, d)),
        desktop_probe_fn=lambda: ("Default", 0),
    )

    class _FakeDeadWorker:
        use_cpu = False
        frames_emitted = 50
        preset = resolve_preset("smooth")

    fw = _FakeDeadWorker()
    engine._streaming = True
    engine._stopping = False
    engine._startup_in_progress = False
    engine._source = "testpattern"
    engine._active_worker = fw  # type: ignore[assignment]
    engine._preset = fw.preset

    engine._handle_worker_exit(fw, 1, "fatal encoder crash")  # type: ignore[arg-type]
    assert engine._active_worker is None
    assert engine.is_streaming is False
    assert any(t == "CAPTURE_ERROR" for t, _ in statuses)

    # Active Secure Desktop: set_preset and request_idr must NOT spawn ffmpeg.exe
    engine._ffmpeg_exe = Path("C:/nonexistent/fake_ffmpeg_never_spawn.exe")
    engine._streaming = True
    engine._secure_desktop_active = True
    res = engine.set_preset(preset_id="balanced")
    assert res["ok"] is False
    assert res["secureDesktopActive"] is True
    idr_res = engine.request_idr()
    assert idr_res["ok"] is False
    assert idr_res["secureDesktopActive"] is True
    assert idr_res["error"] == "SECURE_DESKTOP_ACTIVE"


def test_audio_push_pcm_invalid_rate_and_clipboard_surrogate() -> None:
    enc = AudioResamplerEncoder(codec="pcm", frame_ms=10)
    with pytest.raises(ValueError):
        enc.push_pcm(b"\x00\x00\x01\x00", src_rate=0, src_channels=2, t_cap_us=1)

    with pytest.raises(ClipboardError) as exc_info:
        set_clipboard("bad\ud800")
    assert exc_info.value.code == "ERR_CLIPBOARD_INVALID"


def test_capture_engine_overlapped_swap_secure_desktop_lock_gap_race() -> None:
    statuses: list[tuple[str, dict]] = []
    engine = VideoCaptureEngine(
        on_frame=lambda _f: None,
        on_status=lambda t, d: statuses.append((t, d)),
        desktop_probe_fn=lambda: ("Winlogon", 0),
    )
    engine._ffmpeg_exe = Path("C:/nonexistent/fake_ffmpeg_never_spawn.exe")
    engine._streaming = True
    engine._stopping = False
    engine._source = "ddagrab"
    engine._preset = resolve_preset("smooth")

    idr_result: dict = {}
    preset_result: dict = {}
    errors: list[BaseException] = []

    def _run_idr() -> None:
        try:
            idr_result.update(engine.request_idr())
        except BaseException as exc:
            errors.append(exc)

    def _run_preset() -> None:
        try:
            preset_result.update(engine.set_preset(preset_id="balanced"))
        except BaseException as exc:
            errors.append(exc)

    engine._swap_op_lock.acquire()
    try:
        t1 = threading.Thread(target=_run_idr)
        t2 = threading.Thread(target=_run_preset)
        t1.start()
        t2.start()
        time.sleep(0.05)
        engine._enter_secure_desktop(reason="uac_prompt")
    finally:
        engine._swap_op_lock.release()

    t1.join(timeout=2.0)
    t2.join(timeout=2.0)

    assert not errors
    assert idr_result.get("ok") is False
    assert idr_result.get("secureDesktopActive") is True
    assert idr_result.get("error") == "SECURE_DESKTOP_ACTIVE"
    assert preset_result.get("ok") is False
    assert preset_result.get("secureDesktopActive") is True
    assert preset_result.get("error") == "SECURE_DESKTOP_ACTIVE"


def test_capture_engine_overlapped_swap_timeout_vs_idr_toctou_race(monkeypatch: pytest.MonkeyPatch) -> None:
    import capture_encode  # noqa: E402
    from nal_parser import ParsedAccessUnit  # noqa: E402

    frames: list[object] = []
    statuses: list[tuple[str, dict]] = []
    engine = VideoCaptureEngine(
        on_frame=lambda f: frames.append(f),
        on_status=lambda t, d: statuses.append((t, d)),
        desktop_probe_fn=lambda: ("Default", 0),
    )
    engine._ffmpeg_exe = Path("C:/nonexistent/fake_ffmpeg_never_spawn.exe")

    class _HealthyOldWorker:
        worker_id = 1
        use_cpu = True
        preset = resolve_preset("smooth")
        stopped = False

        def stop(self) -> None:
            self.stopped = True

    class _RacingCandidateWorker:
        def __init__(self, *, worker_id: int, preset, on_au, on_exit, **_kwargs) -> None:
            self.worker_id = worker_id
            self.preset = preset
            self.use_cpu = True
            self.on_au = on_au
            self.on_exit = on_exit
            self.stderr_lines = ["simulated timeout"]
            self.stopped = False

        def stop(self) -> None:
            # Deterministically fire a late IDR right as candidate.stop() runs after wait() timed out
            au = ParsedAccessUnit(
                payload=b"\x00\x00\x00\x01\x65\x88\x84\x21",
                is_keyframe=True,
                nal_types=(5,),
                had_param_sets=False,
                stripped_bytes=0,
            )
            self.on_au(self, au, 1000, 1100, 1200)
            self.stopped = True

    created: list[_RacingCandidateWorker] = []

    def _fake_worker_factory(**kwargs):
        w = _RacingCandidateWorker(**kwargs)
        created.append(w)
        return w

    monkeypatch.setattr(capture_encode, "_EncoderWorker", _fake_worker_factory)

    # 1. Primary candidate timeout race (testpattern -> single attempt)
    old_worker = _HealthyOldWorker()
    engine._streaming = True
    engine._stopping = False
    engine._source = "testpattern"
    engine._preset = old_worker.preset
    engine._active_worker = old_worker  # type: ignore[assignment]

    with pytest.raises(RuntimeError, match="Swap/IDR failed"):
        engine._perform_overlapped_swap(resolve_preset("balanced"), wait_s=0.02)

    assert len(created) == 1
    cand1 = created[0]
    assert cand1.stopped is True
    assert engine.is_streaming is True
    assert engine._active_worker is old_worker
    assert old_worker.stopped is False
    assert old_worker not in engine._pending_displaced_workers
    assert frames == []

    # 2. Retry candidate (ddagrab -> candidate1 + candidate2) also cannot promote after timeout
    created.clear()
    old_worker2 = _HealthyOldWorker()
    engine._source = "ddagrab"
    engine._active_worker = old_worker2  # type: ignore[assignment]

    with pytest.raises(RuntimeError, match="Swap/IDR failed"):
        engine._perform_overlapped_swap(resolve_preset("balanced"), wait_s=0.02)

    assert len(created) == 2
    assert created[0].stopped is True
    assert created[1].stopped is True
    assert old_worker2.stopped is True
    assert engine._active_worker is None
    assert frames == []


def test_agent_start_stream_audio_disabled_stops_prior_audio_engine(monkeypatch: pytest.MonkeyPatch) -> None:
    writer = CrpcWriter(io.BytesIO())
    agent = HostAgent(writer)
    monkeypatch.setattr(
        agent.video_engine,
        "start_stream",
        lambda **_kwargs: {"ok": True, "source": "testpattern"},
    )
    try:
        r1 = agent.handle_command({
            "id": 1,
            "cmd": "start_stream",
            "presetId": "smooth",
            "audioEnabled": True,
            "audioSource": "synthetic",
            "source": "testpattern",
        })
        assert r1["ok"] is True
        assert r1["result"]["audio"]["ok"] is True
        assert agent.audio_engine.is_running is True

        r2 = agent.handle_command({
            "id": 2,
            "cmd": "start_stream",
            "presetId": "smooth",
            "audioEnabled": False,
            "source": "testpattern",
        })
        assert r2["ok"] is True
        assert r2["result"]["audio"] == {"ok": True, "enabled": False}
        assert agent.audio_engine.is_running is False
    finally:
        agent.cleanup()
        writer.close()


def test_capture_engine_secure_desktop_cleared_race_with_set_preset_ultra(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import capture_encode  # noqa: E402
    from nal_parser import ParsedAccessUnit  # noqa: E402

    statuses: list[tuple[str, dict]] = []
    frames: list[object] = []
    desktop_state = {"name": "Winlogon", "err": 0}

    engine = VideoCaptureEngine(
        on_frame=lambda f: frames.append(f),
        on_status=lambda t, d: statuses.append((t, d)),
        desktop_probe_fn=lambda: (desktop_state["name"], desktop_state["err"]),
    )
    engine._ffmpeg_exe = Path("C:/nonexistent/fake_ffmpeg_never_spawn.exe")

    recovery_started = threading.Event()
    allow_recovery_kf = threading.Event()

    class _FakeWorker:
        def __init__(self, *, worker_id: int, preset, use_cpu: bool, on_au, on_exit, **_kwargs) -> None:
            self.worker_id = worker_id
            self.preset = preset
            self.use_cpu = use_cpu
            self.on_au = on_au
            self.on_exit = on_exit
            self.stderr_lines: list[str] = []
            self.first_keyframe_event = threading.Event()
            self.ready_or_exit_event = threading.Event()
            self.exited_event = threading.Event()
            self._stop = threading.Event()
            self.last_frame_mono = time.monotonic()
            self.frames_emitted = 0
            self.proc = type("_Proc", (), {"stdin": None, "poll": lambda _s: 0})()

            def _emit() -> None:
                if preset.id == "balanced" and not use_cpu and worker_id == 1:
                    # Recovery worker: signal we entered startup and wait briefly before emitting keyframe
                    recovery_started.set()
                    allow_recovery_kf.wait(timeout=0.3)
                    if self._stop.is_set():
                        return
                else:
                    time.sleep(0.01)
                if self._stop.is_set():
                    return
                au = ParsedAccessUnit(
                    payload=b"\x00\x00\x00\x01\x65\x88\x84\x21",
                    is_keyframe=True,
                    nal_types=(5,),
                    had_param_sets=False,
                    stripped_bytes=0,
                )
                self.frames_emitted += 1
                self.first_keyframe_event.set()
                self.ready_or_exit_event.set()
                self.on_au(self, au, 1000, 1100, 1200)

            threading.Thread(target=_emit, daemon=True).start()

        def stop(self) -> None:
            self._stop.set()
            self.exited_event.set()
            self.ready_or_exit_event.set()

    monkeypatch.setattr(capture_encode, "_EncoderWorker", _FakeWorker)

    engine._streaming = True
    engine._stopping = False
    engine._source = "ddagrab"
    engine._encoder_mode = "auto"
    engine._use_cpu_active = False
    engine._secure_desktop_active = True
    engine._preset = resolve_preset("balanced")

    engine._monitor_stop.clear()
    engine._monitor_thread = threading.Thread(target=engine._monitor_loop, daemon=True)
    engine._monitor_thread.start()

    try:
        desktop_state["name"] = "Default"
        assert recovery_started.wait(timeout=2.0), "Expected _monitor_loop to begin SECURE_DESKTOP_CLEARED recovery"

        preset_res: dict = {}
        preset_err: list[BaseException] = []

        def _do_preset() -> None:
            try:
                preset_res.update(engine.set_preset(preset_id="ultra"))
            except BaseException as exc:  # noqa: BLE001
                preset_err.append(exc)

        t = threading.Thread(target=_do_preset, daemon=True)
        t.start()
        time.sleep(0.05)
        allow_recovery_kf.set()
        t.join(timeout=3.0)

        assert not preset_err
        assert preset_res.get("ok") is True
        assert engine.active_preset is not None
        assert engine.active_preset.id == "ultra"
        assert engine.active_encoder_mode == "nvenc"
        assert not any(ev == "ENCODER_FALLBACK_CPU" for ev, _ in statuses)
        assert not any(ev == "CAPTURE_ERROR" for ev, _ in statuses)
    finally:
        allow_recovery_kf.set()
        engine.stop_stream()


def test_capture_engine_start_worker_displaced_returns_without_cpu_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import capture_encode  # noqa: E402

    statuses: list[tuple[str, dict]] = []
    engine = VideoCaptureEngine(
        on_frame=lambda _f: None,
        on_status=lambda t, d: statuses.append((t, d)),
        desktop_probe_fn=lambda: ("Default", 0),
    )
    engine._ffmpeg_exe = Path("C:/nonexistent/fake_ffmpeg_never_spawn.exe")

    class _NewerHealthyWorker:
        worker_id = 99
        use_cpu = False
        preset = resolve_preset("ultra")
        stopped = False
        proc = type("_Proc", (), {"stdin": None, "poll": lambda _s: 0})()

        def stop(self) -> None:
            self.stopped = True

    newer_worker = _NewerHealthyWorker()

    class _DisplacedStartWorker:
        def __init__(self, *, worker_id: int, preset, use_cpu: bool, **_kwargs) -> None:
            self.worker_id = worker_id
            self.preset = preset
            self.use_cpu = use_cpu
            self.stderr_lines: list[str] = []
            self.first_keyframe_event = threading.Event()
            self.ready_or_exit_event = threading.Event()
            self.exited_event = threading.Event()
            self.stopped = False
            self.proc = type("_Proc", (), {"stdin": None, "poll": lambda _s: 0})()

            def _displace() -> None:
                time.sleep(0.02)
                with engine._lock:
                    engine._active_worker = newer_worker  # type: ignore[assignment]
                    engine._preset = newer_worker.preset
                self.ready_or_exit_event.set()

            threading.Thread(target=_displace, daemon=True).start()

        def stop(self) -> None:
            self.stopped = True
            self.exited_event.set()
            self.ready_or_exit_event.set()

    monkeypatch.setattr(capture_encode, "_EncoderWorker", _DisplacedStartWorker)

    engine._streaming = True
    engine._stopping = False
    engine._source = "ddagrab"
    engine._encoder_mode = "auto"
    engine._use_cpu_active = False
    engine._preset = resolve_preset("balanced")

    engine._start_active_worker(resolve_preset("balanced"), use_cpu=False, wait_first_frame_s=1.0)

    assert engine._active_worker is newer_worker
    assert newer_worker.stopped is False
    assert engine.active_preset is not None and engine.active_preset.id == "ultra"
    assert engine.active_encoder_mode == "nvenc"
    assert statuses == []


def test_overlapped_swap_aborts_on_secure_desktop_without_second_worker_or_split_brain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import capture_encode  # noqa: E402
    from nal_parser import ParsedAccessUnit  # noqa: E402

    # Case 1: _enter_secure_desktop fires during Candidate 1 wait (and probe clears before Candidate 1 finishes/emits KF)
    statuses1: list[tuple[str, dict]] = []
    desk1 = {"name": "Winlogon", "err": 0}
    engine1 = VideoCaptureEngine(
        on_frame=lambda _f: None,
        on_status=lambda t, d: statuses1.append((t, d)),
        desktop_probe_fn=lambda: (desk1["name"], desk1["err"]),
    )
    engine1._ffmpeg_exe = Path("C:/nonexistent/fake_ffmpeg_never_spawn.exe")

    spawned1 = 0
    cand1_au_called = threading.Event()

    class _ActiveStub:
        worker_id = 0
        preset = resolve_preset("smooth")
        use_cpu = False
        last_frame_mono = time.monotonic()
        frames_emitted = 1
        stopped = False

        def stop(self) -> None:
            self.stopped = True

    class _Case1CandidateWorker:
        def __init__(self, *, worker_id: int, preset, use_cpu: bool, on_au, on_exit, **_kwargs) -> None:
            nonlocal spawned1
            spawned1 += 1
            self.worker_id = worker_id
            self.preset = preset
            self.use_cpu = use_cpu
            self.on_au = on_au
            self.on_exit = on_exit
            self.stderr_lines: list[str] = ["DXGI_ERROR_ACCESS_LOST"]
            self.first_keyframe_event = threading.Event()
            self.ready_or_exit_event = threading.Event()
            self.exited_event = threading.Event()
            self._stop = threading.Event()
            self.last_frame_mono = time.monotonic()
            self.frames_emitted = 0

            def _run() -> None:
                time.sleep(0.02)
                engine1._enter_secure_desktop(reason="uac_prompt")
                # Even if UAC clears before Candidate 1 emits a keyframe, _candidate_au must NOT promote it
                desk1["name"] = "Default"
                if not self._stop.is_set():
                    au = ParsedAccessUnit(
                        payload=b"\x00\x00\x00\x01\x65\x88\x84\x21",
                        is_keyframe=True,
                        nal_types=(5,),
                        had_param_sets=False,
                        stripped_bytes=0,
                    )
                    self.first_keyframe_event.set()
                    self.ready_or_exit_event.set()
                    self.on_au(self, au, 1000, 1100, 1200)
                    cand1_au_called.set()

            threading.Thread(target=_run, daemon=True).start()

        def stop(self) -> None:
            self._stop.set()
            self.exited_event.set()
            self.ready_or_exit_event.set()

    monkeypatch.setattr(capture_encode, "_EncoderWorker", _Case1CandidateWorker)

    engine1._streaming = True
    engine1._stopping = False
    engine1._source = "ddagrab"
    engine1._encoder_mode = "auto"
    engine1._use_cpu_active = False
    engine1._secure_desktop_active = False
    engine1._preset = resolve_preset("smooth")
    engine1._active_worker = _ActiveStub()  # type: ignore[assignment]

    res1 = engine1._perform_overlapped_swap(resolve_preset("balanced"), wait_s=1.0)
    assert cand1_au_called.wait(timeout=1.0)
    assert spawned1 == 1
    assert res1["ok"] is False
    assert res1["secureDesktopActive"] is True
    assert res1.get("error") == "SECURE_DESKTOP_ACTIVE"
    assert engine1._secure_desktop_active is True
    assert engine1._active_worker is None
    assert any(t == "SECURE_DESKTOP_ACTIVE" for t, _ in statuses1)
    engine1.stop_stream()

    # Case 2: Candidate 1 exits directly with DXGI_ERROR_ACCESS_LOST -> enters Secure Desktop without spawning Candidate 2
    statuses2: list[tuple[str, dict]] = []
    engine2 = VideoCaptureEngine(
        on_frame=lambda _f: None,
        on_status=lambda t, d: statuses2.append((t, d)),
        desktop_probe_fn=lambda: ("Winlogon", 0),
    )
    engine2._ffmpeg_exe = Path("C:/nonexistent/fake_ffmpeg_never_spawn.exe")

    spawned2 = 0

    class _Case2CandidateWorker:
        def __init__(self, *, worker_id: int, preset, use_cpu: bool, on_au, on_exit, **_kwargs) -> None:
            nonlocal spawned2
            spawned2 += 1
            self.worker_id = worker_id
            self.preset = preset
            self.use_cpu = use_cpu
            self.on_au = on_au
            self.on_exit = on_exit
            self.stderr_lines: list[str] = ["[ddagrab] DXGI_ERROR_ACCESS_LOST"]
            self.first_keyframe_event = threading.Event()
            self.ready_or_exit_event = threading.Event()
            self.exited_event = threading.Event()
            self._stop = threading.Event()
            self.last_frame_mono = time.monotonic()
            self.frames_emitted = 0

            def _exit_access_lost() -> None:
                time.sleep(0.02)
                if not self._stop.is_set():
                    self.ready_or_exit_event.set()
                    self.exited_event.set()
                    self.on_exit(self, 1, "\n".join(self.stderr_lines))

            threading.Thread(target=_exit_access_lost, daemon=True).start()

        def stop(self) -> None:
            self._stop.set()
            self.exited_event.set()
            self.ready_or_exit_event.set()

    monkeypatch.setattr(capture_encode, "_EncoderWorker", _Case2CandidateWorker)

    engine2._streaming = True
    engine2._stopping = False
    engine2._source = "ddagrab"
    engine2._encoder_mode = "auto"
    engine2._use_cpu_active = False
    engine2._secure_desktop_active = False
    engine2._preset = resolve_preset("smooth")
    engine2._active_worker = _ActiveStub()  # type: ignore[assignment]

    res2 = engine2._perform_overlapped_swap(resolve_preset("balanced"), wait_s=1.0)
    assert spawned2 == 1
    assert res2["ok"] is False
    assert res2["secureDesktopActive"] is True
    assert res2.get("error") == "SECURE_DESKTOP_ACTIVE"
    assert engine2._secure_desktop_active is True
    assert engine2._active_worker is None
    assert any(t == "SECURE_DESKTOP_ACTIVE" for t, _ in statuses2)
    engine2.stop_stream()




