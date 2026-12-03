"""Zero-lag NUT stream demuxer, Annex-B NAL parser, and WebCodecs AU cleaner."""

from __future__ import annotations

from dataclasses import dataclass
import io
import re
from typing import BinaryIO, Iterator

from clock import qpc_us

NUT_FILE_ID = b"nut/multimedia container\x00"
FLAG_KEY = 0x0001
FLAG_EOR = 0x0002
FLAG_CODED_PTS = 0x0008
FLAG_STREAM_ID = 0x0010
FLAG_SIZE_MSB = 0x0020
FLAG_CHECKSUM = 0x0040
FLAG_RESERVED = 0x0080
FLAG_SM_DATA = 0x0100
FLAG_HEADER_IDX = 0x0400
FLAG_MATCH_TIME = 0x0800
FLAG_CODED = 0x1000
FLAG_INVALID = 0x2000

# Put 4-byte start code BEFORE 3-byte start code so left-to-right regex consumes 00 00 00 01 cleanly
_STARTCODE_RE = re.compile(rb"\x00\x00\x00\x01|\x00\x00\x01")


@dataclass(frozen=True)
class ParsedAccessUnit:
    payload: bytes
    is_keyframe: bool
    nal_types: tuple[int, ...]
    had_param_sets: bool
    stripped_bytes: int


def split_annexb_nals(data: bytes) -> list[bytes]:
    """Split an Annex-B byte buffer into individual NAL units (without start codes)."""
    if not data:
        return []
    matches = list(_STARTCODE_RE.finditer(data))
    if not matches:
        return [data] if data else []
    nals: list[bytes] = []
    for idx, m in enumerate(matches):
        start = m.end()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(data)
        # Handle case where 00 00 00 01 matched as 00 + 00 00 01? Regex alternation is left-to-right,
        # wait: if 00 00 00 01 appears, \x00\x00\x01 would match at pos+1! Wait: re.finditer scans left-to-right,
        # at pos 0 it sees 00 00 01? Wait: \x00\x00\x00\x01 MUST come FIRST in alternation!
        nal = data[start:end]
        if nal:
            nals.append(nal)
    return nals


