#!/usr/bin/env python3
"""Bundle standalone arm64 ffmpeg & ffprobe with all non-system dylibs for macOS."""

from __future__ import annotations

import argparse
from collections import deque
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys


SYSTEM_PREFIXES = ("/System/Library/", "/usr/lib/")


def parse_otool_deps(otool_output: str) -> list[str]:
    """Extract dependent dylib paths from `otool -L` output (excluding self ID line)."""
    deps: list[str] = []
    lines = otool_output.splitlines()
    for line in lines[1:]:
        stripped = line.strip()
        if not stripped:
            continue
        match = re.match(r"^(.+?)\s+\(compatibility version\b", stripped)
        if match:
            deps.append(match.group(1))
    return deps


def parse_otool_rpaths(otool_l_output: str) -> list[str]:
    """Extract LC_RPATH entries from `otool -l` output."""
    rpaths: list[str] = []
    lines = otool_l_output.splitlines()
    in_rpath = False
    for line in lines:
        s = line.strip()
        if s == "cmd LC_RPATH":
            in_rpath = True
            continue
        if in_rpath and s.startswith("cmd "):
            in_rpath = False
        if in_rpath:
            match = re.match(r"^path\s+(.+?)\s+\(offset\b", s)
            if match:
                rpaths.append(match.group(1))
                in_rpath = False
    return rpaths


def is_system_dylib(dep: str) -> bool:
    return dep.startswith(SYSTEM_PREFIXES)


def resolve_dep_path(
    dep: str,
    owner_src_path: Path,
    owner_rpaths: list[str],
    exec_src_dir: Path,
) -> Path | None:
    if is_system_dylib(dep):
        return None
    if dep.startswith("@loader_path/"):
        rel = dep[len("@loader_path/"):]
        cand = (owner_src_path.parent / rel).resolve()
        if cand.exists():
            return cand
    elif dep.startswith("@executable_path/"):
        rel = dep[len("@executable_path/"):]
        cand = (exec_src_dir / rel).resolve()
        if cand.exists():
            return cand
    elif dep.startswith("@rpath/"):
        rel = dep[len("@rpath/"):]
        candidates: list[Path] = []
        for rp in owner_rpaths:
            if rp.startswith("@loader_path/"):
                rp_dir = owner_src_path.parent / rp[len("@loader_path/"):]
            elif rp == "@loader_path":
                rp_dir = owner_src_path.parent
            elif rp.startswith("@executable_path/"):
                rp_dir = exec_src_dir / rp[len("@executable_path/"):]
            elif rp == "@executable_path":
                rp_dir = exec_src_dir
            else:
                rp_dir = Path(rp)
            candidates.append((rp_dir / rel).resolve())
        candidates.extend([
            (owner_src_path.parent / rel).resolve(),
            (owner_src_path.parent.parent / "lib" / rel).resolve(),
            Path("/opt/homebrew/lib") / rel,
            Path("/usr/local/lib") / rel,
        ])
        for cand in candidates:
            if cand.exists():
                return cand
    else:
        cand = Path(dep)
        if cand.exists():
            return cand.resolve()
    raise FileNotFoundError(f"Cannot resolve dylib dependency '{dep}' for {owner_src_path}")


def _run(cmd: list[str]) -> str:
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return res.stdout


