"""CampusStream Host Agent IPC entrypoint (NDJSON inbound + 16-byte CRPC binary outbound)."""

from __future__ import annotations

import argparse
from collections import deque
import json
import os
from pathlib import Path
import socket
import struct
import sys
import threading
import time
from typing import Any, BinaryIO, Callable

if sys.platform == "win32":
    import msvcrt

# Ensure host-agent directory is importable regardless of cwd
_HOST_AGENT_DIR = str(Path(__file__).resolve().parent)
if _HOST_AGENT_DIR not in sys.path:
    sys.path.insert(0, _HOST_AGENT_DIR)

from audio_capture import AudioCaptureEngine, AudioFrameEvent
from capture_encode import VideoCaptureEngine, VideoFrameEvent
from clock import qpc_us
if sys.platform == "darwin":
    from clipboard_darwin import ClipboardError, get_clipboard, set_clipboard
    from display_darwin import get_display_by_id, list_displays
    from input_darwin import InputInjector, get_virtual_screen_rect
    from tcc_darwin import (
        build_tcc_status_payload,
        read_permissions,
        request_missing_permissions,
        request_permissions,
    )
else:
    from clipboard_win32 import ClipboardError, get_clipboard, set_clipboard
    from display_win32 import get_display_by_id, list_displays
    from input_win32 import InputInjector, get_virtual_screen_rect
from presets import list_presets

CRPC_MAGIC = b"CRPC"
CRPC_VERSION = 1
FRAME_RPC_RESPONSE = 1
FRAME_STATUS_EVENT = 2
FRAME_VIDEO_FRAME = 3
FRAME_AUDIO_FRAME = 4
CRPC_HEADER_STRUCT = struct.Struct("<4sBBHII")
MAX_LINE_BYTES = 8 * 1024 * 1024