class AccessUnitCleaner:
    """Inspects H.264/HEVC Annex-B NALs, caches SPS/PPS/VPS, strips AUD & Filler."""

    def __init__(self, codec: str = "h264") -> None:
        c = codec.lower()
        self.is_hevc = "hevc" in c or "265" in c
        self._vps: bytes | None = None
        self._sps: bytes | None = None
        self._pps: bytes | None = None

    def seed_extradata(self, extradata: bytes | None) -> None:
        if not extradata:
            return
        if b"\x00\x00\x01" in extradata or b"\x00\x00\x00\x01" in extradata:
            for nal in split_annexb_nals(extradata):
                self._maybe_cache_param(nal)
            return
        # Try AVCC / HVCC extradata if non-Annex-B
        if not self.is_hevc and len(extradata) >= 7 and extradata[0] == 1:
            pos = 5
            num_sps = extradata[pos] & 0x1F
            pos += 1
            for _ in range(num_sps):
                if pos + 2 > len(extradata):
                    return
                slen = int.from_bytes(extradata[pos : pos + 2], "big")
                pos += 2
                if pos + slen <= len(extradata):
                    self._sps = extradata[pos : pos + slen]
                pos += slen
            if pos < len(extradata):
                num_pps = extradata[pos]
                pos += 1
                for _ in range(num_pps):
                    if pos + 2 > len(extradata):
                        return
                    plen = int.from_bytes(extradata[pos : pos + 2], "big")
                    pos += 2
                    if pos + plen <= len(extradata):
                        self._pps = extradata[pos : pos + plen]
                    pos += plen
        elif self.is_hevc and len(extradata) >= 23 and extradata[0] == 1:
            num_arrays = extradata[22]
            pos = 23
            for _ in range(num_arrays):
                if pos + 3 > len(extradata):
                    return
                nal_unit_type = extradata[pos] & 0x3F
                num_nalus = int.from_bytes(extradata[pos + 1 : pos + 3], "big")
                pos += 3
                for _ in range(num_nalus):
                    if pos + 2 > len(extradata):
                        return
                    nlen = int.from_bytes(extradata[pos : pos + 2], "big")
                    pos += 2
                    if pos + nlen > len(extradata):
                        return
                    nal = extradata[pos : pos + nlen]
                    if nal:
                        ntype = self._maybe_cache_param(nal)
                        if ntype not in (32, 33, 34):
                            if nal_unit_type == 32:
                                self._vps = nal
                            elif nal_unit_type == 33:
                                self._sps = nal
                            elif nal_unit_type == 34:
                                self._pps = nal
                    pos += nlen

    def _nal_type(self, nal: bytes) -> int:
        if not nal:
            return -1
        if self.is_hevc:
            return (nal[0] >> 1) & 0x3F
        return nal[0] & 0x1F

    def _maybe_cache_param(self, nal: bytes) -> int:
        ntype = self._nal_type(nal)
        if self.is_hevc:
            if ntype == 32:
                self._vps = nal
            elif ntype == 33:
                self._sps = nal
            elif ntype == 34:
                self._pps = nal
        else:
            if ntype == 7:
                self._sps = nal
            elif ntype == 8:
                self._pps = nal
        return ntype

    def process_au(self, raw_annexb: bytes, hint_keyframe: bool = False) -> ParsedAccessUnit | None:
        nals = split_annexb_nals(raw_annexb)
        if not nals:
            return None

        kept: list[bytes] = []
        nal_types: list[int] = []
        stripped_bytes = 0
        has_vps = False
        has_sps = False
        has_pps = False
        is_kf = False

        aud_type = 35 if self.is_hevc else 9
        filler_type = 38 if self.is_hevc else 12

        for nal in nals:
            ntype = self._maybe_cache_param(nal)
            if ntype in (aud_type, filler_type):
                stripped_bytes += len(nal) + 4
                continue
            nal_types.append(ntype)
            if self.is_hevc:
                if ntype == 32:
                    has_vps = True
                elif ntype == 33:
                    has_sps = True
                elif ntype == 34:
                    has_pps = True
                elif ntype in (19, 20, 21):
                    is_kf = True
            else:
                if ntype == 7:
                    has_sps = True
                elif ntype == 8:
                    has_pps = True
                elif ntype == 5:
                    is_kf = True
            kept.append(nal)

        if not kept:
            return None

        is_kf = is_kf or hint_keyframe
        if is_kf:
            if self.is_hevc:
                if not has_vps and self._vps is not None:
                    kept.insert(0, self._vps)
                    nal_types.insert(0, 32)
                    has_vps = True
                if not has_sps and self._sps is not None:
                    ins = (nal_types.index(32) + 1) if 32 in nal_types else 0
                    kept.insert(ins, self._sps)
                    nal_types.insert(ins, 33)
                    has_sps = True
                if not has_pps and self._pps is not None:
                    if 33 in nal_types:
                        ins = nal_types.index(33) + 1
                    elif 32 in nal_types:
                        ins = nal_types.index(32) + 1
                    else:
                        ins = 0
                    kept.insert(ins, self._pps)
                    nal_types.insert(ins, 34)
                    has_pps = True
            else:
                if not has_sps and self._sps is not None:
                    kept.insert(0, self._sps)
                    nal_types.insert(0, 7)
                    has_sps = True
                if not has_pps and self._pps is not None:
                    ins = (nal_types.index(7) + 1) if 7 in nal_types else 0
                    kept.insert(ins, self._pps)
                    nal_types.insert(ins, 8)
                    has_pps = True

        payload = b"".join(b"\x00\x00\x00\x01" + n for n in kept)
        had_params = (has_vps and has_sps and has_pps) if self.is_hevc else (has_sps and has_pps)
        return ParsedAccessUnit(
            payload=payload,
            is_keyframe=is_kf,
            nal_types=tuple(nal_types),
            had_param_sets=had_params,
            stripped_bytes=stripped_bytes,
        )


def _read_exact(stream: BinaryIO, n: int) -> bytes:
    if n <= 0:
        return b""
    chunks: list[bytes] = []
    remaining = n
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            raise EOFError(f"Unexpected EOF after {n - remaining}/{n} bytes")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def _read_v_from_stream(stream: BinaryIO) -> int:
    val = 0
    while True:
        b = _read_exact(stream, 1)[0]
        val = (val << 7) | (b & 0x7F)
        if not (b & 0x80):
            return val


def _get_v(buf: bytes, idx: int) -> tuple[int, int]:
    val = 0
    while True:
        b = buf[idx]
        idx += 1
        val = (val << 7) | (b & 0x7F)
        if not (b & 0x80):
            return val, idx