def _copy_arm64_macho(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists():
        dst.unlink()
    archs = _run(["lipo", "-archs", str(src)]).split()
    if "arm64" not in archs:
        raise RuntimeError(f"Binary {src} does not contain arm64 slice (archs={archs})")
    if len(archs) > 1:
        subprocess.run(["lipo", "-thin", "arm64", str(src), "-output", str(dst)], check=True)
    else:
        shutil.copy2(src, dst)
    os.chmod(dst, 0o755)


def bundle_ffmpeg(ffmpeg_src: Path, ffprobe_src: Path, dest_dir: Path) -> dict[str, Path]:
    bin_dir = dest_dir / "bin"
    lib_dir = dest_dir / "lib"
    if dest_dir.exists():
        shutil.rmtree(dest_dir)
    bin_dir.mkdir(parents=True, exist_ok=True)
    lib_dir.mkdir(parents=True, exist_ok=True)

    ffmpeg_real = ffmpeg_src.resolve()
    ffprobe_real = ffprobe_src.resolve()
    ffmpeg_dst = bin_dir / "ffmpeg"
    ffprobe_dst = bin_dir / "ffprobe"
    _copy_arm64_macho(ffmpeg_real, ffmpeg_dst)
    _copy_arm64_macho(ffprobe_real, ffprobe_dst)

    # Queue of (src_path, dst_path, is_executable)
    queue: deque[tuple[Path, Path, bool]] = deque([
        (ffmpeg_real, ffmpeg_dst, True),
        (ffprobe_real, ffprobe_dst, True),
    ])
    copied_libs: dict[Path, Path] = {}
    processed: set[Path] = set()

    while queue:
        src_path, dst_path, is_exe = queue.popleft()
        if dst_path in processed:
            continue
        processed.add(dst_path)

        deps = parse_otool_deps(_run(["otool", "-L", str(src_path)]))
        rpaths = parse_otool_rpaths(_run(["otool", "-l", str(src_path)]))
        exec_dir = ffmpeg_real.parent if src_path == ffmpeg_real else ffprobe_real.parent

        changes: list[tuple[str, str]] = []
        for dep in deps:
            if is_system_dylib(dep):
                continue
            resolved_lib = resolve_dep_path(dep, src_path, rpaths, exec_dir)
            if resolved_lib is None:
                continue
            if resolved_lib not in copied_libs:
                lib_name = resolved_lib.name
                lib_dst = lib_dir / lib_name
                if lib_dst.exists():
                    # Disambiguate rare basename collisions
                    lib_name = f"{resolved_lib.parent.name}_{lib_name}"
                    lib_dst = lib_dir / lib_name
                _copy_arm64_macho(resolved_lib, lib_dst)
                copied_libs[resolved_lib] = lib_dst
                queue.append((resolved_lib, lib_dst, False))
            target_lib = copied_libs[resolved_lib]
            new_ref = (
                f"@executable_path/../lib/{target_lib.name}"
                if is_exe
                else f"@loader_path/{target_lib.name}"
            )
            if dep != new_ref:
                changes.append((dep, new_ref))

        if not is_exe:
            subprocess.run(
                ["install_name_tool", "-id", f"@loader_path/{dst_path.name}", str(dst_path)],
                check=True,
            )
        for old_ref, new_ref in changes:
            subprocess.run(
                ["install_name_tool", "-change", old_ref, new_ref, str(dst_path)],
                check=True,
            )
        for rp in rpaths:
            if rp.startswith(("/opt/homebrew", "/usr/local", "/Users")):
                subprocess.run(
                    ["install_name_tool", "-delete_rpath", rp, str(dst_path)],
                    check=False,
                    capture_output=True,
                )

    for lib_dst in copied_libs.values():
        subprocess.run(["codesign", "--force", "--sign", "-", "--timestamp=none", str(lib_dst)], check=True)
    for bin_dst in (ffmpeg_dst, ffprobe_dst):
        subprocess.run(["codesign", "--force", "--sign", "-", "--timestamp=none", str(bin_dst)], check=True)

    # Audit: zero external /opt/homebrew, /usr/local, /Users, or @rpath references
    all_outputs = [ffmpeg_dst, ffprobe_dst, *copied_libs.values()]
    for out_file in all_outputs:
        deps = parse_otool_deps(_run(["otool", "-L", str(out_file)]))
        bad = [
            d for d in deps
            if not is_system_dylib(d)
            and not d.startswith("@executable_path/../lib/")
            and not d.startswith("@loader_path/")
        ]
        if bad:
            raise RuntimeError(f"Non-standalone dependencies remain in {out_file}: {bad}")

    if not any(lib_dir.iterdir()):
        lib_dir.rmdir()

    return {"ffmpeg": ffmpeg_dst, "ffprobe": ffprobe_dst, "lib_count": Path(str(len(copied_libs)))}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Bundle standalone macOS arm64 ffmpeg/ffprobe")
    parser.add_argument("--ffmpeg", type=Path, default=None, help="Source ffmpeg binary")
    parser.add_argument("--ffprobe", type=Path, default=None, help="Source ffprobe binary")
    parser.add_argument(
        "--dest",
        type=Path,
        default=Path(__file__).resolve().parent.parent / "vendor" / "ffmpeg-darwin",
        help="Destination directory (default: vendor/ffmpeg-darwin)",
    )
    args = parser.parse_args(argv)

    ff_path = args.ffmpeg or Path(shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg")
    fp_path = args.ffprobe or Path(shutil.which("ffprobe") or "/opt/homebrew/bin/ffprobe")
    if not ff_path.is_file():
        raise FileNotFoundError(f"ffmpeg not found: {ff_path}")
    if not fp_path.is_file():
        raise FileNotFoundError(f"ffprobe not found: {fp_path}")

    res = bundle_ffmpeg(ff_path, fp_path, args.dest)
    print(f"Bundled standalone arm64 ffmpeg={res['ffmpeg']} ffprobe={res['ffprobe']} dylibs={res['lib_count']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
