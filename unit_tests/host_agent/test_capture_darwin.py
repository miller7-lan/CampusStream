"""Command construction is portable. Native tests require Apple's media frameworks."""

import io
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

from capture_darwin import avfoundation_input, macos_supports_cbr, videotoolbox_encoder
import ffmpeg_setup
from presets import resolve_preset


class DarwinCaptureOptions(unittest.TestCase):
    def test_selects_screen_by_ordinal_and_scales_to_preset(self):
        preset = resolve_preset("balanced")
        args = avfoundation_input(2, preset, cpu=False)
        self.assertEqual(args[args.index("-i") + 1], "Capture screen 2:none")
        self.assertEqual(args[args.index("-vf") + 1], "scale=1920:1080:flags=bilinear")
        self.assertEqual(args[args.index("-framerate") + 1], "60")
        self.assertEqual(args[args.index("-pix_fmt") + 1], "nv12")
        with self.assertRaises(ValueError):
            avfoundation_input(-1, preset, cpu=False)

    def test_videotoolbox_uses_preset_rates_and_gop(self):
        for codec in ("h264", "hevc"):
            for rc in ("vbr", "cbr"):
                with self.subTest(codec=codec, rc=rc):
                    preset = resolve_preset("ultra", codec=codec, rc=rc, gop_seconds=2)
                    args = videotoolbox_encoder(preset, preset.fps * preset.gop_seconds, supports_cbr=True)
                    self.assertEqual(args[args.index("-c:v") + 1], f"{codec}_videotoolbox")
                    self.assertEqual(args[args.index("-bf") + 1], "0")
                    self.assertEqual(args[args.index("-g") + 1], "120")
                    self.assertEqual(args[args.index("-b:v") + 1], "25000k")
                    self.assertEqual(args[args.index("-maxrate") + 1], "37500k" if rc == "vbr" else "25000k")
                    self.assertEqual("-constant_bit_rate" in args, rc == "cbr")
        args = videotoolbox_encoder(resolve_preset("max"), 180, supports_cbr=False)
        self.assertNotIn("-constant_bit_rate", args)
        self.assertEqual(args[args.index("-maxrate") + 1], "120000k")

    def test_macos_cbr_version_detection_handles_missing_and_old_versions(self):
        self.assertTrue(macos_supports_cbr("13.0"))
        self.assertTrue(macos_supports_cbr("15.2.1"))
        self.assertFalse(macos_supports_cbr("12.7.6"))
        self.assertFalse(macos_supports_cbr(""))
        self.assertFalse(macos_supports_cbr("unknown"))

    def test_setup_on_mac_uses_local_install(self):
        with tempfile.TemporaryDirectory() as d, patch.object(sys, "platform", "darwin"):
            root = Path(d)
            bindir = root / "vendor" / "ffmpeg" / "bin"
            bindir.mkdir(parents=True)
            with patch.object(ffmpeg_setup.shutil, "which", return_value=None):
                with self.assertRaisesRegex(FileNotFoundError, "VideoToolbox"):
                    ffmpeg_setup.setup_ffmpeg(project_root=root)
                for name in ("ffmpeg", "ffprobe"):
                    (bindir / name).touch(mode=0o755)
                paths = ffmpeg_setup.setup_ffmpeg(project_root=root, force=True)
                self.assertEqual(paths["ffmpeg"], bindir / "ffmpeg")

    def test_darwin_permission_denied_does_not_fallback_and_emits_tcc_path(self):
        try:
            import capture_encode
        except ModuleNotFoundError as exc:
            self.skipTest(str(exc))
        from types import SimpleNamespace

        with tempfile.TemporaryDirectory() as d:
            fake_ffmpeg = Path(d) / "ffmpeg"
            fake_ffmpeg.write_text("#!/bin/sh\n")
            fake_ffmpeg.chmod(0o755)
            statuses = []
            disp = {
                "id": "10",
                "rect": {"x": 0, "y": 0, "width": 1280, "height": 720},
                "pixelWidth": 1280,
                "pixelHeight": 720,
                "avfoundationScreenIndex": 0,
            }
            with patch.object(capture_encode.sys, "platform", "darwin"), \
                 patch.object(capture_encode, "DEFAULT_SOURCE", "avfoundation"), \
                 patch.object(capture_encode, "HARDWARE_ENCODER", "videotoolbox"):
                engine = capture_encode.VideoCaptureEngine(
                    on_frame=lambda _: None,
                    on_status=lambda kind, detail: statuses.append((kind, detail)),
                    ffmpeg_exe=fake_ffmpeg,
                    display_resolver=lambda _id: disp,
                )

                def fake_spawn(preset, *, use_cpu, use_scale_cuda):
                    ev = threading.Event()
                    ev.set()
                    return SimpleNamespace(
                        worker_id=1,
                        preset=preset,
                        use_cpu=use_cpu,
                        ready_or_exit_event=ev,
                        first_keyframe_event=threading.Event(),
                        stderr_lines=["[avfoundation @ 0x1] Error opening input: Operation not permitted"],
                        stop=lambda: None,
                    )

                engine._spawn_worker = fake_spawn
                with self.assertRaises(PermissionError) as ctx:
                    engine.start_stream(source="avfoundation", encoder_mode="auto")
                self.assertIn(str(fake_ffmpeg.resolve()), str(ctx.exception))
                tcc = [detail for kind, detail in statuses if kind == "TCC_PERMISSIONS"]
                self.assertEqual(len(tcc), 1)
                self.assertEqual(tcc[0]["deniedBinaries"][0]["path"], str(fake_ffmpeg.resolve()))
                self.assertFalse(any(kind == "ENCODER_FALLBACK_CPU" for kind, _ in statuses))

    def test_darwin_videotoolbox_unrecognized_option_falls_back_to_cpu(self):
        try:
            import capture_encode
        except ModuleNotFoundError as exc:
            self.skipTest(str(exc))
        from types import SimpleNamespace

        statuses = []
        disp = {
            "id": "10",
            "rect": {"x": 0, "y": 0, "width": 1280, "height": 720},
            "pixelWidth": 1280,
            "pixelHeight": 720,
            "avfoundationScreenIndex": 0,
        }
        with patch.object(capture_encode.sys, "platform", "darwin"), \
             patch.object(capture_encode, "DEFAULT_SOURCE", "avfoundation"), \
             patch.object(capture_encode, "HARDWARE_ENCODER", "videotoolbox"):
            engine = capture_encode.VideoCaptureEngine(
                on_frame=lambda _: None,
                on_status=lambda kind, detail: statuses.append((kind, detail)),
                ffmpeg_exe=Path("/usr/bin/true"),
                display_resolver=lambda _id: disp,
            )
            seen_cpu = []

            def fake_spawn(preset, *, use_cpu, use_scale_cuda):
                seen_cpu.append(use_cpu)
                ready = threading.Event()
                ready.set()
                kf = threading.Event()
                if use_cpu:
                    kf.set()
                return SimpleNamespace(
                    worker_id=len(seen_cpu),
                    preset=preset,
                    use_cpu=use_cpu,
                    ready_or_exit_event=ready,
                    first_keyframe_event=kf,
                    stderr_lines=[] if use_cpu else ["Unrecognized option 'prio_speed'."],
                    stop=lambda: None,
                )

            engine._spawn_worker = fake_spawn
            res = engine.start_stream(source="avfoundation", encoder_mode="auto")
            self.assertEqual(seen_cpu, [False, True])
            self.assertEqual(res["encoderMode"], "cpu")
            fb = [detail for kind, detail in statuses if kind == "ENCODER_FALLBACK_CPU"]
            self.assertEqual(len(fb), 1)
            self.assertIn("prio_speed", fb[0]["reason"])