def _get_s(buf: bytes, idx: int) -> tuple[int, int]:
    v, idx = _get_v(buf, idx)
    v += 1
    return (-(v >> 1)) if (v & 1) else (v >> 1), idx


def _read_s_from_stream(stream: BinaryIO) -> int:
    v = _read_v_from_stream(stream)
    v += 1
    return (-(v >> 1)) if (v & 1) else (v >> 1)


class _PipeBufferedStream:
    """Buffers unbuffered pipe reads into 64 KiB chunks to avoid 1-byte ReadFile syscalls."""

    def __init__(self, raw: BinaryIO, chunk_size: int = 65536) -> None:
        self._raw = raw
        self._chunk_size = chunk_size
        self._buf = bytearray()
        self._pos = 0

    def read(self, n: int = -1) -> bytes:
        if n == 0:
            return b""
        if n < 0:
            rem = bytes(self._buf[self._pos :])
            self._buf.clear()
            self._pos = 0
            rest = self._raw.read()
            return rem + (rest or b"")
        avail = len(self._buf) - self._pos
        if avail <= 0:
            self._buf.clear()
            self._pos = 0
            chunk = self._raw.read(max(self._chunk_size, n))
            if not chunk:
                return b""
            if len(chunk) <= n:
                return chunk
            self._buf.extend(chunk)
            out = bytes(self._buf[:n])
            self._pos = n
            return out
        take = min(avail, n)
        out = bytes(self._buf[self._pos : self._pos + take])
        self._pos += take
        if self._pos >= len(self._buf):
            self._buf.clear()
            self._pos = 0
        return out


