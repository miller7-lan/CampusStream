"""ScreenCaptureKit pipe/encoder contract, with no microphone or desktop access."""

import queue
from pathlib import Path
import shutil
import subprocess
import sys
import threading

import pytest

import audio_capture
import audio_darwin


@pytest.fixture
def mac_audio(monkeypatch):
    # Use a stand-in only for the OS helper. Exercise the actual pipe, PyAV
    # encoder, unavailable-device status, and process teardown.
    if sys.platform == "win32":
        pytest.skip("The Darwin helper uses POSIX executable scripts and selectable pipes")
    monkeypatch.setattr(audio_capture.sys, "platform", "darwin")
    monkeypatch.setattr(audio_capture, "SystemAudio", audio_darwin.SystemAudio, raising=False)


def helper(tmp_path, monkeypatch, program):
    target = tmp_path / "system_audio"
    target.write_text(f"#!{sys.executable}\n" + program)
    target.chmod(0o700)
    monkeypatch.setattr(audio_darwin, "HELPER", target)


def test_system_pcm_uses_existing_wire_metadata(mac_audio, tmp_path, monkeypatch):
    helper(tmp_path, monkeypatch, """
import sys
sys.stdout.buffer.write(b"CSAU" + b"\\x01\\x00" * 960)
sys.stdout.buffer.flush()
sys.stdin.buffer.read()
""")
    frames = queue.Queue()
    statuses = []
    engine = audio_capture.AudioCaptureEngine(on_frame=frames.put, on_status=lambda *ev: statuses.append(ev))
    try:
        res = engine.start(codec="pcm", frame_ms=10)
        assert res["source"] == "system"
        frame = frames.get(timeout=2)
        meta = frame.to_meta_dict()
        assert (meta["codec"], meta["channels"], meta["sampleRate"]) == ("pcm", 2, 48000)
        assert meta["payloadBytes"] == 1920 and meta["tCapUs"] > 0
        assert frame.payload == b"\x01\x00" * 960
    finally:
        assert engine.stop()["wasRunning"]
    assert not engine.stop()["wasRunning"]
    assert not statuses


@pytest.mark.parametrize("launch", ["missing", "bad_marker"])
def test_unavailable_system_audio_degrades(mac_audio, tmp_path, monkeypatch, launch):
    if launch == "missing":
        monkeypatch.setattr(audio_darwin, "HELPER", tmp_path / "missing")
    else:
        helper(tmp_path, monkeypatch, 'print("nope")')
    statuses = []
    engine = audio_capture.AudioCaptureEngine(on_frame=lambda _: None, on_status=lambda *ev: statuses.append(ev))
    result = engine.start(codec="pcm")
    assert result["ok"] and not result["enabled"]
    assert statuses[0][0] == "AUDIO_DEVICE_UNAVAILABLE"
    assert not engine.is_running


def test_system_audio_surfaces_helper_stderr_and_tcc_binary(mac_audio, tmp_path, monkeypatch):
    helper(
        tmp_path,
        monkeypatch,
        'import sys\nsys.stderr.write("System audio: Screen Recording permission is required\\n")\nsys.exit(1)\n',
    )
    statuses = []
    engine = audio_capture.AudioCaptureEngine(on_frame=lambda _: None, on_status=lambda *ev: statuses.append(ev))
    result = engine.start(codec="pcm")
    assert result["ok"] and not result["enabled"]
    tcc_events = [d for kind, d in statuses if kind == "TCC_PERMISSIONS"]
    audio_events = [d for kind, d in statuses if kind == "AUDIO_DEVICE_UNAVAILABLE"]
    assert len(tcc_events) == 1
    assert tcc_events[0]["deniedBinaries"][0]["path"] == str((tmp_path / "system_audio").resolve())
    assert "screenCapture" in tcc_events[0]["settingsUrls"]
    assert len(audio_events) == 1
    assert "Screen Recording permission is required" in audio_events[0]["reason"]
    assert str((tmp_path / "system_audio").resolve()) in audio_events[0]["reason"]


def test_midstream_audio_exit_reports_degradation(mac_audio, tmp_path, monkeypatch):
    helper(tmp_path, monkeypatch, 'import sys\nsys.stdout.buffer.write(b"CSAU")')
    event = threading.Event()
    engine = audio_capture.AudioCaptureEngine(
        on_frame=lambda _: None, on_status=lambda kind, _: event.set() if kind == "AUDIO_DEVICE_UNAVAILABLE" else None)
    try:
        assert engine.start(codec="pcm")["ok"]
        assert event.wait(2)
    finally:
        engine.stop()


@pytest.mark.skipif(sys.platform != "darwin", reason="Swift type checking requires the macOS ScreenCaptureKit SDK")
def test_native_system_audio_compiles(tmp_path):
    if not shutil.which("xcrun"):
        pytest.skip("Xcode Command Line Tools are required to compile the optional system audio helper")
    sdk = subprocess.check_output(["xcrun", "--sdk", "macosx", "--show-sdk-version"], text=True)
    if int(sdk.split(".")[0]) < 13:
        pytest.skip("ScreenCaptureKit system audio requires the macOS 13 SDK or newer")
    source = Path(audio_darwin.__file__).parent / "native" / "system_audio.swift"
    subprocess.run(["xcrun", "swiftc", "-parse-as-library", str(source), "-o", str(tmp_path / "system_audio")],
                   check=True)
