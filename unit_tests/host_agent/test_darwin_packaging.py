"""Tests for macOS FFmpeg bundling helpers and bundled-runtime path resolution."""

from __future__ import annotations

import importlib.util
from pathlib import Path
import os
import sys
import tempfile
import unittest
from unittest.mock import patch


REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "host-agent"))

import ffmpeg_setup  # noqa: E402


def _load_bundle_mac_ffmpeg():
    mod_path = REPO_ROOT / "scripts" / "bundle-mac-ffmpeg.py"
    spec = importlib.util.spec_from_file_location("bundle_mac_ffmpeg", mod_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TestDarwinPackaging(unittest.TestCase):
    def test_parse_otool_deps_and_rpaths(self) -> None:
        mod = _load_bundle_mac_ffmpeg()
        otool_l_out = """
/opt/homebrew/bin/ffmpeg:
\t/opt/homebrew/opt/x264/lib/libx264.164.dylib (compatibility version 0.0.0, current version 0.0.0)
\t@rpath/libavcodec.61.dylib (compatibility version 61.0.0, current version 61.19.100)
\t/System/Library/Frameworks/VideoToolbox.framework/Versions/A/VideoToolbox (compatibility version 1.0.0, current version 1.0.0)
\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)
"""
        deps = mod.parse_otool_deps(otool_l_out)
        self.assertEqual(
            deps,
            [
                "/opt/homebrew/opt/x264/lib/libx264.164.dylib",
                "@rpath/libavcodec.61.dylib",
                "/System/Library/Frameworks/VideoToolbox.framework/Versions/A/VideoToolbox",
                "/usr/lib/libSystem.B.dylib",
            ],
        )
        self.assertTrue(mod.is_system_dylib("/System/Library/Frameworks/AVFoundation.framework/Versions/A/AVFoundation"))
        self.assertTrue(mod.is_system_dylib("/usr/lib/libSystem.B.dylib"))
        self.assertFalse(mod.is_system_dylib("/opt/homebrew/opt/x264/lib/libx264.164.dylib"))

        otool_cmd_out = """
Load command 40
          cmd LC_RPATH
      cmdsize 48
         path /opt/homebrew/Cellar/ffmpeg/7.1/lib (offset 12)
"""
        self.assertEqual(mod.parse_otool_rpaths(otool_cmd_out), ["/opt/homebrew/Cellar/ffmpeg/7.1/lib"])

    def test_ffmpeg_setup_bundled_runtime_skips_system_which(self) -> None:
        with patch.object(ffmpeg_setup.sys, "platform", "darwin"), \
             patch.dict("os.environ", {"CAMPUSSTREAM_BUNDLED_RUNTIME": "1"}), \
             patch.object(ffmpeg_setup.shutil, "which", return_value="/opt/homebrew/bin/ffmpeg"):
            paths = ffmpeg_setup.resolve_ffmpeg_paths(Path("/nonexistent/core"))
            self.assertEqual(paths["ffmpeg"], Path("/nonexistent/core/vendor/ffmpeg/bin/ffmpeg"))

    def test_ffmpeg_setup_resolves_staged_ffmpeg_darwin_without_touching_windows_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            win_ff = root / "vendor" / "ffmpeg" / "bin" / "ffmpeg.exe"
            mac_ff = root / "vendor" / "ffmpeg-darwin" / "bin" / "ffmpeg"
            mac_fp = root / "vendor" / "ffmpeg-darwin" / "bin" / "ffprobe"
            win_ff.parent.mkdir(parents=True, exist_ok=True)
            mac_ff.parent.mkdir(parents=True, exist_ok=True)
            win_ff.write_bytes(b"win")
            mac_ff.write_bytes(b"mac")
            mac_fp.write_bytes(b"mac")
            os.chmod(mac_ff, 0o755)
            os.chmod(mac_fp, 0o755)

            with patch.object(ffmpeg_setup.sys, "platform", "darwin"):
                paths = ffmpeg_setup.resolve_ffmpeg_paths(root)
                self.assertEqual(paths["ffmpeg"], mac_ff)
                self.assertEqual(paths["ffprobe"], mac_fp)
                self.assertTrue(win_ff.exists())


if __name__ == "__main__":
    unittest.main()