@unittest.skipUnless(sys.platform == "darwin", "AVFoundation and VideoToolbox require macOS")
class DarwinNativeCapture(unittest.TestCase):
    def setUp(self):
        try:
            self.ffmpeg = ffmpeg_setup.require_ffmpeg_paths()["ffmpeg"]
        except FileNotFoundError as exc:
            self.skipTest(str(exc))

    def test_nut_and_annex_b_compatibility(self):
        from capture_encode import build_ffmpeg_command
        from nal_parser import AccessUnitCleaner, NutStreamReader

        encoders = subprocess.check_output([self.ffmpeg, "-hide_banner", "-encoders"], text=True)
        for codec in ("h264", "hevc"):
            for rc in ("vbr", "cbr"):
                with self.subTest(codec=codec, rc=rc):
                    if f"{codec}_videotoolbox" not in encoders:
                        self.skipTest(f"FFmpeg was built without {codec}_videotoolbox")
                    preset = resolve_preset("smooth", width=320, height=240, codec=codec, rc=rc)
                    cmd = build_ffmpeg_command(ffmpeg_exe=self.ffmpeg, preset=preset, source="testpattern")
                    result = subprocess.run(
                        cmd, input=bytes(320 * 240 * 3 // 2 * 5),
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr.decode(errors="replace"))
                    reader = NutStreamReader(io.BytesIO(result.stdout))
                    hint, packet, _ = next(reader.iter_packets())
                    cleaner = AccessUnitCleaner(codec)
                    cleaner.seed_extradata(reader.extradata)
                    frame = cleaner.process_au(packet, hint_keyframe=hint)
                    self.assertIsNotNone(frame)
                    self.assertTrue(frame.is_keyframe and frame.had_param_sets)

    def test_capture_selected_display(self):
        import Quartz
        from capture_encode import VideoCaptureEngine
        from display_darwin import list_displays

        if not Quartz.CGPreflightScreenCaptureAccess():
            self.skipTest("Live capture requires Screen Recording permission for this process")
        screens = list_displays()
        if not screens:
            self.skipTest("Live capture requires an active graphical display")
        selected = screens[-1]
        got_keyframe = threading.Event()

        def on_frame(frame):
            if frame.is_keyframe and frame.codec == "h264":
                got_keyframe.set()

        engine = VideoCaptureEngine(on_frame=on_frame, on_status=lambda *_: None, ffmpeg_exe=self.ffmpeg)
        try:
            started = engine.start_stream(display_id=selected["id"], preset_id="smooth")
            self.assertEqual(started["source"], "avfoundation")
            self.assertEqual(started["displayId"], selected["id"])
            self.assertEqual(started["encoderMode"], "videotoolbox")
            self.assertTrue(got_keyframe.wait(2), "No H.264 keyframe reached the frame callback")
        finally:
            engine.stop_stream()
