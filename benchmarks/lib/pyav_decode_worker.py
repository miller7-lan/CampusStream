"""Persistent stdin/stdout binary Annex-B H.264/HEVC decode worker using PyAV."""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import struct
import sys

if sys.platform == "win32":
    import msvcrt

_REPO_ROOT = Path(__file__).resolve().parents[2]
_HOST_AGENT_DIR = str(_REPO_ROOT / "host-agent")
if _HOST_AGENT_DIR not in sys.path:
    sys.path.insert(0, _HOST_AGENT_DIR)

import av  # noqa: E402
from clock import qpc_us  # noqa: E402

IN_HEADER = struct.Struct("<II")       # seq (u32), payload_len (u32)
OUT_RECORD = struct.Struct("<IBHHQ")   # seq (u32), ok (u8), width (u16), height (u16), decode_us (u64)


def _read_exact(stream, size: int) -> bytes | None:
    chunks = []
    remaining = size
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            if not chunks:
                return None
            return None
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="PyAV persistent Annex-B decode worker")
    parser.add_argument("--codec", choices=("h264", "hevc"), default="h264")
    args = parser.parse_args(argv)

    if sys.platform == "win32":
        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)

    ctx = av.CodecContext.create(args.codec, "r")
    ctx.thread_count = 2
    try:
        ctx.thread_type = "SLICE"
    except Exception:
        pass
    if hasattr(av.codec.context.Flags, "low_delay"):
        ctx.flags |= av.codec.context.Flags.low_delay

    in_bin = sys.stdin.buffer
    out_bin = sys.stdout.buffer

    while True:
        hdr = _read_exact(in_bin, IN_HEADER.size)
        if hdr is None:
            break
        seq, payload_len = IN_HEADER.unpack(hdr)
        payload = _read_exact(in_bin, payload_len) if payload_len > 0 else b""
        if payload is None:
            break

        t0 = qpc_us()
        ok = 0
        width = 0
        height = 0
        try:
            pkt = av.Packet(payload)
            frames = ctx.decode(pkt)
            if frames:
                frame = frames[-1]
                width = int(frame.width)
                height = int(frame.height)
                ok = 1
            else:
                # Some streams emit parameter sets or buffered frames; report ctx dimensions if known
                width = int(ctx.width or 0)
                height = int(ctx.height or 0)
                ok = 1 if width > 0 and height > 0 else 0
        except Exception:
            ok = 0

        t1 = qpc_us()
        decode_us = max(0, t1 - t0)
        out_bin.write(OUT_RECORD.pack(seq, ok, width, height, decode_us))
        out_bin.flush()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
