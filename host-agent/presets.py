"""Quality preset loader and validation for CampusStream host-agent."""

from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
from typing import Any

PRESETS_FILE = Path(__file__).resolve().with_name("presets.json")
MAX_ALLOWED_BITRATE_KBPS = 250_000
MIN_ALLOWED_BITRATE_KBPS = 500
MIN_ALLOWED_FPS = 10
MAX_ALLOWED_FPS = 240
MIN_GOP_SECONDS = 1
MAX_GOP_SECONDS = 5
DEFAULT_GOP_SECONDS = 3
MIN_FEC_PERCENT = 0
MAX_FEC_PERCENT = 30
DEFAULT_FEC_PERCENT = 15
DEFAULT_NVENC_PRESET = "p2"
VALID_CODECS = {"h264_nvenc", "hevc_nvenc", "libx264", "h264", "hevc"}
VALID_RC = {"vbr", "cbr"}
VALID_NVENC_PRESETS = {"p1", "p2", "p3", "p4"}


@dataclass(frozen=True)
class StreamPreset:
    id: str
    index: int
    label: str
    width: int
    height: int
    fps: int
    bitrate_kbps: int
    codec: str
    rc: str
    native: bool
    gop_seconds: int = DEFAULT_GOP_SECONDS
    nvenc_preset: str = DEFAULT_NVENC_PRESET
    fec_percent: int = DEFAULT_FEC_PERCENT

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "index": self.index,
            "label": self.label,
            "width": self.width,
            "height": self.height,
            "fps": self.fps,
            "bitrateKbps": self.bitrate_kbps,
            "codec": self.codec,
            "rc": self.rc,
            "native": self.native,
            "gopSeconds": self.gop_seconds,
            "nvencPreset": self.nvenc_preset,
            "fecPercent": self.fec_percent,
        }


def load_presets_config(path: Path | str | None = None) -> dict[str, Any]:
    target = Path(path) if path is not None else PRESETS_FILE
    with target.open("r", encoding="utf-8") as fh:
        data = json.load(fh)
    if "presets" not in data or not isinstance(data["presets"], dict):
        raise ValueError(f"Invalid presets config in {target}: missing 'presets' map")
    return data


def list_presets(path: Path | str | None = None) -> list[dict[str, Any]]:
    cfg = load_presets_config(path)
    def_gop = int(cfg.get("defaultGopSeconds", DEFAULT_GOP_SECONDS))
    def_nvenc = str(cfg.get("defaultNvencPreset", DEFAULT_NVENC_PRESET))
    def_fec = int(cfg.get("defaultFecPercent", DEFAULT_FEC_PERCENT))
    items: list[dict[str, Any]] = []
    for raw in cfg["presets"].values():
        entry = dict(raw)
        entry.setdefault("rc", "cbr")
        entry.setdefault("gopSeconds", def_gop)
        entry.setdefault("nvencPreset", def_nvenc)
        entry.setdefault("fecPercent", def_fec)
        items.append(entry)
    items.sort(key=lambda item: int(item.get("index", 0)))
    return items


def normalize_codec_name(codec: str | None, fallback: str = "h264_nvenc") -> str:
    if not codec:
        return fallback
    c = str(codec).strip().lower()
    if c == "h264":
        return "h264_nvenc"
    if c == "hevc":
        return "hevc_nvenc"
    if c not in VALID_CODECS:
        raise ValueError(f"Unsupported codec '{codec}'; expected one of {sorted(VALID_CODECS)}")
    return c


def normalize_rc(rc: str | None, fallback: str = "vbr") -> str:
    """Validate and normalize rate-control mode ('vbr' or 'cbr')."""
    if rc is None or str(rc).strip() == "":
        return fallback
    val = str(rc).strip().lower()
    if val not in VALID_RC:
        raise ValueError(f"Unsupported rc '{rc}'; expected one of {sorted(VALID_RC)}")
    return val


def normalize_nvenc_preset(nvenc_preset: str | None, fallback: str = DEFAULT_NVENC_PRESET) -> str:
    """Validate and normalize NVENC speed preset ('p1'..'p4')."""
    if nvenc_preset is None or str(nvenc_preset).strip() == "":
        return fallback
    val = str(nvenc_preset).strip().lower()
    if val not in VALID_NVENC_PRESETS:
        raise ValueError(
            f"Unsupported nvencPreset '{nvenc_preset}'; expected one of {sorted(VALID_NVENC_PRESETS)}"
        )
    return val


def _parse_strict_int(value: Any, name: str) -> int:
    if isinstance(value, bool):
        raise ValueError(f"{name} must be an integer, got bool")
    if isinstance(value, (int, float)):
        if isinstance(value, float) and not value.is_integer():
            raise ValueError(f"{name}={value} must be an integer")
        return int(value)
    if isinstance(value, str):
        stripped = value.strip()
        if not stripped:
            raise ValueError(f"{name} must not be empty")
        return int(stripped)
    raise ValueError(f"Invalid {name}: {value!r}")


