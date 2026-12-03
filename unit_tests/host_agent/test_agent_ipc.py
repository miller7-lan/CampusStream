"""End-to-end subprocess IPC tests for host-agent/agent.py CRPC framing (stdio & loopback tcp)."""

from __future__ import annotations

import json
from pathlib import Path
import socket
import struct
import subprocess
import sys
import time

from agent import (
    CRPC_HEADER_STRUCT,
    CRPC_MAGIC,
    FRAME_AUDIO_FRAME,
    FRAME_RPC_RESPONSE,
    FRAME_STATUS_EVENT,
    FRAME_VIDEO_FRAME,
)

PROJECT_ROOT = Path(__file__).resolve().parents[2]
AGENT_SCRIPT = PROJECT_ROOT / "host-agent" / "agent.py"


def _read_exact_stream(stream, n: int) -> bytes:
    chunks: list[bytes] = []
    rem = n
    while rem > 0:
        b = stream.read(rem)
        if not b:
            raise EOFError(f"EOF reading {n - rem}/{n} bytes")
        chunks.append(b)
        rem -= len(b)
    return b"".join(chunks)


def _read_crpc_frame(stream) -> tuple[int, dict, bytes]:
    hdr = _read_exact_stream(stream, CRPC_HEADER_STRUCT.size)
    magic, ver, ftype, _res, json_len, payload_len = CRPC_HEADER_STRUCT.unpack(hdr)
    assert magic == CRPC_MAGIC
    assert ver == 1
    meta = json.loads(_read_exact_stream(stream, json_len).decode("utf-8"))
    payload = _read_exact_stream(stream, payload_len)
    return ftype, meta, payload


def _send_cmd(stdin_stream, req: dict) -> None:
    line = (json.dumps(req) + "\n").encode("utf-8")
    stdin_stream.write(line)
    stdin_stream.flush()


def _wait_for_rpc(stream, req_id: int, collected_video: list, collected_audio: list, collected_status: list) -> dict:
    while True:
        ftype, meta, payload = _read_crpc_frame(stream)
        if ftype == FRAME_VIDEO_FRAME:
            collected_video.append((meta, payload))
        elif ftype == FRAME_AUDIO_FRAME:
            collected_audio.append((meta, payload))
        elif ftype == FRAME_STATUS_EVENT:
            collected_status.append(meta)
        elif ftype == FRAME_RPC_RESPONSE:
            if meta.get("id") == req_id:
                return meta


