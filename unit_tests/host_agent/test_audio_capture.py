"""Tests for WASAPI loopback audio capture, Opus/PCM encoding, resampler, and recovery (F1.7)."""

from __future__ import annotations

import math
import threading
import time

import av
import numpy as np
import pyaudiowpatch as pyaudio
import pytest

from audio_capture import (
    AudioCaptureEngine,
    AudioFrameEvent,
    AudioResamplerEncoder,
)


def test_wasapi_loopback_enumeration() -> None:
    pa = pyaudio.PyAudio()
    try:
        try:
            dev = pa.get_default_wasapi_loopback()
        except Exception as exc:
            pytest.skip(f"No active WASAPI loopback endpoint available: {exc}")
        assert dev is not None
        assert dev["isLoopbackDevice"] is True
        assert int(dev["defaultSampleRate"]) > 0
        assert int(dev["maxInputChannels"]) >= 1
    finally:
        pa.terminate()


def test_wasapi_silent_open_and_clean_stop_under_500ms() -> None:
    pa = pyaudio.PyAudio()
    try:
        try:
            _ = pa.get_default_wasapi_loopback()
        except Exception as exc:
            pytest.skip(f"No active WASAPI loopback endpoint available: {exc}")
    finally:
        pa.terminate()

    frames: list[AudioFrameEvent] = []
    statuses: list[tuple[str, dict]] = []
    eng = AudioCaptureEngine(
        on_frame=lambda f: frames.append(f),
        on_status=lambda t, d: statuses.append((t, d)),
    )
    res = eng.start(codec="opus", frame_ms=10, source="wasapi")
    assert res["ok"] is True
    time.sleep(0.25)
    t0 = time.perf_counter()
    eng.stop()
    dt_ms = (time.perf_counter() - t0) * 1000.0
    assert dt_ms < 500.0, f"WASAPI stop took {dt_ms:.1f} ms (expected < 500 ms)"


@pytest.mark.parametrize("frame_ms", [10, 20])
def test_opus_10ms_and_20ms_roundtrip(frame_ms: int) -> None:
    frames: list[AudioFrameEvent] = []
    eng = AudioCaptureEngine(
        on_frame=lambda f: frames.append(f),
        on_status=lambda _t, _d: None,
    )
    try:
        res = eng.start(codec="opus", frame_ms=frame_ms, source="synthetic", synthetic_freq_hz=440.0)
        assert res["codec"] == "opus"
        time.sleep(0.22)
    finally:
        eng.stop()

    assert len(frames) >= 5
    assert all(f.codec == "opus" and f.sample_rate == 48000 and f.channels == 2 for f in frames)
    assert [f.seq for f in frames] == list(range(len(frames)))

    dec = av.AudioCodecContext.create("libopus", "r")
    dec.sample_rate = 48000
    dec.layout = "stereo"
    dec.open()

    decoded_samples = 0
    rms_values: list[float] = []
    expected_per_pkt = (48000 * frame_ms) // 1000
    for f in frames:
        pkt = av.Packet(f.payload)
        for df in dec.decode(pkt):
            arr = df.to_ndarray().astype(np.float64)
            decoded_samples += df.samples
            rms_values.append(float(np.sqrt(np.mean(arr ** 2))))

    assert decoded_samples == len(frames) * expected_per_pkt
    assert max(rms_values) > 500.0  # Non-silent 440Hz sine decoded cleanly


def test_pcm_mode_and_opus_fallback() -> None:
    enc_pcm = AudioResamplerEncoder(codec="pcm", frame_ms=10)
    samples = 480
    pcm_in = (np.ones(samples * 2, dtype=np.int16) * 1000).tobytes()
    pkts = enc_pcm.push_pcm(pcm_in, src_rate=48000, src_channels=2, t_cap_us=100)
    assert len(pkts) == 1
    assert pkts[0][0] == "pcm"
    assert len(pkts[0][2]) == 1920  # 480 * 2ch * 2bytes

    warnings: list[str] = []

    def _bad_opus():
        raise RuntimeError("simulated opus init failure")

    enc_fb = AudioResamplerEncoder(
        codec="opus",
        frame_ms=10,
        on_warning=warnings.append,
        opus_context_factory=_bad_opus,
    )
    assert enc_fb.active_codec == "pcm"
    assert len(warnings) == 1
    pkts_fb = enc_fb.push_pcm(pcm_in, src_rate=48000, src_channels=2, t_cap_us=100)
    assert len(pkts_fb) == 1 and pkts_fb[0][0] == "pcm" and len(pkts_fb[0][2]) == 1920