def validate_gop_seconds(gop_seconds: Any, fallback: int = DEFAULT_GOP_SECONDS) -> int:
    """Validate keyframe interval in seconds [1, 5]."""
    if gop_seconds is None:
        return fallback
    val = _parse_strict_int(gop_seconds, "gopSeconds")
    if not (MIN_GOP_SECONDS <= val <= MAX_GOP_SECONDS):
        raise ValueError(
            f"gopSeconds={val} out of allowed range [{MIN_GOP_SECONDS}, {MAX_GOP_SECONDS}]"
        )
    return val


def validate_fec_percent(fec_percent: Any, fallback: int = DEFAULT_FEC_PERCENT) -> int:
    """Validate UDP FEC redundancy percentage [0, 30]."""
    if fec_percent is None:
        return fallback
    val = _parse_strict_int(fec_percent, "fecPercent")
    if not (MIN_FEC_PERCENT <= val <= MAX_FEC_PERCENT):
        raise ValueError(
            f"fecPercent={val} out of allowed range [{MIN_FEC_PERCENT}, {MAX_FEC_PERCENT}]"
        )
    return val


def resolve_preset(
    preset_id: str | None = None,
    *,
    width: int | None = None,
    height: int | None = None,
    fps: int | None = None,
    bitrate_kbps: int | None = None,
    codec: str | None = None,
    rc: str | None = None,
    gop_seconds: int | None = None,
    nvenc_preset: str | None = None,
    fec_percent: int | None = None,
    native_rect: dict[str, int] | None = None,
    config_path: Path | str | None = None,
) -> StreamPreset:
    cfg = load_presets_config(config_path)
    presets_map: dict[str, dict[str, Any]] = cfg["presets"]
    pid = preset_id or cfg.get("defaultPresetId", "balanced")
    if pid not in presets_map:
        raise KeyError(f"Unknown presetId '{pid}'; available: {sorted(presets_map)}")

    raw = presets_map[pid]
    is_native = bool(raw.get("native", False))
    resolved_w = int(width) if width is not None else (
        int(native_rect["width"]) if (is_native and native_rect and "width" in native_rect) else int(raw["width"])
    )
    resolved_h = int(height) if height is not None else (
        int(native_rect["height"]) if (is_native and native_rect and "height" in native_rect) else int(raw["height"])
    )
    resolved_fps = _parse_strict_int(fps, "fps") if fps is not None else int(raw["fps"])
    resolved_kbps = _parse_strict_int(bitrate_kbps, "bitrateKbps") if bitrate_kbps is not None else int(raw["bitrateKbps"])
    resolved_codec = normalize_codec_name(codec, fallback=str(raw.get("codec", "h264_nvenc")))
    resolved_rc = normalize_rc(rc, fallback=normalize_rc(raw.get("rc", "cbr")))
    resolved_gop_s = validate_gop_seconds(
        gop_seconds,
        fallback=int(raw.get("gopSeconds", cfg.get("defaultGopSeconds", DEFAULT_GOP_SECONDS))),
    )
    resolved_nvenc_preset = normalize_nvenc_preset(
        nvenc_preset,
        fallback=str(raw.get("nvencPreset", cfg.get("defaultNvencPreset", DEFAULT_NVENC_PRESET))),
    )
    resolved_fec = validate_fec_percent(
        fec_percent,
        fallback=int(raw.get("fecPercent", cfg.get("defaultFecPercent", DEFAULT_FEC_PERCENT))),
    )

    max_kbps = int(cfg.get("maxBitrateKbps", MAX_ALLOWED_BITRATE_KBPS))
    min_kbps = int(cfg.get("minBitrateKbps", MIN_ALLOWED_BITRATE_KBPS))
    if not (min_kbps <= resolved_kbps <= max_kbps):
        raise ValueError(
            f"bitrateKbps={resolved_kbps} out of allowed range [{min_kbps}, {max_kbps}]"
        )
    if not (MIN_ALLOWED_FPS <= resolved_fps <= MAX_ALLOWED_FPS):
        raise ValueError(f"fps={resolved_fps} out of allowed range [{MIN_ALLOWED_FPS}, {MAX_ALLOWED_FPS}]")
    if resolved_w < 128 or resolved_h < 128 or (resolved_w % 2 != 0) or (resolved_h % 2 != 0):
        raise ValueError(
            f"Invalid resolution {resolved_w}x{resolved_h}: must be even integers >= 128"
        )

    return StreamPreset(
        id=pid,
        index=int(raw.get("index", 0)),
        label=str(raw.get("label", pid)),
        width=resolved_w,
        height=resolved_h,
        fps=resolved_fps,
        bitrate_kbps=resolved_kbps,
        codec=resolved_codec,
        rc=resolved_rc,
        native=is_native,
        gop_seconds=resolved_gop_s,
        nvenc_preset=resolved_nvenc_preset,
        fec_percent=resolved_fec,
    )