def test_agent_stdio_e2e_crpc_lifecycle() -> None:
    proc = subprocess.Popen(
        [sys.executable, str(AGENT_SCRIPT), "--ipc-mode", "stdio"],
        cwd=str(PROJECT_ROOT),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        bufsize=0,
    )
    assert proc.stdin is not None and proc.stdout is not None

    videos: list[tuple[dict, bytes]] = []
    audios: list[tuple[dict, bytes]] = []
    statuses: list[dict] = []

    try:
        # 1. ping
        _send_cmd(proc.stdin, {"id": 1, "cmd": "ping"})
        r1 = _wait_for_rpc(proc.stdout, 1, videos, audios, statuses)
        assert r1["ok"] is True and r1["result"]["pong"] is True

        # 2. list_displays
        _send_cmd(proc.stdin, {"id": 2, "cmd": "list_displays"})
        r2 = _wait_for_rpc(proc.stdout, 2, videos, audios, statuses)
        assert r2["ok"] is True
        assert len(r2["result"]["displays"]) >= 1
        assert len(r2["result"]["presets"]) >= 4

        # 3. start_stream(testpattern + synthetic audio)
        _send_cmd(
            proc.stdin,
            {
                "id": 3,
                "cmd": "start_stream",
                "presetId": "smooth",
                "source": "testpattern",
                "encoderMode": "nvenc",
                "audioSource": "synthetic",
                "audioCodec": "opus",
                "audioFrameMs": 10,
            },
        )
        r3 = _wait_for_rpc(proc.stdout, 3, videos, audios, statuses)
        assert r3["ok"] is True

        # Pump until we have both video_frame and audio_frame
        deadline = time.perf_counter() + 2.5
        while time.perf_counter() < deadline and (len(videos) < 5 or len(audios) < 5):
            ftype, meta, payload = _read_crpc_frame(proc.stdout)
            if ftype == FRAME_VIDEO_FRAME:
                videos.append((meta, payload))
            elif ftype == FRAME_AUDIO_FRAME:
                audios.append((meta, payload))
            elif ftype == FRAME_STATUS_EVENT:
                statuses.append(meta)

        assert len(videos) >= 5
        assert len(audios) >= 5
        assert videos[0][0]["isKeyframe"] is True
        assert videos[0][0]["payloadBytes"] == len(videos[0][1])
        assert audios[0][0]["codec"] == "opus"
        assert audios[0][0]["payloadBytes"] == len(audios[0][1])

        # 4. set_preset -> balanced (1920x1080)
        _send_cmd(proc.stdin, {"id": 4, "cmd": "set_preset", "presetId": "balanced"})
        r4 = _wait_for_rpc(proc.stdout, 4, videos, audios, statuses)
        assert r4["ok"] is True and r4["result"]["preset"]["id"] == "balanced"

        # 5. request_idr
        _send_cmd(proc.stdin, {"id": 5, "cmd": "request_idr"})
        r5 = _wait_for_rpc(proc.stdout, 5, videos, audios, statuses)
        assert r5["ok"] is True

        # 6. inject_mouse (zero-delta no-op) / inject_key / release_all_keys / get_clipboard
        _send_cmd(proc.stdin, {"id": 6, "cmd": "heartbeat"})
        r6 = _wait_for_rpc(proc.stdout, 6, videos, audios, statuses)
        assert r6["ok"] is True

        _send_cmd(proc.stdin, {"id": 61, "cmd": "inject_mouse", "mode": "rel", "dx": 0, "dy": 0, "buttons": 0})
        r61 = _wait_for_rpc(proc.stdout, 61, videos, audios, statuses)
        assert r61["cmd"] == "inject_mouse" and "result" in r61

        _send_cmd(proc.stdin, {"id": 62, "cmd": "inject_key", "scancode": 0x2A, "down": True})
        r62 = _wait_for_rpc(proc.stdout, 62, videos, audios, statuses)
        assert r62["cmd"] == "inject_key" and "result" in r62

        _send_cmd(proc.stdin, {"id": 63, "cmd": "get_clipboard"})
        r63 = _wait_for_rpc(proc.stdout, 63, videos, audios, statuses)
        assert r63["ok"] is True and "seq" in r63["result"]

        _send_cmd(proc.stdin, {"id": 7, "cmd": "release_all_keys"})
        r7 = _wait_for_rpc(proc.stdout, 7, videos, audios, statuses)
        assert r7["ok"] is True and r7["result"]["keysReleased"] >= 1

        # 7. stop_stream
        _send_cmd(proc.stdin, {"id": 8, "cmd": "stop_stream"})
        r8 = _wait_for_rpc(proc.stdout, 8, videos, audios, statuses)
        assert r8["ok"] is True

        # 8. shutdown
        _send_cmd(proc.stdin, {"id": 9, "cmd": "shutdown"})
        r9 = _wait_for_rpc(proc.stdout, 9, videos, audios, statuses)
        assert r9["ok"] is True and r9["result"]["shutdown"] is True

        rc = proc.wait(timeout=3.0)
        assert rc == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=2.0)


