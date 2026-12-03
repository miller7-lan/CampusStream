"""FFmpeg arguments for Quartz display capture and VideoToolbox encoding."""

from __future__ import annotations

import platform

from presets import StreamPreset


def macos_supports_cbr(version_str: str | None = None) -> bool:
    """Return True on macOS 13+ where kVTCompressionPropertyKey_ConstantBitRate exists."""
    ver = platform.mac_ver()[0] if version_str is None else str(version_str)
    major = ver.split(".", 1)[0].strip()
    return major.isdigit() and int(major) >= 13


def avfoundation_input(screen_index: int, preset: StreamPreset, *, cpu: bool) -> list[str]:
    if screen_index < 0:
        raise ValueError("AVFoundation screen index must be non-negative")
    # A numeric AVFoundation device index includes cameras before the screens.
    # The named screen instead uses its ordinal in CGGetActiveDisplayList.
    return [
        "-f", "avfoundation", "-framerate", str(preset.fps),
        "-capture_cursor", "1", "-pixel_format", "nv12",
        "-i", f"Capture screen {screen_index}:none",
        "-vf", f"scale={preset.width}:{preset.height}:flags=bilinear",
        "-r", str(preset.fps), "-pix_fmt", "yuv420p" if cpu else "nv12",
    ]


def videotoolbox_encoder(preset: StreamPreset, gop: int, *, supports_cbr: bool) -> list[str]:
    # Accept the same codec identifiers on the control channel as Windows.
    hevc = "hevc" in preset.codec.lower()
    bitrate = preset.bitrate_kbps
    peak = min(250_000, round(bitrate * 1.5)) if preset.rc == "vbr" else bitrate
    args = [
        "-c:v", "hevc_videotoolbox" if hevc else "h264_videotoolbox",
        "-profile:v", "main" if hevc else "high",
        "-realtime", "1", "-prio_speed", "1", "-bf", "0", "-g", str(gop),
        "-b:v", f"{bitrate}k", "-maxrate", f"{peak}k", "-bufsize", f"{peak}k",
        "-colorspace", "bt709", "-color_primaries", "bt709",
        "-color_trc", "bt709", "-color_range", "tv",
    ]
    if preset.rc == "cbr" and supports_cbr:
        args.extend(["-constant_bit_rate", "1"])
    return args
