"""WASAPI loopback audio capture, AudioResampler/AudioFifo, libopus/PCM, and device recovery (F1.7)."""

from __future__ import annotations

from dataclasses import dataclass
import math
from pathlib import Path
import queue
import sys
import threading
import time
from typing import Any, Callable

import av
import numpy as np
if sys.platform == "darwin":
    from audio_darwin import SystemAudio
elif sys.platform == "win32":
    import comtypes
    import pyaudiowpatch as pyaudio
    from pycaw.pycaw import AudioUtilities

from clock import qpc_us, sleep_until_us

CHANNEL_LAYOUT_MAP = {
    1: "mono",
    2: "stereo",
    4: "quad",
    6: "5.1",
    8: "7.1",
}


@dataclass(frozen=True)
class AudioFrameEvent:
    seq: int
    sample_rate: int
    channels: int
    codec: str  # "opus" | "pcm"
    t_cap_us: int
    payload: bytes

    def to_meta_dict(self) -> dict[str, Any]:
        return {
            "seq": self.seq,
            "sampleRate": self.sample_rate,
            "channels": self.channels,
            "codec": self.codec,
            "tCapUs": self.t_cap_us,
            "payloadBytes": len(self.payload),
        }


def default_endpoint_id() -> str | None:
    """Return Windows default multimedia render endpoint ID via pycaw/IMMDeviceEnumerator."""
    try:
        enum = AudioUtilities.GetDeviceEnumerator()
        ep = enum.GetDefaultAudioEndpoint(0, 1)  # eRender=0, eMultimedia=1
        return str(ep.GetId())
    except Exception:
        return None