def test_agent_tcp_loopback_mode() -> None:
    proc = subprocess.Popen(
        [sys.executable, str(AGENT_SCRIPT), "--ipc-mode", "tcp", "--tcp-port", "0"],
        cwd=str(PROJECT_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    assert proc.stdout is not None
    try:
        info = json.loads(proc.stdout.readline().decode("utf-8"))
        assert info["listening"] == "127.0.0.1"
        port = int(info["port"])

        with socket.create_connection(("127.0.0.1", port), timeout=3.0) as sock:
            sock_in = sock.makefile("rb", buffering=0)
            sock.sendall(b'{"id": 10, "cmd": "ping"}\n')
            ftype, meta, payload = _read_crpc_frame(sock_in)
            assert ftype == FRAME_RPC_RESPONSE
            assert meta["id"] == 10 and meta["ok"] is True and meta["result"]["pong"] is True
            assert payload == b""
            sock.sendall(b'{"id": 11, "cmd": "shutdown"}\n')
            ftype2, meta2, _ = _read_crpc_frame(sock_in)
            assert ftype2 == FRAME_RPC_RESPONSE and meta2["id"] == 11
            sock_in.close()

        rc = proc.wait(timeout=3.0)
        assert rc == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=2.0)


def test_agent_tcp_large_1mib_clipboard_latency_and_escaped_payload() -> None:
    # Preserve and restore live clipboard text so test stays non-destructive
    sys.path.insert(0, str(PROJECT_ROOT / "host-agent"))
    from clipboard_win32 import get_clipboard, set_clipboard

    orig_clip = get_clipboard()

    proc = subprocess.Popen(
        [sys.executable, str(AGENT_SCRIPT), "--ipc-mode", "tcp", "--tcp-port", "0"],
        cwd=str(PROJECT_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    assert proc.stdout is not None
    try:
        info = json.loads(proc.stdout.readline().decode("utf-8"))
        port = int(info["port"])

        with socket.create_connection(("127.0.0.1", port), timeout=5.0) as sock:
            sock_in = sock.makefile("rb", buffering=65536)

            # 1. 1_048_576-byte ASCII set_clipboard over TCP must complete in < 300 ms
            ascii_payload = "A" * 1_048_576
            line1 = (json.dumps({"id": 101, "cmd": "set_clipboard", "text": ascii_payload}) + "\n").encode("utf-8")
            t0 = time.perf_counter()
            sock.sendall(line1)
            ftype1, meta1, _ = _read_crpc_frame(sock_in)
            dt_ms = (time.perf_counter() - t0) * 1000.0
            assert ftype1 == FRAME_RPC_RESPONSE
            assert meta1["id"] == 101 and meta1["ok"] is True
            assert dt_ms < 300.0, f"1 MiB TCP set_clipboard took {dt_ms:.1f} ms (expected < 300 ms)"

            # 2. 1_048_576-byte escaped '"' (> 2 MiB serialized JSON) must return a single response with caller's id
            escaped_payload = '"' * 1_048_576
            line2 = (json.dumps({"id": 102, "cmd": "set_clipboard", "text": escaped_payload}) + "\n").encode("utf-8")
            assert len(line2) > 2 * 1024 * 1024
            sock.sendall(line2)
            ftype2, meta2, _ = _read_crpc_frame(sock_in)
            assert ftype2 == FRAME_RPC_RESPONSE
            assert meta2["id"] == 102 and meta2["ok"] is True

            # 3. Line exceeding 8 MiB MAX_LINE_BYTES drains cleanly and emits single ERR_LINE_TOO_LARGE
            oversized = b'{"id": 103, "cmd": "set_clipboard", "text": "' + (b"x" * (8 * 1024 * 1024 + 512)) + b'"}\n'
            sock.sendall(oversized)
            ftype3, meta3, _ = _read_crpc_frame(sock_in)
            assert ftype3 == FRAME_RPC_RESPONSE
            assert meta3["ok"] is False and meta3["error"]["code"] == "ERR_LINE_TOO_LARGE"

            # Subsequent command parses cleanly (no split-line residue)
            sock.sendall(b'{"id": 104, "cmd": "ping"}\n')
            ftype4, meta4, _ = _read_crpc_frame(sock_in)
            assert ftype4 == FRAME_RPC_RESPONSE and meta4["id"] == 104 and meta4["ok"] is True

            sock.sendall(b'{"id": 105, "cmd": "shutdown"}\n')
            ftype5, meta5, _ = _read_crpc_frame(sock_in)
            assert ftype5 == FRAME_RPC_RESPONSE and meta5["id"] == 105
            sock_in.close()

        rc = proc.wait(timeout=3.0)
        assert rc == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=2.0)
        if orig_clip.get("available"):
            try:
                set_clipboard(orig_clip["text"])
            except Exception:
                pass
