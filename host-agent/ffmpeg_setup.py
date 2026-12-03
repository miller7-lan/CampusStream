"""Portable FFmpeg acquisition, SHA-256 verification, and path resolution."""

from __future__ import annotations

import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

DEFAULT_FFMPEG_URL = (
    "https://github.com/GyanD/codexffmpeg/releases/download/9.1/"
    "ffmpeg-9.1-essentials_build.zip"
)
DEFAULT_FFMPEG_SHA256 = (
    "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd"
)
FULL_FFMPEG_URL = (
    "https://github.com/GyanD/codexffmpeg/releases/download/9.1/"
    "ffmpeg-9.1-full_build.zip"
)
FULL_FFMPEG_SHA256 = (
    "f9a83be8f97b8989a223a15e4af234accd0842bacf7c126af5a3aae759785e48"
)


def default_project_root() -> Path:
    return Path(__file__).resolve().parent.parent


def resolve_ffmpeg_paths(project_root: Path | str | None = None) -> dict[str, Path]:
    root = Path(project_root) if project_root is not None else default_project_root()
    vendor_dir = root / "vendor" / "ffmpeg"
    bin_dir = vendor_dir / "bin"
    paths = {
        "project_root": root,
        "vendor_dir": vendor_dir,
        "bin_dir": bin_dir,
        "ffmpeg": bin_dir / "ffmpeg.exe",
        "ffprobe": bin_dir / "ffprobe.exe",
    }
    if sys.platform == "darwin":
        bundled_only = os.environ.get("CAMPUSSTREAM_BUNDLED_RUNTIME") == "1"
        darwin_bin_dir = root / "vendor" / "ffmpeg-darwin" / "bin"
        for name in ("ffmpeg", "ffprobe"):
            bundled = bin_dir / name
            staged = darwin_bin_dir / name
            if bundled.is_file() and os.access(bundled, os.X_OK):
                paths[name] = bundled
            elif staged.is_file() and os.access(staged, os.X_OK):
                paths[name] = staged
            elif not bundled_only:
                installed = shutil.which(name)
                paths[name] = Path(installed) if installed else bundled
            else:
                paths[name] = bundled
    return paths


def require_ffmpeg_paths(project_root: Path | str | None = None) -> dict[str, Path]:
    paths = resolve_ffmpeg_paths(project_root)
    missing = [
        str(paths[k]) for k in ("ffmpeg", "ffprobe")
        if not paths[k].is_file() or (sys.platform == "darwin" and not os.access(paths[k], os.X_OK))
    ]
    if missing:
        if sys.platform == "darwin":
            raise FileNotFoundError(
                f"Missing {missing}. Install a macOS FFmpeg with AVFoundation and VideoToolbox "
                "in vendor/ffmpeg/bin/, vendor/ffmpeg-darwin/bin/, or on PATH."
            )
        raise FileNotFoundError(
            f"Portable FFmpeg binaries missing: {missing}. "
            "Run 'uv run python host-agent/ffmpeg_setup.py' to install into vendor/ffmpeg/."
        )
    return paths


def compute_sha256(file_path: Path | str) -> str:
    h = hashlib.sha256()
    with Path(file_path).open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest().lower()


def verify_sha256(file_path: Path | str, expected_sha256: str) -> str:
    actual = compute_sha256(file_path)
    expected = expected_sha256.strip().lower()
    if actual != expected:
        raise ValueError(
            f"SHA-256 mismatch for {file_path}: expected {expected}, got {actual}"
        )
    return actual


def extract_ffmpeg_archive(
    zip_path: Path | str,
    dest_dir: Path | str,
    expected_sha256: str | None = None,
) -> dict[str, Path]:
    zpath = Path(zip_path)
    target = Path(dest_dir)
    if not zpath.is_file():
        raise FileNotFoundError(f"FFmpeg zip archive not found: {zpath}")
    if expected_sha256:
        verify_sha256(zpath, expected_sha256)

    bin_dir = target / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)

    wanted_bins = {"ffmpeg.exe", "ffprobe.exe"}
    wanted_docs = {"LICENSE", "README.txt"}
    extracted: dict[str, Path] = {}

    with zipfile.ZipFile(zpath, "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            parts = Path(info.filename).parts
            if ".." in parts:
                continue
            name = parts[-1]
            parent = parts[-2].lower() if len(parts) >= 2 else ""
            if parent == "bin" and name.lower() in wanted_bins:
                out_path = bin_dir / name.lower()
                with zf.open(info, "r") as src, out_path.open("wb") as dst:
                    shutil.copyfileobj(src, dst)
                extracted[name.lower()] = out_path
            elif name in wanted_docs and len(parts) <= 2:
                out_path = target / name
                with zf.open(info, "r") as src, out_path.open("wb") as dst:
                    shutil.copyfileobj(src, dst)
                extracted[name] = out_path

    for req in ("ffmpeg.exe", "ffprobe.exe"):
        if not (bin_dir / req).is_file():
            raise RuntimeError(f"Archive {zpath} did not contain bin/{req}")
    return extracted


def _download_file(url: str, dest_path: Path, timeout_s: float = 120.0) -> None:
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "CampusStream-FFmpeg-Setup/1.0"},
    )
    with urllib.request.urlopen(req, timeout=timeout_s) as resp, dest_path.open("wb") as out:
        shutil.copyfileobj(resp, out, length=1024 * 256)