def test_resampler_44100_mono_to_48000_stereo() -> None:
    enc = AudioResamplerEncoder(codec="pcm", frame_ms=10)
    # 100 ms of 44100 Hz mono = 4410 samples -> ~4800 samples @ 48kHz = 10x 10ms frames
    t = np.arange(4410, dtype=np.float64) / 44100.0
    mono = (np.sin(2.0 * math.pi * 440.0 * t) * 8000.0).astype(np.int16)
    pkts = enc.push_pcm(mono.tobytes(), src_rate=44100, src_channels=1, t_cap_us=1000)
    assert len(pkts) >= 9
    assert all(len(p[2]) == 1920 for p in pkts)


def test_device_change_recovery_under_300ms() -> None:
    state = {"ep": "dev-A", "sr": 48000}

    class _FakeStream:
        def __init__(self, sr: int, cb) -> None:
            self.sr = sr
            self.cb = cb
            self.active = False

        def start_stream(self) -> None:
            self.active = True
            # Immediately push a chunk so packets flow on each bound device
            n = (self.sr * 10) // 1000
            pcm = (np.ones(n * 2, dtype=np.int16) * 500).tobytes()
            self.cb(pcm, n, None, 0)

        def is_active(self) -> bool:
            return self.active

        def stop_stream(self) -> None:
            self.active = False

        def close(self) -> None:
            self.active = False

    class _FakePA:
        def __init__(self) -> None:
            self.sr = state["sr"]

        def get_default_wasapi_loopback(self):
            return {
                "index": 1 if self.sr == 48000 else 2,
                "defaultSampleRate": float(self.sr),
                "maxInputChannels": 2,
                "isLoopbackDevice": True,
            }

        def open(self, *, rate, stream_callback, **_kw):
            return _FakeStream(int(rate), stream_callback)

        def terminate(self) -> None:
            pass

    frames: list[AudioFrameEvent] = []
    statuses: list[tuple[str, dict]] = []
    eng = AudioCaptureEngine(
        on_frame=lambda f: frames.append(f),
        on_status=lambda t, d: statuses.append((t, d)),
        pyaudio_factory=_FakePA,
        endpoint_id_provider=lambda: state["ep"],
    )
    try:
        eng.start(codec="pcm", frame_ms=10, source="wasapi", poll_interval_s=0.05)
        time.sleep(0.1)
        count_before = len(frames)
        assert count_before >= 1

        # Trigger device switch from dev-A (48kHz) -> dev-B (44.1kHz)
        t_switch = time.perf_counter()
        state["sr"] = 44100
        state["ep"] = "dev-B"
        deadline = time.perf_counter() + 0.3
        rebound = False
        while time.perf_counter() < deadline:
            if any(t == "AUDIO_DEVICE_REBOUND" and d.get("endpointId") == "dev-B" for t, d in statuses):
                rebound = True
                break
            time.sleep(0.01)
        elapsed_ms = (time.perf_counter() - t_switch) * 1000.0
        assert rebound, "Device switch did not rebind within 300 ms"
        assert elapsed_ms <= 300.0
    finally:
        eng.stop()

    assert [f.seq for f in frames] == list(range(len(frames)))


def test_odd_byte_push_pcm_and_direct_format_switch() -> None:
    enc = AudioResamplerEncoder(codec="opus", frame_ms=10)
    # 1-byte and 3-byte odd PCM inputs must not raise ValueError
    assert enc.push_pcm(b"\x01", src_rate=48000, src_channels=2, t_cap_us=100) == []
    assert enc.push_pcm(b"\x01\x02\x03", src_rate=48000, src_channels=2, t_cap_us=200) == []

    # Direct format switch 48000/2ch -> 44100/1ch -> 96000/6ch without reset_resampler()
    pcm_48_2 = (np.ones(960 * 2, dtype=np.int16) * 500).tobytes()
    pkts1 = enc.push_pcm(pcm_48_2, src_rate=48000, src_channels=2, t_cap_us=1000)
    assert len(pkts1) >= 1

    pcm_44_1 = (np.ones(882, dtype=np.int16) * 500).tobytes()
    pkts2 = enc.push_pcm(pcm_44_1, src_rate=44100, src_channels=1, t_cap_us=2000)
    assert len(pkts2) >= 1

    pcm_96_6 = (np.ones(1920 * 6, dtype=np.int16) * 500).tobytes()
    pkts3 = enc.push_pcm(pcm_96_6, src_rate=96000, src_channels=6, t_cap_us=3000)
    assert len(pkts3) >= 1