class NutStreamReader:
    """Zero-lag incremental NUT demuxer reading directly from FFmpeg stdout pipe."""

    def __init__(self, stream: BinaryIO) -> None:
        self._stream = _PipeBufferedStream(stream)
        self._table: list[tuple[int, int, int, int, int, int] | None] = [None] * 256
        self._elision: list[bytes] = [b""]
        self.extradata: bytes | None = None
        self._header_parsed = False

    def _consume_file_id(self) -> None:
        buf = bytearray()
        while True:
            b = self._stream.read(1)
            if not b:
                raise EOFError("EOF before NUT file_id")
            buf.extend(b)
            if buf.endswith(NUT_FILE_ID):
                return
            if len(buf) > 4096:
                raise ValueError("Invalid NUT stream: missing nut/multimedia container header")

    def _parse_main_header(self, payload: bytes) -> None:
        p = 0
        ver, p = _get_v(payload, p)
        if ver > 3:
            _, p = _get_v(payload, p)
        _scount, p = _get_v(payload, p)
        _max_pts, p = _get_v(payload, p)
        tb_cnt, p = _get_v(payload, p)
        for _ in range(tb_cnt):
            _, p = _get_v(payload, p)
            _, p = _get_v(payload, p)

        table: list[tuple[int, int, int, int, int, int] | None] = [None] * 256
        code = 0
        tmp_pts = 0
        tmp_mul = 1
        tmp_stream = 0
        tmp_head = 0
        while code < 256 and p < len(payload):
            tf, p = _get_v(payload, p)
            tfields, p = _get_v(payload, p)
            if tfields > 0:
                tmp_pts, p = _get_s(payload, p)
            if tfields > 1:
                tmp_mul, p = _get_v(payload, p)
            if tfields > 2:
                tmp_stream, p = _get_v(payload, p)
            if tfields > 3:
                tmp_size, p = _get_v(payload, p)
            else:
                tmp_size = 0
            if tfields > 4:
                tmp_res, p = _get_v(payload, p)
            else:
                tmp_res = 0
            if tfields > 5:
                count, p = _get_v(payload, p)
            else:
                count = tmp_mul - tmp_size
            if tfields > 6:
                _, p = _get_s(payload, p)
            if tfields > 7:
                tmp_head, p = _get_v(payload, p)
            if tfields > 8:
                for _ in range(tfields - 8):
                    _, p = _get_v(payload, p)
            for j in range(count):
                if code == ord("N"):
                    code += 1
                if code >= 256:
                    break
                table[code] = (tf, tmp_mul, tmp_stream, tmp_size + j, tmp_res, tmp_head)
                code += 1

        elision = [b""]
        if p < len(payload):
            hcnt_m1, p = _get_v(payload, p)
            for _ in range(min(hcnt_m1, 256)):
                if p >= len(payload):
                    break
                hlen, p = _get_v(payload, p)
                elision.append(payload[p : p + hlen])
                p += hlen
        self._table = table
        self._elision = elision
        self._header_parsed = True

    def _parse_stream_header(self, payload: bytes) -> None:
        p = 0
        _sid, p = _get_v(payload, p)
        sclass, p = _get_v(payload, p)
        fourcc_len, p = _get_v(payload, p)
        p += fourcc_len
        _tb_id, p = _get_v(payload, p)
        _msb_shift, p = _get_v(payload, p)
        _max_pts, p = _get_v(payload, p)
        _decode_delay, p = _get_v(payload, p)
        _sflags, p = _get_v(payload, p)
        csd_len, p = _get_v(payload, p)
        if sclass == 0 and csd_len > 0 and p + csd_len <= len(payload):
            self.extradata = payload[p : p + csd_len]

    def iter_packets(self) -> Iterator[tuple[bool, bytes, int]]:
        """Yield (is_keyframe, raw_packet_bytes, t_read_end_us) immediately as each frame arrives."""
        self._consume_file_id()
        while True:
            first = self._stream.read(1)
            if not first:
                return
            b = first[0]
            if b == ord("N"):
                try:
                    sc_rest = _read_exact(self._stream, 7)
                    fwd = _read_v_from_stream(self._stream)
                    packet_body = _read_exact(self._stream, fwd)
                except EOFError:
                    return
                sc_type = sc_rest[0]
                data_part = packet_body[:-4] if len(packet_body) >= 4 else b""
                if sc_type == ord("M"):
                    self._parse_main_header(data_part)
                elif sc_type == ord("S"):
                    self._parse_stream_header(data_part)
                continue

            if not self._header_parsed:
                raise RuntimeError("NUT frame encountered before main header")
            entry = self._table[b]
            if entry is None:
                raise RuntimeError(f"Unmapped NUT frame_code={b}")
            flags, mul, _sid, size_lsb, _res, hidx = entry
            try:
                if flags & FLAG_CODED:
                    flags ^= _read_v_from_stream(self._stream)
                if flags & FLAG_CODED_PTS:
                    _read_v_from_stream(self._stream)
                if flags & FLAG_STREAM_ID:
                    _read_v_from_stream(self._stream)
                if flags & FLAG_SIZE_MSB:
                    msb = _read_v_from_stream(self._stream)
                else:
                    msb = 0
                if flags & FLAG_CHECKSUM:
                    _read_exact(self._stream, 4)
                if flags & FLAG_RESERVED:
                    rcnt = _read_v_from_stream(self._stream)
                    for _ in range(rcnt):
                        _read_v_from_stream(self._stream)
                if flags & FLAG_SM_DATA:
                    scnt = _read_v_from_stream(self._stream)
                    for _ in range(scnt):
                        _read_v_from_stream(self._stream)
                        _read_v_from_stream(self._stream)
                if flags & FLAG_HEADER_IDX:
                    hidx = _read_v_from_stream(self._stream)
                if flags & FLAG_MATCH_TIME:
                    _read_s_from_stream(self._stream)

                data_size = size_lsb + msb * mul
                raw_payload = _read_exact(self._stream, data_size)
                t_end = qpc_us()
            except EOFError:
                return

            prefix = self._elision[hidx] if hidx < len(self._elision) else b""
            yield bool(flags & FLAG_KEY), prefix + raw_payload, t_end


class AnnexBAudStreamReader:
    """Fallback Annex-B stream reader splitting AUs on AUD NAL boundaries."""

    def __init__(self, stream: BinaryIO, is_hevc: bool = False, chunk_size: int = 65536) -> None:
        self._stream = stream
        self._aud_marker = b"\x00\x00\x00\x01\x46\x01" if is_hevc else b"\x00\x00\x00\x01\x09"
        self._chunk_size = chunk_size

    def iter_aus(self) -> Iterator[tuple[bool, bytes, int]]:
        buf = bytearray()
        while True:
            chunk = self._stream.read(self._chunk_size)
            if not chunk:
                if buf:
                    yield False, bytes(buf), qpc_us()
                return
            buf.extend(chunk)
            while True:
                first = buf.find(self._aud_marker)
                if first == -1:
                    break
                second = buf.find(self._aud_marker, first + len(self._aud_marker))
                if second == -1:
                    break
                au = bytes(buf[:second])
                del buf[:second]
                if au:
                    yield False, au, qpc_us()