def _winget_download_ffmpeg(tmp_dir: Path) -> Path:
    cmd = [
        "winget",
        "download",
        "--id",
        "Gyan.FFmpeg",
        "--exact",
        "--accept-package-agreements",
        "--accept-source-agreements",
        "-d",
        str(tmp_dir),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"winget download failed ({res.returncode}): {res.stderr or res.stdout}")
    zips = list(tmp_dir.rglob("*.zip"))
    if not zips:
        raise RuntimeError(f"winget download succeeded but no .zip found in {tmp_dir}")
    return zips[0]


def setup_ffmpeg(
    *,
    project_root: Path | str | None = None,
    zip_path: Path | str | None = None,
    url: str = DEFAULT_FFMPEG_URL,
    expected_sha256: str = DEFAULT_FFMPEG_SHA256,
    force: bool = False,
    allow_winget_fallback: bool = True,
) -> dict[str, Path]:
    if sys.platform == "darwin":
        return require_ffmpeg_paths(project_root)
    paths = resolve_ffmpeg_paths(project_root)
    if not force and paths["ffmpeg"].is_file() and paths["ffprobe"].is_file():
        return paths

    if zip_path is not None:
        extract_ffmpeg_archive(zip_path, paths["vendor_dir"], expected_sha256=expected_sha256)
        return require_ffmpeg_paths(paths["project_root"])

    with tempfile.TemporaryDirectory(prefix="campusstream_ffmpeg_") as tmp:
        tmp_dir = Path(tmp)
        archive_path = tmp_dir / "ffmpeg.zip"
        try:
            _download_file(url, archive_path)
            extract_ffmpeg_archive(
                archive_path,
                paths["vendor_dir"],
                expected_sha256=expected_sha256,
            )
        except Exception as download_err:
            if not allow_winget_fallback:
                raise
            wg_zip = _winget_download_ffmpeg(tmp_dir)
            actual_wg_sha = compute_sha256(wg_zip)
            if actual_wg_sha not in {DEFAULT_FFMPEG_SHA256, FULL_FFMPEG_SHA256}:
                raise RuntimeError(
                    f"winget downloaded unexpected FFmpeg archive SHA-256={actual_wg_sha} "
                    f"(primary download error: {download_err})"
                ) from download_err
            extract_ffmpeg_archive(wg_zip, paths["vendor_dir"], expected_sha256=actual_wg_sha)

    return require_ffmpeg_paths(paths["project_root"])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Setup portable Gyan.FFmpeg 9.1 for CampusStream")
    parser.add_argument("--zip-path", type=Path, default=None, help="Local FFmpeg zip archive path")
    parser.add_argument("--project-root", type=Path, default=None, help="Project root directory")
    parser.add_argument("--url", default=DEFAULT_FFMPEG_URL, help="FFmpeg zip download URL")
    parser.add_argument("--sha256", default=DEFAULT_FFMPEG_SHA256, help="Expected SHA-256 hex digest")
    parser.add_argument("--force", action="store_true", help="Re-extract even if binaries exist")
    parser.add_argument("--no-winget-fallback", action="store_true", help="Disable winget fallback")
    parser.add_argument("--check", action="store_true", help="Verify installed FFmpeg binaries only")
    args = parser.parse_args(argv)

    if args.check:
        paths = require_ffmpeg_paths(args.project_root)
        print(f"OK: ffmpeg={paths['ffmpeg']} ffprobe={paths['ffprobe']}")
        return 0

    paths = setup_ffmpeg(
        project_root=args.project_root,
        zip_path=args.zip_path,
        url=args.url,
        expected_sha256=args.sha256,
        force=args.force,
        allow_winget_fallback=not args.no_winget_fallback,
    )
    if sys.platform == "darwin":
        print(f"Using macOS FFmpeg: {paths['ffmpeg']}")
    else:
        print(f"Installed portable FFmpeg: {paths['ffmpeg']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