def test_concurrent_device_switch_2ms_cadence_keeps_audio_encode_alive() -> None:
    configs = [
        ("ep-48k-2ch", 48000, 2),
        ("ep-44k-1ch", 44100, 1),
        ("ep-96k-6ch", 96000, 6),
    ]
    state = {"idx": 0}
    state_lock = threading.Lock()

    class _FastStream:
        def __init__(self, sr: int, ch: int, cb) -> None:
            self.sr = sr
            self.ch = ch
            self.cb = cb
            self.active = False
            self._stop = threading.Event()
            self._t: threading.Thread | None = None

        def start_stream(self) -> None:
            self.active = True
            self._t = threading.Thread(target=self._pump, daemon=True)
            self._t.start()

        def _pump(self) -> None:
            n = max(1, (self.sr * 2) // 1000)  # 2 ms chunks
            pcm = (np.ones(n * self.ch, dtype=np.int16) * 600).tobytes()
            while not self._stop.is_set() and self.active:
                self.cb(pcm, n, None, 0)
                time.sleep(0.002)

        def is_active(self) -> bool:
            return self.active

        def stop_stream(self) -> None:
            self.active = False
            self._stop.set()
            if self._t is not None and self._t.is_alive():
                self._t.join(timeout=0.5)

        def close(self) -> None:
            self.stop_stream()

    class _MultiPA:
        def get_default_wasapi_loopback(self):
            with state_lock:
                ep_id, sr, ch = configs[state["idx"]]
            return {
                "index": state["idx"] + 1,
                "defaultSampleRate": float(sr),
                "maxInputChannels": ch,
                "isLoopbackDevice": True,
                "id": ep_id,
            }

        def open(self, *, rate, channels, stream_callback, **_kw):
            return _FastStream(int(rate), int(channels), stream_callback)

        def terminate(self) -> None:
            pass

    def _ep_provider() -> str:
        with state_lock:
            return configs[state["idx"]][0]

    frames: list[AudioFrameEvent] = []
    frames_lock = threading.Lock()
    statuses: list[tuple[str, dict]] = []

    def on_frame(f: AudioFrameEvent) -> None:
        with frames_lock:
            frames.append(f)

    eng = AudioCaptureEngine(
        on_frame=on_frame,
        on_status=lambda t, d: statuses.append((t, d)),
        pyaudio_factory=_MultiPA,
        endpoint_id_provider=_ep_provider,
    )
    try:
        eng.start(codec="opus", frame_ms=10, source="wasapi", poll_interval_s=0.02)
        time.sleep(0.12)

        for target_idx in (1, 2, 0, 1, 2):
            with state_lock:
                state["idx"] = target_idx
            time.sleep(0.06)

        with frames_lock:
            before = len(frames)
        time.sleep(0.15)
        with frames_lock:
            after = len(frames)

        encode_threads = [t for t in eng._threads if t.name == "AudioEncode"]
        assert len(encode_threads) == 1 and encode_threads[0].is_alive()
        assert after > before, f"Expected AudioEncode to keep emitting frames ({before} -> {after})"
        assert not any(t == "AUDIO_ENCODE_CHUNK_ERROR" for t, _ in statuses), statuses
    finally:
        eng.stop()

    assert [f.seq for f in frames] == list(range(len(frames)))


def test_stop_concurrent_with_rebind_open_closes_all_streams_and_pas() -> None:
    streams = []
    pas = []
    entered = threading.Event()
    allow = threading.Event()

    class _FakeStream:
        def __init__(self) -> None:
            self.active = False
            self.closed = False

        def start_stream(self) -> None:
            self.active = True

        def is_active(self) -> bool:
            return self.active

        def stop_stream(self) -> None:
            self.active = False

        def close(self) -> None:
            self.active = False
            self.closed = True

    class _FakePA:
        def __init__(self) -> None:
            self.terminated = False
            pas.append(self)

        def get_default_wasapi_loopback(self):
            return {
                "index": 1,
                "defaultSampleRate": 48000.0,
                "maxInputChannels": 2,
                "isLoopbackDevice": True,
            }

        def open(self, **_kw):
            if len(pas) >= 2:
                entered.set()
                assert allow.wait(timeout=1.5)
            s = _FakeStream()
            streams.append(s)
            return s

        def terminate(self) -> None:
            self.terminated = True

    ep = {"id": "ep-1"}
    eng = AudioCaptureEngine(
        on_frame=lambda _f: None,
        on_status=lambda _t, _d: None,
        pyaudio_factory=_FakePA,
        endpoint_id_provider=lambda: ep["id"],
    )
    threads_snapshot: list[threading.Thread] = []
    try:
        eng.start(codec="opus", frame_ms=10, source="wasapi", poll_interval_s=0.02)
        threads_snapshot = list(eng._threads)
        ep["id"] = "ep-2"
        assert entered.wait(timeout=1.0)

        stop_thread = threading.Thread(target=eng.stop)
        stop_thread.start()
        time.sleep(0.05)
        allow.set()
        stop_thread.join(timeout=2.0)

        assert not stop_thread.is_alive(), "AudioCaptureEngine.stop() deadlocked"
        assert len(streams) == 2
        assert len(pas) == 2
        assert all(s.closed for s in streams), f"Unclosed streams: {[i for i, s in enumerate(streams) if not s.closed]}"
        assert all(p.terminated for p in pas), f"Unterminated PAs: {[i for i, p in enumerate(pas) if not p.terminated]}"
        assert all(not t.is_alive() for t in threads_snapshot), "Lingering worker threads after stop()"
        assert eng.is_running is False
        assert eng._stream is None and eng._pa is None
    finally:
        allow.set()
        eng.stop()


def test_stop_concurrent_with_rebind_start_stream_closes_all_streams_and_pas() -> None:
    streams = []
    pas = []
    entered = threading.Event()
    allow = threading.Event()

    class _FakeStream:
        def __init__(self, pause_on_start: bool) -> None:
            self.pause_on_start = pause_on_start
            self.active = False
            self.closed = False

        def start_stream(self) -> None:
            if self.pause_on_start:
                entered.set()
                assert allow.wait(timeout=1.5)
            self.active = True

        def is_active(self) -> bool:
            return self.active

        def stop_stream(self) -> None:
            self.active = False

        def close(self) -> None:
            self.active = False
            self.closed = True

    class _FakePA:
        def __init__(self) -> None:
            self.terminated = False
            pas.append(self)

        def get_default_wasapi_loopback(self):
            return {
                "index": 1,
                "defaultSampleRate": 48000.0,
                "maxInputChannels": 2,
                "isLoopbackDevice": True,
            }

        def open(self, **_kw):
            s = _FakeStream(pause_on_start=len(pas) >= 2)
            streams.append(s)
            return s

        def terminate(self) -> None:
            self.terminated = True

    ep = {"id": "ep-1"}
    eng = AudioCaptureEngine(
        on_frame=lambda _f: None,
        on_status=lambda _t, _d: None,
        pyaudio_factory=_FakePA,
        endpoint_id_provider=lambda: ep["id"],
    )
    threads_snapshot: list[threading.Thread] = []
    try:
        eng.start(codec="opus", frame_ms=10, source="wasapi", poll_interval_s=0.02)
        threads_snapshot = list(eng._threads)
        ep["id"] = "ep-2"
        assert entered.wait(timeout=1.0)

        stop_thread = threading.Thread(target=eng.stop)
        stop_thread.start()
        time.sleep(0.05)
        allow.set()
        stop_thread.join(timeout=2.0)

        assert not stop_thread.is_alive(), "AudioCaptureEngine.stop() deadlocked"
        assert len(streams) == 2
        assert len(pas) == 2
        assert all(s.closed for s in streams), f"Unclosed streams: {[i for i, s in enumerate(streams) if not s.closed]}"
        assert all(p.terminated for p in pas), f"Unterminated PAs: {[i for i, p in enumerate(pas) if not p.terminated]}"
        assert all(not t.is_alive() for t in threads_snapshot), "Lingering worker threads after stop()"
        assert eng.is_running is False
        assert eng._stream is None and eng._pa is None
    finally:
        allow.set()
        eng.stop()