class AudioResamplerEncoder:
    """Resamples arbitrary PCM s16 input to 48kHz stereo and slices into 10/20ms Opus or PCM frames."""

    def __init__(
        self,
        *,
        codec: str = "opus",
        frame_ms: int = 10,
        bitrate_bps: int = 96_000,
        on_warning: Callable[[str], None] | None = None,
        opus_context_factory: Callable[..., Any] | None = None,
    ) -> None:
        if frame_ms not in (10, 20):
            raise ValueError(f"Unsupported audio frame_ms={frame_ms}; expected 10 or 20")
        req_codec = str(codec).lower()
        if req_codec not in ("opus", "pcm"):
            raise ValueError(f"Unsupported audio codec '{codec}'; expected 'opus' or 'pcm'")

        self.target_rate = 48_000
        self.target_channels = 2
        self.frame_ms = int(frame_ms)
        self.target_samples = (self.target_rate * self.frame_ms) // 1000  # 480 or 960
        self.bitrate_bps = int(bitrate_bps)

        self._lock = threading.Lock()
        self._resampler = av.AudioResampler(format="s16", layout="stereo", rate=self.target_rate)
        self._fifo = av.AudioFifo()
        self._last_src_rate: int | None = None
        self._last_src_channels: int | None = None
        self._opus_enc: Any = None
        self.active_codec = req_codec

        if req_codec == "opus":
            try:
                if opus_context_factory is not None:
                    ctx = opus_context_factory()
                else:
                    ctx = av.AudioCodecContext.create("libopus", "w")
                    ctx.sample_rate = self.target_rate
                    ctx.layout = "stereo"
                    ctx.format = "s16"
                    ctx.bit_rate = self.bitrate_bps
                    ctx.options = {
                        "application": "lowdelay",
                        "frame_duration": str(self.frame_ms),
                        "vbr": "on",
                    }
                    ctx.open()
                self._opus_enc = ctx
            except Exception as exc:
                self.active_codec = "pcm"
                if on_warning is not None:
                    on_warning(f"libopus initialization failed, falling back to PCM: {exc}")

    def reset_resampler(self) -> None:
        with self._lock:
            self._resampler = av.AudioResampler(format="s16", layout="stereo", rate=self.target_rate)
            self._fifo = av.AudioFifo()
            self._last_src_rate = None
            self._last_src_channels = None

    def push_pcm(
        self,
        pcm_bytes: bytes,
        src_rate: int,
        src_channels: int,
        t_cap_us: int,
    ) -> list[tuple[str, int, bytes]]:
        """Feed raw s16le interleaved bytes and return list of (codec, t_cap_us, payload)."""
        if not pcm_bytes:
            return []

        even_bytes = len(pcm_bytes) & ~1
        if even_bytes == 0:
            return []
        if even_bytes != len(pcm_bytes):
            pcm_bytes = pcm_bytes[:even_bytes]

        if isinstance(src_rate, bool):
            raise ValueError(f"src_rate must be a positive integer, got {src_rate!r}")
        if isinstance(src_channels, bool):
            raise ValueError(f"src_channels must be a positive integer, got {src_channels!r}")
        sr = int(src_rate)
        ch = int(src_channels)
        if sr <= 0:
            raise ValueError(f"src_rate must be positive, got {src_rate!r}")
        if ch <= 0:
            raise ValueError(f"src_channels must be positive, got {src_channels!r}")
        arr = np.frombuffer(pcm_bytes, dtype=np.int16)
        usable = (len(arr) // ch) * ch
        if usable == 0:
            return []
        arr = arr[:usable]

        if ch in CHANNEL_LAYOUT_MAP:
            layout = CHANNEL_LAYOUT_MAP[ch]
            eff_ch = ch
        else:
            # Down-select first 2 channels if exotic channel count
            arr = arr.reshape(-1, ch)[:, :2].reshape(-1)
            layout = "stereo"
            eff_ch = 2

        in_frame = av.AudioFrame.from_ndarray(arr.reshape(1, -1), format="s16", layout=layout)
        in_frame.sample_rate = sr

        out_packets: list[tuple[str, int, bytes]] = []
        with self._lock:
            if (
                self._last_src_rate is not None
                and (sr, eff_ch) != (self._last_src_rate, self._last_src_channels)
            ):
                self._resampler = av.AudioResampler(
                    format="s16", layout="stereo", rate=self.target_rate
                )
            self._last_src_rate = sr
            self._last_src_channels = eff_ch

            resampled = self._resampler.resample(in_frame)
            for rf in resampled:
                self._fifo.write(rf)

            chunk_idx = 0
            while self._fifo.samples >= self.target_samples:
                chunk = self._fifo.read(self.target_samples)
                if chunk is None:
                    break
                ts = t_cap_us + chunk_idx * (self.frame_ms * 1000)
                chunk_idx += 1
                if self.active_codec == "opus" and self._opus_enc is not None:
                    pkts = self._opus_enc.encode(chunk)
                    for pkt in pkts:
                        if pkt.size > 0:
                            out_packets.append(("opus", ts, bytes(pkt)))
                else:
                    out_packets.append(("pcm", ts, chunk.to_ndarray().tobytes()))

        return out_packets


class AudioCaptureEngine:
    """Event-driven WASAPI loopback & synthetic audio capture engine."""

    def __init__(
        self,
        *,
        on_frame: Callable[[AudioFrameEvent], None],
        on_status: Callable[[str, dict[str, Any]], None],
        pyaudio_factory: Callable[[], Any] | None = None,
        endpoint_id_provider: Callable[[], str | None] | None = None,
        opus_context_factory: Callable[..., Any] | None = None,
    ) -> None:
        self._on_frame = on_frame
        self._on_status = on_status
        self._pyaudio_factory = pyaudio_factory
        if sys.platform == "win32" and pyaudio_factory is None:
            self._pyaudio_factory = pyaudio.PyAudio
        self._system_audio = None
        self._endpoint_id_provider = endpoint_id_provider or default_endpoint_id
        self._opus_context_factory = opus_context_factory

        self._lock = threading.RLock()
        self._seq = 0
        self._running = False
        self._stop_event = threading.Event()
        self._threads: list[threading.Thread] = []

        self._pcm_queue: queue.Queue[tuple[int, bytes, int, int]] = queue.Queue(maxsize=64)
        self._encoder: AudioResamplerEncoder | None = None

        self._pa: Any = None
        self._stream: Any = None
        self._stream_error = False
        self._current_endpoint_id: str | None = None
        self._native_sr = 48_000
        self._native_ch = 2

        self._source = "wasapi"
        self._frame_ms = 10
        self._synthetic_freq_hz = 440.0
        self._poll_interval_s = 0.1

    @property
    def active_codec(self) -> str:
        with self._lock:
            return self._encoder.active_codec if self._encoder else "opus"

    @property
    def is_running(self) -> bool:
        with self._lock:
            return self._running

    def _emit_status(self, event_type: str, detail: dict[str, Any]) -> None:
        try:
            self._on_status(event_type, detail)
        except Exception:
            pass

    def _next_seq(self) -> int:
        with self._lock:
            s = self._seq
            self._seq += 1
            return s

    @staticmethod
    def _cleanup_wasapi_handles(stream: Any, pa: Any) -> None:
        if stream is not None:
            try:
                stream.stop_stream()
            except Exception:
                pass
            try:
                stream.close()
            except Exception:
                pass
        if pa is not None:
            try:
                pa.terminate()
            except Exception:
                pass

    def _open_wasapi_stream(self, stop_event: threading.Event | None = None) -> bool:
        active_stop = stop_event or self._stop_event
        if active_stop.is_set():
            return False

        pa: Any = None
        stream: Any = None
        try:
            pa = self._pyaudio_factory()
            if active_stop.is_set():
                self._cleanup_wasapi_handles(None, pa)
                return False
            dev = pa.get_default_wasapi_loopback()
            if not dev:
                self._cleanup_wasapi_handles(None, pa)
                return False
            native_sr = int(dev.get("defaultSampleRate", 48000))
            native_ch = int(dev.get("maxInputChannels", 2))
            frames_per_buf = max(1, (native_sr * self._frame_ms) // 1000)

            def _cb(in_data: bytes, _frame_count: int, _time_info: Any, status_flags: int) -> tuple[None, int]:
                if active_stop.is_set():
                    return (None, pyaudio.paComplete)
                if status_flags and (status_flags & getattr(pyaudio, "paInputOverflow", 1)) == 0:
                    pass
                if in_data:
                    t_cap = qpc_us()
                    item = (t_cap, bytes(in_data), native_sr, native_ch)
                    try:
                        self._pcm_queue.put_nowait(item)
                    except queue.Full:
                        try:
                            self._pcm_queue.get_nowait()
                        except queue.Empty:
                            pass
                        try:
                            self._pcm_queue.put_nowait(item)
                        except queue.Full:
                            pass
                return (None, pyaudio.paContinue)

            if active_stop.is_set():
                self._cleanup_wasapi_handles(None, pa)
                return False

            stream = pa.open(
                format=pyaudio.paInt16,
                channels=native_ch,
                rate=native_sr,
                input=True,
                input_device_index=int(dev["index"]),
                frames_per_buffer=frames_per_buf,
                stream_callback=_cb,
            )
            if active_stop.is_set():
                self._cleanup_wasapi_handles(stream, pa)
                return False
            stream.start_stream()

            old_stream: Any = None
            old_pa: Any = None
            with self._lock:
                if active_stop.is_set():
                    aborted = True
                else:
                    aborted = False
                    old_stream = self._stream
                    old_pa = self._pa
                    self._pa = pa
                    self._stream = stream
                    self._native_sr = native_sr
                    self._native_ch = native_ch
                    self._stream_error = False
            if old_stream is not None or old_pa is not None:
                self._cleanup_wasapi_handles(old_stream, old_pa)
            if aborted:
                self._cleanup_wasapi_handles(stream, pa)
                return False
            return True
        except Exception as exc:
            self._cleanup_wasapi_handles(stream, pa)
            if not active_stop.is_set():
                self._emit_status("AUDIO_DEVICE_UNAVAILABLE", {"reason": str(exc)})
            return False

    def _close_wasapi_stream(self) -> None:
        with self._lock:
            stream = self._stream
            pa = self._pa
            self._stream = None
            self._pa = None
        self._cleanup_wasapi_handles(stream, pa)

    def _drain_pcm_queue(self) -> None:
        while True:
            try:
                self._pcm_queue.get_nowait()
            except queue.Empty:
                break

    def _rebind_wasapi(
        self, new_ep_id: str | None, stop_event: threading.Event | None = None
    ) -> bool:
        active_stop = stop_event or self._stop_event
        if active_stop.is_set():
            return False
        self._close_wasapi_stream()
        self._drain_pcm_queue()
        if self._encoder is not None:
            self._encoder.reset_resampler()
        if active_stop.is_set():
            return False
        with self._lock:
            if active_stop.is_set():
                return False
            self._current_endpoint_id = new_ep_id
        return self._open_wasapi_stream(stop_event=active_stop)

    def _encode_loop(self, stop_event: threading.Event | None = None) -> None:
        active_stop = stop_event or self._stop_event
        assert self._encoder is not None
        while not active_stop.is_set():
            try:
                t_cap, pcm_bytes, sr, ch = self._pcm_queue.get(timeout=0.05)
            except queue.Empty:
                continue
            try:
                packets = self._encoder.push_pcm(pcm_bytes, sr, ch, t_cap)
            except Exception as exc:
                self._emit_status("AUDIO_ENCODE_CHUNK_ERROR", {"reason": str(exc)})
                try:
                    self._encoder.reset_resampler()
                except Exception:
                    pass
                continue
            for codec_used, pkt_ts, payload in packets:
                self._on_frame(
                    AudioFrameEvent(
                        seq=self._next_seq(),
                        sample_rate=48_000,
                        channels=2,
                        codec=codec_used,
                        t_cap_us=pkt_ts,
                        payload=payload,
                    )
                )

    def _watchdog_loop(self, stop_event: threading.Event | None = None) -> None:
        active_stop = stop_event or self._stop_event
        com_inited = False
        try:
            comtypes.CoInitialize()
            com_inited = True
        except Exception:
            pass

        try:
            with self._lock:
                need_ep = self._current_endpoint_id is None
            if need_ep and not active_stop.is_set():
                ep0 = self._endpoint_id_provider()
                with self._lock:
                    if self._current_endpoint_id is None:
                        self._current_endpoint_id = ep0

            while not active_stop.wait(self._poll_interval_s):
                new_id = self._endpoint_id_provider()
                with self._lock:
                    stream = self._stream
                    cur_id = self._current_endpoint_id
                stream_dead = False
                if stream is None:
                    stream_dead = True
                else:
                    try:
                        if not stream.is_active():
                            stream_dead = True
                    except Exception:
                        stream_dead = True

                ep_changed = (new_id is not None) and (cur_id is not None) and (new_id != cur_id)
                if ep_changed or stream_dead:
                    rebound_ok = self._rebind_wasapi(new_id, stop_event=active_stop)
                    if ep_changed and rebound_ok and not active_stop.is_set():
                        self._emit_status("AUDIO_DEVICE_REBOUND", {"endpointId": new_id})
        finally:
            if com_inited:
                try:
                    comtypes.CoUninitialize()
                except Exception:
                    pass

    def _synthetic_loop(self, stop_event: threading.Event | None = None) -> None:
        active_stop = stop_event or self._stop_event
        sr = 48_000
        ch = 2
        samples_per_chunk = (sr * self._frame_ms) // 1000
        step_us = self._frame_ms * 1000
        t0 = qpc_us()
        idx = 0
        phase = 0.0
        freq = float(self._synthetic_freq_hz)
        phase_inc = 2.0 * math.pi * freq / sr

        while not active_stop.is_set():
            if idx > 0:
                sleep_until_us(t0 + idx * step_us)
            if active_stop.is_set():
                break
            t_cap = qpc_us()
            if freq > 0.0:
                n = np.arange(samples_per_chunk, dtype=np.float64)
                wave = (np.sin(phase + n * phase_inc) * 12000.0).astype(np.int16)
                phase = (phase + samples_per_chunk * phase_inc) % (2.0 * math.pi)
                stereo = np.column_stack((wave, wave)).reshape(-1)
                pcm_bytes = stereo.tobytes()
            else:
                pcm_bytes = bytes(samples_per_chunk * ch * 2)

            try:
                self._pcm_queue.put_nowait((t_cap, pcm_bytes, sr, ch))
            except queue.Full:
                try:
                    self._pcm_queue.get_nowait()
                except queue.Empty:
                    pass
                try:
                    self._pcm_queue.put_nowait((t_cap, pcm_bytes, sr, ch))
                except queue.Full:
                    pass
            idx += 1

    def _emit_system_audio_unavailable(self, exc: OSError, source: str = "system") -> dict[str, Any]:
        detail: dict[str, Any] = {"source": source, "enabled": False, "reason": str(exc)}
        binary_path = getattr(exc, "binary_path", None)
        stderr_text = getattr(exc, "stderr_text", None)
        permission = getattr(exc, "permission", None)
        if binary_path:
            detail["binaryPath"] = binary_path
        if stderr_text:
            detail["stderr"] = stderr_text
        if permission:
            detail["permission"] = permission
        if isinstance(exc, PermissionError) and sys.platform == "darwin":
            from tcc_darwin import build_tcc_status_payload
            denied = [{
                "role": "systemAudio",
                "path": binary_path or str(Path(__file__).resolve().parent / "native" / "system_audio"),
                "permission": permission or "screenCapture",
                "reason": stderr_text or str(exc),
            }]
            self._emit_status("TCC_PERMISSIONS", build_tcc_status_payload(denied_binaries=denied))
        self._emit_status("AUDIO_DEVICE_UNAVAILABLE", detail)
        return detail

    def _read_system_audio(self, capture, stop_event):
        try:
            capture.read(stop_event, self._pcm_queue, self._frame_ms)
        except OSError as exc:
            if not stop_event.is_set():
                self._emit_system_audio_unavailable(exc, source="system")
        finally:
            with self._lock:
                if self._stop_event is stop_event:
                    self._running = False
                stop_event.set()

    def start(
        self,
        *,
        codec: str = "opus",
        frame_ms: int = 10,
        bitrate_bps: int = 96_000,
        source: str | None = None,
        synthetic_freq_hz: float = 440.0,
        poll_interval_s: float = 0.1,
    ) -> dict[str, Any]:
        self.stop()

        system_source = "system" if sys.platform == "darwin" else "wasapi"
        src = str(source or system_source).lower()
        if src not in (system_source, "synthetic"):
            raise ValueError(f"Unsupported audio source '{source}'; expected '{system_source}' or 'synthetic'")

        with self._lock:
            stop_event = threading.Event()
            self._stop_event = stop_event
            self._pcm_queue = queue.Queue(maxsize=64)
            self._source = src
            self._frame_ms = int(frame_ms)
            self._synthetic_freq_hz = float(synthetic_freq_hz)
            self._poll_interval_s = float(poll_interval_s)
            self._encoder = AudioResamplerEncoder(
                codec=codec,
                frame_ms=self._frame_ms,
                bitrate_bps=bitrate_bps,
                on_warning=lambda msg: self._emit_status("AUDIO_CODEC_FALLBACK_PCM", {"reason": msg}),
                opus_context_factory=self._opus_context_factory,
            )
            self._running = True

        t_enc = threading.Thread(
            target=self._encode_loop,
            args=(stop_event,),
            name="AudioEncode",
            daemon=True,
        )
        with self._lock:
            self._threads = [t_enc]
        t_enc.start()

        if src == "wasapi":
            with self._lock:
                self._current_endpoint_id = self._endpoint_id_provider()
            self._open_wasapi_stream(stop_event=stop_event)
            if not stop_event.is_set():
                t_wd = threading.Thread(
                    target=self._watchdog_loop,
                    args=(stop_event,),
                    name="AudioDeviceWatchdog",
                    daemon=True,
                )
                with self._lock:
                    self._threads.append(t_wd)
                t_wd.start()
        elif src == "system":
            try:
                capture = SystemAudio()
            except OSError as exc:
                self.stop()
                detail = self._emit_system_audio_unavailable(exc, source=src)
                return {"ok": True, **detail}
            with self._lock:
                if stop_event.is_set():
                    capture.close()
                    return {"ok": True, "source": src, "enabled": False}
                self._system_audio = capture
                reader = threading.Thread(target=self._read_system_audio, args=(capture, stop_event),
                                          name="ScreenCaptureKitAudio", daemon=True)
                self._threads.append(reader)
                reader.start()
        else:
            t_syn = threading.Thread(
                target=self._synthetic_loop,
                args=(stop_event,),
                name="AudioSynthetic",
                daemon=True,
            )
            with self._lock:
                self._threads.append(t_syn)
            t_syn.start()

        return {
            "ok": True,
            "source": self._source,
            "codec": self.active_codec,
            "sampleRate": 48_000,
            "channels": 2,
            "frameMs": self._frame_ms,
        }

    def stop(self) -> dict[str, Any]:
        with self._lock:
            was_running = self._running
            self._running = False
            self._stop_event.set()
            threads = list(self._threads)
            self._threads = []
            capture, self._system_audio = self._system_audio, None

        if capture is not None:
            capture.stop()
        self._close_wasapi_stream()
        for t in threads:
            if t.is_alive() and threading.current_thread() is not t:
                t.join(timeout=1.0)
        self._close_wasapi_stream()
        if capture is not None:
            capture.close()
        return {"ok": True, "wasRunning": was_running}