def pack_crpc_frame(frame_type: int, header_obj: dict[str, Any], payload: bytes = b"") -> bytes:
    json_bytes = json.dumps(header_obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    hdr = CRPC_HEADER_STRUCT.pack(
        CRPC_MAGIC,
        CRPC_VERSION,
        int(frame_type),
        0,
        len(json_bytes),
        len(payload),
    )
    return hdr + json_bytes + payload


class CrpcWriter:
    """Single serialized writer thread draining bounded queue with continuous-GOP drop protection."""

    def __init__(
        self,
        out_stream: BinaryIO,
        high_watermark: int = 16,
        on_video_drop: Callable[[], None] | None = None,
    ) -> None:
        self._out = out_stream
        self._high_watermark = max(4, int(high_watermark))
        self._on_video_drop = on_video_drop
        self._cond = threading.Condition()
        self._queue: deque[tuple[int, bool, bytes]] = deque()
        self._awaiting_keyframe = False
        self._closed = False
        self._thread = threading.Thread(target=self._run, name="CrpcWriter", daemon=True)
        self._thread.start()

    def set_on_video_drop(self, cb: Callable[[], None] | None) -> None:
        with self._cond:
            self._on_video_drop = cb

    def send(
        self,
        frame_type: int,
        header_obj: dict[str, Any],
        payload: bytes = b"",
        *,
        is_keyframe: bool = True,
    ) -> None:
        raw = pack_crpc_frame(frame_type, header_obj, payload)
        dropped = False
        drop_cb: Callable[[], None] | None = None
        with self._cond:
            if self._closed:
                return
            if frame_type == FRAME_VIDEO_FRAME:
                if is_keyframe:
                    self._awaiting_keyframe = False
                elif self._awaiting_keyframe:
                    return
                elif len(self._queue) >= self._high_watermark:
                    # Drop stale queued deltas AND hold back future deltas until a fresh IDR arrives
                    self._queue = deque(
                        item for item in self._queue if not (item[0] == FRAME_VIDEO_FRAME and not item[1])
                    )
                    self._awaiting_keyframe = True
                    dropped = True
                    drop_cb = self._on_video_drop
            if not dropped:
                self._queue.append((frame_type, is_keyframe, raw))
            self._cond.notify()
        if dropped and drop_cb is not None:
            try:
                drop_cb()
            except Exception:
                pass

    def _run(self) -> None:
        while True:
            with self._cond:
                while not self._queue and not self._closed:
                    self._cond.wait(timeout=0.2)
                if not self._queue and self._closed:
                    return
                batch = list(self._queue)
                self._queue.clear()
            try:
                for _ft, _kf, raw in batch:
                    self._out.write(raw)
                self._out.flush()
            except (BrokenPipeError, OSError, ValueError):
                with self._cond:
                    self._closed = True
                return

    def close(self, timeout_s: float = 1.5) -> None:
        with self._cond:
            self._closed = True
            self._cond.notify_all()
        if self._thread.is_alive() and threading.current_thread() is not self._thread:
            self._thread.join(timeout=timeout_s)


class HostAgent:
    """Coordinates video capture/encode, audio capture, Win32 input, clipboard, and CRPC IPC."""

    def __init__(self, writer: CrpcWriter) -> None:
        self._writer = writer
        self._target_rect_lock = threading.Lock()
        self._target_rect: dict[str, int] | None = None
        self._shutdown_requested = threading.Event()
        self._drop_idr_lock = threading.Lock()
        self._last_drop_idr_mono = 0.0

        self.input_injector = InputInjector(
            target_rect_provider=self._get_target_rect,
            status_callback=self._on_status,
        )
        self.video_engine = VideoCaptureEngine(
            on_frame=self._on_video_frame,
            on_status=self._on_status,
        )
        self.audio_engine = AudioCaptureEngine(
            on_frame=self._on_audio_frame,
            on_status=self._on_status,
        )
        self._writer.set_on_video_drop(self._schedule_idr_on_drop)

    def _schedule_idr_on_drop(self) -> None:
        now = time.monotonic()
        with self._drop_idr_lock:
            if now - self._last_drop_idr_mono < 0.4:
                return
            self._last_drop_idr_mono = now

        def _req() -> None:
            try:
                if self.video_engine.is_streaming:
                    self.video_engine.request_idr()
            except Exception:
                pass

        threading.Thread(target=_req, name="DropIdrReq", daemon=True).start()

    def _get_target_rect(self) -> dict[str, int]:
        with self._target_rect_lock:
            if self._target_rect is not None:
                return dict(self._target_rect)
        return get_virtual_screen_rect()

    def _set_target_rect_for_display(self, display_id: str | None) -> None:
        try:
            disp = get_display_by_id(display_id)
            with self._target_rect_lock:
                self._target_rect = dict(disp["rect"])
        except Exception:
            with self._target_rect_lock:
                self._target_rect = None

    def _on_status(self, event_type: str, detail: dict[str, Any]) -> None:
        self._writer.send(
            FRAME_STATUS_EVENT,
            {"event": "status", "type": event_type, "detail": detail},
            is_keyframe=True,
        )

    def _on_video_frame(self, ev: VideoFrameEvent) -> None:
        meta = ev.to_meta_dict()
        meta["event"] = "video_frame"
        self._writer.send(
            FRAME_VIDEO_FRAME,
            meta,
            ev.payload,
            is_keyframe=ev.is_keyframe,
        )

    def _on_audio_frame(self, ev: AudioFrameEvent) -> None:
        meta = ev.to_meta_dict()
        meta["event"] = "audio_frame"
        self._writer.send(
            FRAME_AUDIO_FRAME,
            meta,
            ev.payload,
            is_keyframe=True,
        )

    def handle_command(self, req: dict[str, Any]) -> dict[str, Any]:
        req_id = req.get("id")
        cmd = str(req.get("cmd", "")).strip()
        try:
            res = self._dispatch(cmd, req)
            return {"id": req_id, "cmd": cmd, "ok": True, "result": res}
        except ClipboardError as ce:
            return {"id": req_id, "cmd": cmd, "ok": False, "error": {"code": ce.code, "message": str(ce)}}
        except Exception as exc:
            return {
                "id": req_id,
                "cmd": cmd,
                "ok": False,
                "error": {"code": type(exc).__name__, "message": str(exc)},
            }

    def _darwin_binary_paths(self) -> dict[str, str]:
        from ffmpeg_setup import resolve_ffmpeg_paths
        paths: dict[str, str] = {}
        try:
            ff = resolve_ffmpeg_paths().get("ffmpeg")
            if ff is not None:
                paths["videoCapture"] = str(Path(ff).resolve())
        except Exception:
            pass
        try:
            from audio_darwin import HELPER
            paths["systemAudio"] = str(Path(HELPER).resolve())
        except Exception:
            pass
        return paths

    def _dispatch(self, cmd: str, req: dict[str, Any]) -> Any:
        if cmd == "ping":
            return {"pong": True, "tsUs": qpc_us()}

        if cmd == "heartbeat":
            self.input_injector.heartbeat()
            return {"tsUs": qpc_us()}

        if sys.platform == "darwin" and cmd == "get_permissions":
            perms = request_missing_permissions() if req.get("request") else read_permissions()
            return build_tcc_status_payload(perms, binaries=self._darwin_binary_paths())

        if cmd == "list_displays":
            return {
                "displays": list_displays(include_detached=bool(req.get("includeDetached", False))),
                "presets": list_presets(),
            }

        if cmd == "start_stream":
            source = req.get("source", "avfoundation" if sys.platform == "darwin" else "ddagrab")
            if sys.platform == "darwin":
                permissions = read_permissions()
                if not permissions["screenCapture"] or not permissions["postEvent"]:
                    permissions = request_missing_permissions()
                self._on_status(
                    "TCC_PERMISSIONS",
                    build_tcc_status_payload(permissions, binaries=self._darwin_binary_paths()),
                )
            display_id = req.get("displayId")
            self._set_target_rect_for_display(display_id)
            started_watchdog = False
            started_audio = False
            try:
                self.input_injector.start_watchdog()
                started_watchdog = True

                audio_res: dict[str, Any] = {"ok": True, "enabled": False}
                if req.get("audioEnabled", True):
                    started_audio = True
                    audio_res = self.audio_engine.start(
                        codec=req.get("audioCodec", "opus"),
                        frame_ms=int(req.get("audioFrameMs", 10)),
                        bitrate_bps=int(req.get("audioBitrateBps", 96_000)),
                        source=req.get("audioSource", "system" if sys.platform == "darwin" else "wasapi"),
                        synthetic_freq_hz=float(req.get("syntheticFreqHz", 440.0)),
                    )
                else:
                    self.audio_engine.stop()

                vid_res = self.video_engine.start_stream(
                    display_id=display_id,
                    preset_id=req.get("presetId"),
                    width=req.get("width"),
                    height=req.get("height"),
                    fps=req.get("fps"),
                    bitrate_kbps=req.get("bitrateKbps"),
                    codec=req.get("codec"),
                    rc=req.get("rc"),
                    gop_seconds=req.get("gopSeconds"),
                    nvenc_preset=req.get("nvencPreset"),
                    fec_percent=req.get("fecPercent"),
                    encoder_mode=req.get("encoderMode", "auto"),
                    source=source,
                )
                return {"video": vid_res, "audio": audio_res}
            except Exception:
                if started_audio:
                    try:
                        self.audio_engine.stop()
                    except Exception:
                        pass
                if started_watchdog:
                    try:
                        self.input_injector.stop_watchdog(release_held=False)
                    except Exception:
                        pass
                raise

        if cmd == "set_preset":
            return self.video_engine.set_preset(
                preset_id=req.get("presetId"),
                width=req.get("width"),
                height=req.get("height"),
                fps=req.get("fps"),
                bitrate_kbps=req.get("bitrateKbps"),
                codec=req.get("codec"),
                rc=req.get("rc"),
                gop_seconds=req.get("gopSeconds"),
                nvenc_preset=req.get("nvencPreset"),
                fec_percent=req.get("fecPercent"),
            )

        if cmd == "request_idr":
            return self.video_engine.request_idr()

        if cmd == "stop_stream":
            v = self.video_engine.stop_stream()
            a = self.audio_engine.stop()
            rel = self.input_injector.release_all_keys()
            self.input_injector.stop_watchdog(release_held=False)
            return {"video": v, "audio": a, "released": rel}

        if cmd == "inject_mouse":
            return self.input_injector.inject_mouse(req)

        if cmd == "inject_key":
            return self.input_injector.inject_key(req)

        if cmd == "release_all_keys":
            return self.input_injector.release_all_keys()

        if cmd == "get_clipboard":
            return get_clipboard()

        if cmd == "set_clipboard":
            return set_clipboard(req.get("text", ""))

        if cmd == "shutdown":
            self._shutdown_requested.set()
            return {"shutdown": True}

        raise ValueError(f"Unknown command '{cmd}'")

    def serve_stream(self, in_stream: BinaryIO) -> None:
        try:
            while not self._shutdown_requested.is_set():
                line = in_stream.readline(MAX_LINE_BYTES)
                if not line:
                    break
                if len(line) >= MAX_LINE_BYTES and not line.endswith(b"\n"):
                    had_more = False
                    while True:
                        chunk = in_stream.readline(65536)
                        if not chunk:
                            break
                        had_more = True
                        if chunk.endswith(b"\n"):
                            break
                    if had_more:
                        self._writer.send(
                            FRAME_RPC_RESPONSE,
                            {
                                "id": None,
                                "cmd": None,
                                "ok": False,
                                "error": {
                                    "code": "ERR_LINE_TOO_LARGE",
                                    "message": f"JSON line exceeded {MAX_LINE_BYTES} bytes",
                                },
                            },
                            is_keyframe=True,
                        )
                        continue
                text = line.decode("utf-8", errors="replace").strip()
                if not text:
                    continue
                try:
                    req = json.loads(text)
                    if not isinstance(req, dict):
                        raise ValueError("JSON command must be an object")
                    resp = self.handle_command(req)
                except Exception as exc:
                    resp = {
                        "id": None,
                        "cmd": None,
                        "ok": False,
                        "error": {"code": "ERR_INVALID_JSON", "message": str(exc)},
                    }
                self._writer.send(FRAME_RPC_RESPONSE, resp, is_keyframe=True)
        finally:
            self.cleanup()

    def cleanup(self) -> None:
        try:
            self.video_engine.stop_stream()
        except Exception:
            pass
        try:
            self.audio_engine.stop()
        except Exception:
            pass
        try:
            self.input_injector.stop_watchdog(release_held=True)
        except Exception:
            pass


def _configure_windows_stdio_binary() -> None:
    if sys.platform != "win32":
        return
    try:
        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
    except Exception:
        pass


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="CampusStream Host Agent (CRPC IPC)")
    parser.add_argument("--ipc-mode", choices=("stdio", "tcp"), default="stdio")
    parser.add_argument("--tcp-port", type=int, default=0, help="Loopback 127.0.0.1 TCP port")
    if sys.platform == "darwin":
        parser.add_argument("--request-permissions", action="store_true",
                            help="Ask macOS for Screen Recording and input posting access, then exit")
    args = parser.parse_args(argv)
    if sys.platform == "darwin" and args.request_permissions:
        print(json.dumps(request_permissions()))
        return 0

    if args.ipc_mode == "stdio":
        _configure_windows_stdio_binary()
        in_bin = sys.stdin.buffer
        out_bin = sys.stdout.buffer
        writer = CrpcWriter(out_bin)
        agent = HostAgent(writer)
        try:
            agent.serve_stream(in_bin)
        finally:
            writer.close()
        return 0

    # Loopback-only TCP IPC mode (127.0.0.1)
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", int(args.tcp_port)))
    srv.listen(1)
    actual_port = srv.getsockname()[1]
    print(json.dumps({"listening": "127.0.0.1", "port": actual_port}), flush=True)
    conn, _addr = srv.accept()
    try:
        conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        in_bin = conn.makefile("rb", buffering=65536)
        out_bin = conn.makefile("wb", buffering=0)
        writer = CrpcWriter(out_bin)
        agent = HostAgent(writer)
        try:
            agent.serve_stream(in_bin)
        finally:
            writer.close()
            in_bin.close()
            out_bin.close()
    finally:
        conn.close()
        srv.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
