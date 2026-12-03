"""Win32 Multi-Monitor & Super Screen (R5) Topology Provider (F3.1).

Provides safe, non-invasive Win32 display enumeration, active stream display
selection, SetDisplayConfig/ChangeDisplaySettingsExW topology switching, and
objective Go/Defer gating for virtual display attachment.

STRICT INVARIANTS:
- NEVER modifies, attaches, detaches, or uninstalls third-party virtual display
  drivers such as oem165.inf (GameViewer Virtual Display Adapter) or orayidddriver.inf.
- NEVER installs kernel/UMDF drivers.
- NEVER passes SDC_ALLOW_CHANGES alongside SDC_TOPOLOGY_* presets.
- Guards SetDisplayConfig / ChangeDisplaySettingsExW against non-input sandbox
  desktops (e.g. exebox-*) so non-interactive sessions return structured diagnostics.
"""

from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import json
import math
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
from typing import Any, Callable
import winreg

import psutil

REPO_ROOT = Path(__file__).resolve().parent.parent
HOST_AGENT_DIR = REPO_ROOT / "host-agent"
if str(HOST_AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(HOST_AGENT_DIR))

from display_win32 import (  # noqa: E402
    DEVMODEW,
    DISPLAY_DEVICEW,
    DISPLAYCONFIG_MODE_INFO,
    DISPLAYCONFIG_PATH_INFO,
    DISPLAYCONFIG_SOURCE_DEVICE_NAME,
    DISPLAYCONFIG_TARGET_DEVICE_NAME,
    DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,
    DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME,
    DISPLAYCONFIG_DEVICE_INFO_HEADER,
    ERROR_INSUFFICIENT_BUFFER,
    ensure_per_monitor_dpi_aware,
    list_displays as _host_list_displays,
)
from input_win32 import get_input_desktop_name, is_pid_elevated  # noqa: E402

_user32 = ctypes.WinDLL("user32", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
_version = ctypes.WinDLL("version", use_last_error=True)

# Win32 Display Config constants (verified against mingw64 wingdi.h / winuser.h)
QDC_ALL_PATHS = 0x00000001
QDC_ONLY_ACTIVE_PATHS = 0x00000002
DISPLAYCONFIG_PATH_ACTIVE = 0x00000001

SDC_TOPOLOGY_INTERNAL = 0x00000001
SDC_TOPOLOGY_CLONE = 0x00000002
SDC_TOPOLOGY_EXTEND = 0x00000004
SDC_TOPOLOGY_EXTERNAL = 0x00000008
SDC_USE_SUPPLIED_DISPLAY_CONFIG = 0x00000020
SDC_VALIDATE = 0x00000040
SDC_APPLY = 0x00000080
SDC_ALLOW_CHANGES = 0x00000400  # NEVER combine with SDC_TOPOLOGY_*

CDS_UPDATEREGISTRY = 0x00000001
CDS_TEST = 0x00000002
DISP_CHANGE_SUCCESSFUL = 0
DISP_CHANGE_RESTART = 1
DISP_CHANGE_FAILED = -1
DISP_CHANGE_BADMODE = -2

ENUM_REGISTRY_SETTINGS = -2
UOI_NAME = 2
ERROR_ACCESS_DENIED = 5
ERROR_INVALID_PARAMETER = 87

# DISPLAYCONFIG_OUTPUT_TECHNOLOGY indirect/virtual constants
INDIRECT_OUTPUT_TECHS = frozenset({15, 16, 17})

VIRTUAL_DISPLAY_RE = re.compile(
    r"(virtual|indirect|gameviewer|sudovda|iddcx|oray|sunlogin|parsec|usbmmidd|spacedesk)",
    re.IGNORECASE,
)
THIRD_PARTY_PROTECTED_RE = re.compile(
    r"(gameviewer|oray|sunlogin|parsec)",
    re.IGNORECASE,
)
CAMPUS_VDD_RE = re.compile(
    r"(campusstream.*vdd|virtual-display-driver|mttvdd|sudovda)",
    re.IGNORECASE,
)

TOPOLOGY_MODE_FLAGS = {
    "internal": SDC_TOPOLOGY_INTERNAL,
    "clone": SDC_TOPOLOGY_CLONE,
    "extend": SDC_TOPOLOGY_EXTEND,
    "external": SDC_TOPOLOGY_EXTERNAL,
}

# Win32 API signatures
_user32.GetDisplayConfigBufferSizes.argtypes = [
    wintypes.UINT,
    ctypes.POINTER(wintypes.UINT),
    ctypes.POINTER(wintypes.UINT),
]
_user32.GetDisplayConfigBufferSizes.restype = wintypes.LONG

_user32.QueryDisplayConfig.argtypes = [
    wintypes.UINT,
    ctypes.POINTER(wintypes.UINT),
    ctypes.POINTER(DISPLAYCONFIG_PATH_INFO),
    ctypes.POINTER(wintypes.UINT),
    ctypes.POINTER(DISPLAYCONFIG_MODE_INFO),
    ctypes.c_void_p,
]
_user32.QueryDisplayConfig.restype = wintypes.LONG

_user32.DisplayConfigGetDeviceInfo.argtypes = [
    ctypes.POINTER(DISPLAYCONFIG_DEVICE_INFO_HEADER)
]
_user32.DisplayConfigGetDeviceInfo.restype = wintypes.LONG

_user32.SetDisplayConfig.argtypes = [
    wintypes.UINT,
    ctypes.POINTER(DISPLAYCONFIG_PATH_INFO),
    wintypes.UINT,
    ctypes.POINTER(DISPLAYCONFIG_MODE_INFO),
    wintypes.UINT,
]
_user32.SetDisplayConfig.restype = wintypes.LONG

_user32.ChangeDisplaySettingsExW.argtypes = [
    wintypes.LPCWSTR,
    ctypes.POINTER(DEVMODEW),
    wintypes.HWND,
    wintypes.DWORD,
    wintypes.LPVOID,
]
_user32.ChangeDisplaySettingsExW.restype = wintypes.LONG

_user32.EnumDisplaySettingsW.argtypes = [
    wintypes.LPCWSTR,
    wintypes.DWORD,
    ctypes.POINTER(DEVMODEW),
]
_user32.EnumDisplaySettingsW.restype = wintypes.BOOL

_user32.GetThreadDesktop.argtypes = [wintypes.DWORD]
_user32.GetThreadDesktop.restype = wintypes.HANDLE

_user32.GetProcessWindowStation.argtypes = []
_user32.GetProcessWindowStation.restype = wintypes.HANDLE

_user32.GetUserObjectInformationW.argtypes = [
    wintypes.HANDLE,
    ctypes.c_int,
    wintypes.LPVOID,
    wintypes.DWORD,
    ctypes.POINTER(wintypes.DWORD),
]
_user32.GetUserObjectInformationW.restype = wintypes.BOOL

_kernel32.GetCurrentThreadId.argtypes = []
_kernel32.GetCurrentThreadId.restype = wintypes.DWORD

_kernel32.ProcessIdToSessionId.argtypes = [wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
_kernel32.ProcessIdToSessionId.restype = wintypes.BOOL

_version.GetFileVersionInfoSizeW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(wintypes.DWORD)]
_version.GetFileVersionInfoSizeW.restype = wintypes.DWORD

_version.GetFileVersionInfoW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID]
_version.GetFileVersionInfoW.restype = wintypes.BOOL

_version.VerQueryValueW.argtypes = [
    wintypes.LPCVOID,
    wintypes.LPCWSTR,
    ctypes.POINTER(ctypes.c_void_p),
    ctypes.POINTER(wintypes.UINT),
]
_version.VerQueryValueW.restype = wintypes.BOOL


class VS_FIXEDFILEINFO(ctypes.Structure):
    _fields_ = [
        ("dwSignature", wintypes.DWORD),
        ("dwStrucVersion", wintypes.DWORD),
        ("dwFileVersionMS", wintypes.DWORD),
        ("dwFileVersionLS", wintypes.DWORD),
        ("dwProductVersionMS", wintypes.DWORD),
        ("dwProductVersionLS", wintypes.DWORD),
        ("dwFileFlagsMask", wintypes.DWORD),
        ("dwFileFlags", wintypes.DWORD),
        ("dwFileOS", wintypes.DWORD),
        ("dwFileType", wintypes.DWORD),
        ("dwFileSubtype", wintypes.DWORD),
        ("dwFileDateMS", wintypes.DWORD),
        ("dwFileDateLS", wintypes.DWORD),
    ]


def _get_user_object_name(handle: int | None) -> str | None:
    if not handle:
        return None
    buf = ctypes.create_unicode_buffer(256)
    needed = wintypes.DWORD(0)
    ok = _user32.GetUserObjectInformationW(
        handle,
        UOI_NAME,
        buf,
        ctypes.sizeof(buf),
        ctypes.byref(needed),
    )
    if not ok:
        return None
    return buf.value.strip() or None


def get_desktop_context() -> dict[str, Any]:
    session_id = wintypes.DWORD(0)
    _kernel32.ProcessIdToSessionId(os.getpid(), ctypes.byref(session_id))
    winsta = _get_user_object_name(_user32.GetProcessWindowStation())
    thread_desktop = _get_user_object_name(_user32.GetThreadDesktop(_kernel32.GetCurrentThreadId()))
    input_desktop, input_err = get_input_desktop_name()
    is_input = (
        input_err == 0
        and thread_desktop is not None
        and input_desktop is not None
        and thread_desktop.lower() == input_desktop.lower()
    )
    return {
        "sessionId": int(session_id.value),
        "winSta": winsta or "unknown",
        "threadDesktop": thread_desktop or "unknown",
        "inputDesktop": input_desktop,
        "inputDesktopWinErr": int(input_err),
        "isInputDesktop": bool(is_input),
    }


def _get_file_version_string(file_path: Path) -> str | None:
    if not file_path.is_file():
        return None
    dummy = wintypes.DWORD(0)
    size = _version.GetFileVersionInfoSizeW(str(file_path), ctypes.byref(dummy))
    if not size:
        return None
    buf = ctypes.create_string_buffer(size)
    if not _version.GetFileVersionInfoW(str(file_path), 0, size, buf):
        return None
    val_ptr = ctypes.c_void_p()
    val_len = wintypes.UINT(0)
    if not _version.VerQueryValueW(buf, "\\", ctypes.byref(val_ptr), ctypes.byref(val_len)):
        return None
    if not val_ptr.value or val_len.value < ctypes.sizeof(VS_FIXEDFILEINFO):
        return None
    ffi = ctypes.cast(val_ptr.value, ctypes.POINTER(VS_FIXEDFILEINFO)).contents
    ms = ffi.dwFileVersionMS
    ls = ffi.dwFileVersionLS
    return f"{(ms >> 16) & 0xffff}.{ms & 0xffff}.{(ls >> 16) & 0xffff}.{ls & 0xffff}"


def _format_luid(luid: Any) -> str:
    return f"0x{int(luid.HighPart) & 0xffffffff:08x}:0x{int(luid.LowPart) & 0xffffffff:08x}"


def _query_all_display_paths() -> dict[str, dict[str, Any]]:
    """Query QDC_ALL_PATHS to enrich active and detached displays with adapter/source/target IDs."""
    result: dict[str, dict[str, Any]] = {}
    for _ in range(3):
        num_paths = wintypes.UINT(0)
        num_modes = wintypes.UINT(0)
        rc1 = _user32.GetDisplayConfigBufferSizes(
            QDC_ALL_PATHS, ctypes.byref(num_paths), ctypes.byref(num_modes)
        )
        if rc1 != 0 or num_paths.value == 0:
            return result

        paths = (DISPLAYCONFIG_PATH_INFO * num_paths.value)()
        modes = (DISPLAYCONFIG_MODE_INFO * max(1, num_modes.value))()
        rc2 = _user32.QueryDisplayConfig(
            QDC_ALL_PATHS,
            ctypes.byref(num_paths),
            paths,
            ctypes.byref(num_modes),
            modes,
            None,
        )
        if rc2 == ERROR_INSUFFICIENT_BUFFER:
            continue
        if rc2 != 0:
            return result

        for idx in range(num_paths.value):
            p = paths[idx]
            src_name = DISPLAYCONFIG_SOURCE_DEVICE_NAME()
            src_name.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME
            src_name.header.size = ctypes.sizeof(DISPLAYCONFIG_SOURCE_DEVICE_NAME)
            src_name.header.adapterId = p.sourceInfo.adapterId
            src_name.header.id = p.sourceInfo.id
            if (
                _user32.DisplayConfigGetDeviceInfo(
                    ctypes.cast(
                        ctypes.byref(src_name),
                        ctypes.POINTER(DISPLAYCONFIG_DEVICE_INFO_HEADER),
                    )
                )
                != 0
            ):
                continue

            gdi_name = src_name.viewGdiDeviceName.strip()
            if not gdi_name:
                continue

            is_active = bool(p.flags & DISPLAYCONFIG_PATH_ACTIVE)
            target_avail = bool(p.targetInfo.targetAvailable)
            existing = result.get(gdi_name)
            # Prefer active path over inactive candidates for the same GDI source name
            if existing is not None and existing["active"] and not is_active:
                continue

            tgt_name = DISPLAYCONFIG_TARGET_DEVICE_NAME()
            tgt_name.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME
            tgt_name.header.size = ctypes.sizeof(DISPLAYCONFIG_TARGET_DEVICE_NAME)
            tgt_name.header.adapterId = p.targetInfo.adapterId
            tgt_name.header.id = p.targetInfo.id
            friendly = ""
            if (
                _user32.DisplayConfigGetDeviceInfo(
                    ctypes.cast(
                        ctypes.byref(tgt_name),
                        ctypes.POINTER(DISPLAYCONFIG_DEVICE_INFO_HEADER),
                    )
                )
                == 0
            ):
                friendly = tgt_name.monitorFriendlyDeviceName.strip()

            num = p.targetInfo.refreshRate.Numerator
            den = p.targetInfo.refreshRate.Denominator
            hz_exact = round(num / den, 3) if den > 0 else 0.0

            entry = {
                "adapterId": _format_luid(p.sourceInfo.adapterId),
                "sourceId": int(p.sourceInfo.id),
                "targetId": int(p.targetInfo.id),
                "outputTechnology": int(p.targetInfo.outputTechnology),
                "friendlyName": friendly,
                "hzExact": hz_exact,
                "active": is_active,
                "targetAvailable": target_avail,
            }
            if existing is None or is_active or (target_avail and not existing["targetAvailable"]):
                result[gdi_name] = entry
        return result
    return result


def get_supported_refresh_rates(device_name: str, width: int, height: int) -> list[int]:
    rates: set[int] = set()
    i = 0
    while True:
        dm = DEVMODEW()
        dm.dmSize = ctypes.sizeof(DEVMODEW)
        if not _user32.EnumDisplaySettingsW(device_name, i, ctypes.byref(dm)):
            break
        i += 1
        if int(dm.dmPelsWidth) == int(width) and int(dm.dmPelsHeight) == int(height):
            hz = int(dm.dmDisplayFrequency)
            if hz > 0:
                rates.add(hz)
    return sorted(rates)


def _probe_nvidia_gpu() -> dict[str, Any]:
    cmd = [
        "nvidia-smi",
        "--query-gpu=name,driver_version,memory.total,memory.used,memory.free,encoder.stats.sessionCount",
        "--format=csv,noheader,nounits",
    ]
    try:
        res = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=5.0,
            check=False,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if res.returncode != 0 or not res.stdout.strip():
            return {"present": False, "error": res.stderr.strip() or f"rc={res.returncode}"}
        line = res.stdout.strip().splitlines()[0]
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 6:
            return {"present": False, "error": f"Unexpected nvidia-smi output: {line}"}
        return {
            "present": True,
            "name": parts[0],
            "driverVersion": parts[1],
            "memoryTotalMiB": int(float(parts[2])),
            "memoryUsedMiB": int(float(parts[3])),
            "memoryFreeMiB": int(float(parts[4])),
            "nvencActiveSessions": int(float(parts[5])),
        }
    except Exception as exc:
        return {"present": False, "error": str(exc)}


def _parse_inf_metadata(inf_path: Path) -> dict[str, str]:
    meta: dict[str, str] = {}
    if not inf_path.is_file():
        return meta
    raw = inf_path.read_bytes()
    text = ""
    if raw.startswith(b"\xff\xfe") or raw.startswith(b"\xfe\xff"):
        text = raw.decode("utf-16", errors="ignore")
    else:
        text = raw.decode("utf-8", errors="ignore")
    for line in text.splitlines():
        s = line.strip()
        if not s or s.startswith(";"):
            continue
        if s.lower().startswith("provider") and "=" in s:
            meta["provider"] = s.split("=", 1)[1].strip().strip('"')
        elif s.lower().startswith("driverver") and "=" in s:
            val = s.split("=", 1)[1].strip()
            if "," in val:
                date_part, ver_part = [x.strip() for x in val.split(",", 1)]
                meta["driverDate"] = date_part
                meta["version"] = ver_part
            else:
                meta["version"] = val
        elif "umdfextensions" in s.lower() and "=" in s:
            meta["umdfExtensions"] = s.split("=", 1)[1].strip()
        elif "originalinf" in s.lower() and "=" in s:
            meta["originalName"] = s.split("=", 1)[1].strip().strip('"')
    return meta


def _scan_root_display_registry() -> list[dict[str, Any]]:
    """Fast read-only scan of HKLM\\SYSTEM\\CurrentControlSet\\Enum\\ROOT\\DISPLAY."""
    items: list[dict[str, Any]] = []
    key_path = r"SYSTEM\CurrentControlSet\Enum\ROOT\DISPLAY"
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, key_path, 0, winreg.KEY_READ) as root_key:
            idx = 0
            while True:
                try:
                    sub_name = winreg.EnumKey(root_key, idx)
                    idx += 1
                except OSError:
                    break
                try:
                    with winreg.OpenKey(root_key, sub_name, 0, winreg.KEY_READ) as dev_key:
                        entry: dict[str, Any] = {"instanceId": f"ROOT\\DISPLAY\\{sub_name}"}
                        for reg_name, out_name in (
                            ("DeviceDesc", "deviceDesc"),
                            ("Mfg", "mfg"),
                            ("Driver", "driverKey"),
                            ("Service", "service"),
                        ):
                            try:
                                val, _ = winreg.QueryValueEx(dev_key, reg_name)
                                if isinstance(val, str):
                                    entry[out_name] = val.split(";")[-1].strip()
                            except OSError:
                                pass
                        # Try class driver key for InfPath / DriverVersion / ProviderName
                        drv_rel = entry.get("driverKey")
                        if drv_rel:
                            cls_path = rf"SYSTEM\CurrentControlSet\Control\Class\{drv_rel}"
                            try:
                                with winreg.OpenKey(
                                    winreg.HKEY_LOCAL_MACHINE, cls_path, 0, winreg.KEY_READ
                                ) as cls_key:
                                    for r_name, o_name in (
                                        ("InfPath", "inf"),
                                        ("ProviderName", "provider"),
                                        ("DriverVersion", "version"),
                                        ("DriverDate", "driverDate"),
                                        ("DriverDesc", "driverDesc"),
                                    ):
                                        try:
                                            v, _ = winreg.QueryValueEx(cls_key, r_name)
                                            entry[o_name] = str(v).strip()
                                        except OSError:
                                            pass
                            except OSError:
                                pass
                        items.append(entry)
                except OSError:
                    continue
    except OSError:
        pass
    return items


def _inspect_virtual_drivers(displays: list[dict[str, Any]]) -> dict[str, Any]:
    idd_path = Path(r"C:\Windows\System32\drivers\UMDF\IddCx.dll")
    idd_exists = idd_path.is_file()
    idd_size = idd_path.stat().st_size if idd_exists else 0
    idd_ver = _get_file_version_string(idd_path) if idd_exists else None

    reg_devices = _scan_root_display_registry()
    third_party: list[dict[str, Any]] = []
    campus_vdd_installed = False
    campus_vdd_name: str | None = None

    for dev in reg_devices:
        desc = " ".join(
            str(dev.get(k, ""))
            for k in ("driverDesc", "deviceDesc", "provider", "inf", "mfg")
        )
        inf_name = str(dev.get("inf") or "")
        if CAMPUS_VDD_RE.search(desc) and not THIRD_PARTY_PROTECTED_RE.search(desc):
            campus_vdd_installed = True
            campus_vdd_name = dev.get("driverDesc") or dev.get("deviceDesc") or inf_name
        elif THIRD_PARTY_PROTECTED_RE.search(desc) or inf_name.lower() == "oem165.inf":
            inf_meta = _parse_inf_metadata(Path(r"C:\Windows\INF") / inf_name) if inf_name else {}
            attached_cnt = sum(
                1
                for d in displays
                if d.get("isAttached") and d.get("isThirdPartyProtected")
            )
            detached_cnt = sum(
                1
                for d in displays
                if (not d.get("isAttached")) and d.get("isThirdPartyProtected")
            )
            third_party.append(
                {
                    "inf": inf_name or "oem165.inf",
                    "originalName": inf_meta.get("originalName")
                    or ("gamevieweridddriver.inf" if inf_name.lower() == "oem165.inf" else ""),
                    "instanceId": dev.get("instanceId"),
                    "driverDesc": dev.get("driverDesc") or dev.get("deviceDesc") or "",
                    "provider": dev.get("provider") or inf_meta.get("provider") or "GameViewer",
                    "version": dev.get("version") or inf_meta.get("version") or "",
                    "driverDate": dev.get("driverDate") or inf_meta.get("driverDate") or "",
                    "umdfExtensions": inf_meta.get("umdfExtensions") or "",
                    "status": "OK",
                    "attachedDisplays": attached_cnt,
                    "detachedDisplays": detached_cnt,
                    "protectedReadOnly": True,
                }
            )

    # Read-only fallback check on C:\Windows\INF\oem165.inf if ROOT\DISPLAY was empty
    oem165_path = Path(r"C:\Windows\INF\oem165.inf")
    if not third_party and oem165_path.is_file():
        inf_meta = _parse_inf_metadata(oem165_path)
        third_party.append(
            {
                "inf": "oem165.inf",
                "originalName": "gamevieweridddriver.inf",
                "driverDesc": "GameViewer Virtual Display Adapter",
                "provider": inf_meta.get("provider") or "GameViewer",
                "version": inf_meta.get("version") or "",
                "driverDate": inf_meta.get("driverDate") or "",
                "umdfExtensions": inf_meta.get("umdfExtensions") or "",
                "status": "PRESENT_INF",
                "attachedDisplays": sum(
                    1 for d in displays if d.get("isAttached") and d.get("isThirdPartyProtected")
                ),
                "detachedDisplays": sum(
                    1 for d in displays if (not d.get("isAttached")) and d.get("isThirdPartyProtected")
                ),
                "protectedReadOnly": True,
            }
        )

    return {
        "iddCx": {
            "exists": idd_exists,
            "path": str(idd_path),
            "sizeBytes": int(idd_size),
            "fileVersion": idd_ver,
        },
        "campusVddDriver": {
            "installed": campus_vdd_installed,
            "driverName": campus_vdd_name,
        },
        "thirdPartyVirtualDrivers": third_party,
    }


def _require_strict_int(value: Any, name: str) -> int:
    if isinstance(value, bool):
        raise ValueError(f"Invalid {name}: boolean {value!r} is not allowed")
    if isinstance(value, int):
        return int(value)
    if isinstance(value, float):
        if not math.isfinite(value) or not value.is_integer():
            raise ValueError(f"Invalid {name}: non-integer float {value!r} is not allowed")
        return int(value)
    if isinstance(value, str):
        s = value.strip()
        if not s or not re.fullmatch(r"[+-]?\d+", s):
            raise ValueError(f"Invalid {name}: {value!r} must be an integer")
        return int(s)
    raise ValueError(f"Invalid {name}: {value!r} must be an integer")


def _coerce_finite_float(value: Any) -> float:
    if isinstance(value, bool) or value is None:
        return float("nan")
    try:
        num = float(value)
    except (TypeError, ValueError):
        return float("nan")
    return num if math.isfinite(num) else float("nan")


class Win32DisplayTopologyProvider:
    """Implementation of IDisplayTopologyProvider using pure-ctypes Win32 APIs."""

    def __init__(
        self,
        *,
        displays_override: list[dict[str, Any]] | None = None,
        metrics_override: dict[str, Any] | None = None,
    ) -> None:
        self._displays_override = displays_override
        self._metrics_override = metrics_override

    def list_displays(self, include_detached: bool = False) -> list[dict[str, Any]]:
        if self._displays_override is not None:
            items = [dict(d) for d in self._displays_override]
            if include_detached:
                return items
            return [d for d in items if d.get("isAttached", d.get("attached", True))]

        ensure_per_monitor_dpi_aware()
        base_list = _host_list_displays(include_detached=include_detached)
        qdc_all = _query_all_display_paths()

        normalized: list[dict[str, Any]] = []
        for entry in base_list:
            dev_name = str(entry.get("id") or "")
            adapter_name = str(entry.get("adapterName") or "")
            name = str(entry.get("name") or dev_name)
            rect = dict(entry.get("rect") or {"x": 0, "y": 0, "width": 0, "height": 0})
            work_rect = dict(entry.get("workRect") or rect)
            qdc_info = qdc_all.get(dev_name, {})
            out_tech = int(qdc_info.get("outputTechnology", 0))
            attached = bool(entry.get("attached", False))
            hz = int(entry.get("hz", 0))
            hz_exact = float(entry.get("hzExact") or qdc_info.get("hzExact") or hz)

            combined_text = f"{adapter_name} {name}"
            is_virtual = bool(
                out_tech in INDIRECT_OUTPUT_TECHS or VIRTUAL_DISPLAY_RE.search(combined_text)
            )
            is_third_party_protected = bool(THIRD_PARTY_PROTECTED_RE.search(combined_text))

            normalized.append(
                {
                    "id": dev_name,
                    "deviceName": dev_name,
                    "name": name,
                    "deviceString": adapter_name,
                    "adapterName": adapter_name,
                    "adapterId": qdc_info.get("adapterId", "0x00000000:0x00000000"),
                    "sourceId": qdc_info.get("sourceId"),
                    "targetId": qdc_info.get("targetId"),
                    "outputTechnology": out_tech,
                    "width": int(rect.get("width", 0)),
                    "height": int(rect.get("height", 0)),
                    "refreshHz": hz,
                    "hz": hz,
                    "hzExact": hz_exact,
                    "dpi": int(entry.get("dpi", 96)),
                    "scale": float(entry.get("scale", 1.0)),
                    "isPrimary": bool(entry.get("isPrimary", False)),
                    "isVirtual": is_virtual,
                    "isThirdPartyProtected": is_third_party_protected,
                    "isAttached": attached,
                    "attached": attached,
                    "bounds": dict(rect),
                    "rect": dict(rect),
                    "workRect": work_rect,
                    "dxgiAdapterIdx": entry.get("dxgiAdapterIdx"),
                    "ddagrabOutputIdx": entry.get("ddagrabOutputIdx"),
                }
            )
        return normalized

    def get_host_metrics(self) -> dict[str, Any]:
        if self._metrics_override is not None:
            return dict(self._metrics_override)

        elevated, integrity_rid, elev_err = is_pid_elevated(os.getpid())
        vm = psutil.virtual_memory()
        total_gib = round(vm.total / (1024**3), 3)
        avail_gib = round(vm.available / (1024**3), 3)
        used_pct = round(float(vm.percent), 1)

        gpu = _probe_nvidia_gpu()
        all_displays = self.list_displays(include_detached=True)
        driver_info = _inspect_virtual_drivers(all_displays)
        desktop_ctx = get_desktop_context()

        active_displays = [d for d in all_displays if d.get("isAttached")]
        primary = next((d for d in active_displays if d.get("isPrimary")), active_displays[0] if active_displays else None)
        primary_summary: dict[str, Any] = {}
        if primary is not None:
            supported_hz = get_supported_refresh_rates(
                primary["deviceName"], primary["width"], primary["height"]
            )
            hz_exact = float(primary.get("hzExact") or primary.get("hz") or 0.0)
            primary_summary = {
                "id": primary["id"],
                "name": primary["name"],
                "width": primary["width"],
                "height": primary["height"],
                "hz": primary["hz"],
                "hzExact": hz_exact,
                "supportedHzAtCurrentRes": supported_hz,
                "dwmMismatchWarning": bool(hz_exact > 0 and hz_exact < 90.0 and any(r >= 120 for r in supported_hz)),
            }

        return {
            "isAdminElevated": bool(elevated),
            "integrityRid": int(integrity_rid),
            "elevationCheckErr": int(elev_err),
            "ram": {
                "totalGiB": total_gib,
                "availableGiB": avail_gib,
                "usedPct": used_pct,
            },
            "gpu": gpu,
            "iddCx": driver_info["iddCx"],
            "campusVddDriver": driver_info["campusVddDriver"],
            "thirdPartyVirtualDrivers": driver_info["thirdPartyVirtualDrivers"],
            "desktopContext": desktop_ctx,
            "primaryDisplay": primary_summary,
        }

    def attach_virtual_display(
        self,
        width: int,
        height: int,
        hz: int,
        *,
        dry_run: bool = False,
        min_free_ram_gib: float = 2.5,
        min_free_vram_mib: int = 1536,
    ) -> dict[str, Any]:
        w = _require_strict_int(width, "width")
        h = _require_strict_int(height, "height")
        r = _require_strict_int(hz, "hz")
        if w < 640 or h < 480 or (w % 2 != 0) or (h % 2 != 0):
            raise ValueError(f"Invalid virtual display resolution {w}x{h}: must be even ints >= 640x480")
        if r < 30 or r > 240:
            raise ValueError(f"Invalid virtual display refresh rate {r} Hz: must be 30..240")

        min_ram = _coerce_finite_float(min_free_ram_gib)
        if not math.isfinite(min_ram) or min_ram < 0:
            raise ValueError(f"Invalid min_free_ram_gib: {min_free_ram_gib!r}")
        min_vram = _require_strict_int(min_free_vram_mib, "min_free_vram_mib")
        if min_vram < 0:
            raise ValueError(f"Invalid min_free_vram_mib: {min_vram}")

        metrics = self.get_host_metrics()
        failed_gates: list[str] = []
        reasons: list[str] = []

        is_admin = bool(metrics.get("isAdminElevated", False))
        if not is_admin:
            failed_gates.append("ADMIN_ELEVATION")
            reasons.append("ADMIN_ELEVATION (IsAdminElevated=false)")

        avail_ram = _coerce_finite_float(metrics.get("ram", {}).get("availableGiB"))
        if (not math.isfinite(avail_ram)) or avail_ram < min_ram:
            failed_gates.append("FREE_RAM")
            avail_label = f"{avail_ram:.3f}" if math.isfinite(avail_ram) else str(metrics.get("ram", {}).get("availableGiB"))
            reasons.append(f"FREE_RAM ({avail_label} GiB < {min_ram:.2f} GiB)")

        gpu = metrics.get("gpu", {})
        free_vram = _coerce_finite_float(gpu.get("memoryFreeMiB")) if gpu.get("present") else 0.0
        if (not gpu.get("present")) or (not math.isfinite(free_vram)) or free_vram < float(min_vram):
            failed_gates.append("FREE_VRAM")
            vram_label = str(int(free_vram)) if math.isfinite(free_vram) else str(gpu.get("memoryFreeMiB"))
            reasons.append(f"FREE_VRAM ({vram_label} MiB < {min_vram} MiB)")

        vdd_installed = bool(metrics.get("campusVddDriver", {}).get("installed", False))
        if not vdd_installed:
            failed_gates.append("DRIVER_AVAILABILITY")
            reasons.append(
                "DRIVER_AVAILABILITY (no CampusStream MIT IddCx driver installed; third-party oem165.inf untouched)"
            )

        if failed_gates:
            return {
                "supported": False,
                "decision": "DEFER",
                "action": "attachVirtualDisplay",
                "dryRun": bool(dry_run),
                "requested": {"width": w, "height": h, "hz": r},
                "reason": "Go-gates failed: " + ", ".join(reasons),
                "failedGates": failed_gates,
                "metrics": metrics,
            }

        # Even if all gates pass, do NOT mutate kernel/UMDF drivers automatically in M5
        return {
            "supported": False,
            "decision": "DEFER",
            "action": "attachVirtualDisplay",
            "dryRun": bool(dry_run),
            "requested": {"width": w, "height": h, "hz": r},
            "reason": (
                "All host resource gates passed, but automated kernel/UMDF driver provisioning "
                "is deferred in M5; use an existing attached display or manually provisioned MIT IddCx display."
            ),
            "failedGates": [],
            "metrics": metrics,
        }

    def detach_virtual_display(
        self,
        display_id: str,
        *,
        dry_run: bool = False,
    ) -> dict[str, Any]:
        target_id = str(display_id or "").strip()
        metrics = self.get_host_metrics()
        all_displays = self.list_displays(include_detached=True)
        matched = next(
            (d for d in all_displays if d["id"].lower() == target_id.lower()),
            None,
        )

        if matched is not None and matched.get("isThirdPartyProtected"):
            return {
                "ok": False,
                "supported": False,
                "decision": "DEFER",
                "action": "detachVirtualDisplay",
                "dryRun": bool(dry_run),
                "id": matched["id"],
                "reason": "THIRD_PARTY_DRIVER_PROTECTED: oem165.inf / third-party virtual display is read-only",
                "failedGates": ["THIRD_PARTY_DRIVER_PROTECTED"],
                "metrics": metrics,
            }

        if matched is None or not matched.get("isVirtual"):
            return {
                "ok": False,
                "supported": False,
                "decision": "DEFER",
                "action": "detachVirtualDisplay",
                "dryRun": bool(dry_run),
                "id": target_id,
                "reason": "NO_CAMPUS_VIRTUAL_DISPLAY_ATTACHED",
                "failedGates": ["DRIVER_AVAILABILITY"],
                "metrics": metrics,
            }

        return {
            "ok": False,
            "supported": False,
            "decision": "DEFER",
            "action": "detachVirtualDisplay",
            "dryRun": bool(dry_run),
            "id": matched["id"],
            "reason": "NO_CAMPUS_VIRTUAL_DISPLAY_ATTACHED",
            "failedGates": ["DRIVER_AVAILABILITY"],
            "metrics": metrics,
        }

    def set_active_stream_display(
        self,
        display_id: str | None = None,
        *,
        stream_selector: Callable[[str], Any] | None = None,
    ) -> dict[str, Any]:
        attached = self.list_displays(include_detached=False)
        if not attached:
            return {
                "ok": False,
                "error": "ERR_NO_ATTACHED_DISPLAYS",
                "displayId": display_id,
                "availableDisplays": [],
            }

        if display_id is None:
            disp = next((d for d in attached if d.get("isPrimary")), attached[0])
        else:
            needle = str(display_id).strip().lower()
            if not needle:
                return {
                    "ok": False,
                    "error": "ERR_INVALID_DISPLAY_ID",
                    "displayId": display_id,
                    "availableDisplays": [d["id"] for d in attached],
                }
            disp = next((d for d in attached if d["id"].lower() == needle), None)
            if disp is None:
                return {
                    "ok": False,
                    "error": "ERR_DISPLAY_NOT_ATTACHED",
                    "displayId": display_id,
                    "availableDisplays": [d["id"] for d in attached],
                }

        selector_result = None
        if stream_selector is not None:
            selector_result = stream_selector(disp["id"])

        return {
            "ok": True,
            "displayId": disp["id"],
            "display": disp,
            "ddagrabOutputIdx": disp.get("ddagrabOutputIdx"),
            "bounds": disp.get("bounds"),
            "selectorResult": selector_result,
        }

    def switch_topology(
        self,
        mode: str,
        *,
        dry_run: bool = False,
    ) -> dict[str, Any]:
        norm_mode = str(mode or "").strip().lower()
        if norm_mode not in TOPOLOGY_MODE_FLAGS:
            raise ValueError(
                f"Unsupported topology mode '{mode}'; expected one of {sorted(TOPOLOGY_MODE_FLAGS.keys())}"
            )

        flag = TOPOLOGY_MODE_FLAGS[norm_mode]
        desktop_ctx = get_desktop_context()
        if not desktop_ctx.get("isInputDesktop"):
            return {
                "ok": False,
                "applied": False,
                "validated": False,
                "mode": norm_mode,
                "dryRun": bool(dry_run),
                "win32Code": ERROR_ACCESS_DENIED,
                "reason": "ERR_NON_INPUT_DESKTOP",
                "desktopContext": desktop_ctx,
            }

        all_displays = self.list_displays(include_detached=True)
        usable_targets = [
            d
            for d in all_displays
            if (not d.get("isThirdPartyProtected")) or d.get("isAttached")
        ]
        if norm_mode in ("clone", "extend", "external") and len(usable_targets) < 2:
            # Also check physical non-virtual attached/disconnected targets; still validate safely
            return {
                "ok": False,
                "applied": False,
                "validated": False,
                "mode": norm_mode,
                "dryRun": bool(dry_run),
                "win32Code": ERROR_INVALID_PARAMETER,
                "reason": "ERR_SINGLE_DISPLAY_TARGET_ONLY",
                "usableTargets": len(usable_targets),
                "desktopContext": desktop_ctx,
            }

        # CRITICAL: NEVER pass SDC_ALLOW_CHANGES alongside SDC_TOPOLOGY_*
        rc_val = int(_user32.SetDisplayConfig(0, None, 0, None, SDC_VALIDATE | flag))
        if dry_run or rc_val != 0:
            return {
                "ok": rc_val == 0,
                "validated": rc_val == 0,
                "applied": False,
                "mode": norm_mode,
                "dryRun": bool(dry_run),
                "win32Code": rc_val,
                "reason": "VALIDATED" if rc_val == 0 else f"SDC_VALIDATE_FAILED_{rc_val}",
                "desktopContext": desktop_ctx,
            }

        rc_apply = int(_user32.SetDisplayConfig(0, None, 0, None, SDC_APPLY | flag))
        return {
            "ok": rc_apply == 0,
            "validated": True,
            "applied": rc_apply == 0,
            "mode": norm_mode,
            "dryRun": False,
            "win32Code": rc_apply,
            "reason": "APPLIED" if rc_apply == 0 else f"SDC_APPLY_FAILED_{rc_apply}",
            "desktopContext": desktop_ctx,
        }

    def test_display_mode(self, device_name: str, width: int, height: int, hz: int) -> dict[str, Any]:
        """Dry-run CDS_TEST check via ChangeDisplaySettingsExW without mutating active desktop."""
        desktop_ctx = get_desktop_context()
        if not desktop_ctx.get("isInputDesktop"):
            return {
                "ok": False,
                "win32Code": DISP_CHANGE_FAILED,
                "reason": "ERR_NON_INPUT_DESKTOP",
                "desktopContext": desktop_ctx,
            }
        dm = DEVMODEW()
        dm.dmSize = ctypes.sizeof(DEVMODEW)
        if not _user32.EnumDisplaySettingsW(device_name, -1, ctypes.byref(dm)):
            return {
                "ok": False,
                "win32Code": DISP_CHANGE_FAILED,
                "reason": "ERR_ENUM_DISPLAY_SETTINGS_FAILED",
                "desktopContext": desktop_ctx,
            }
        dm.dmPelsWidth = int(width)
        dm.dmPelsHeight = int(height)
        dm.dmDisplayFrequency = int(hz)
        dm.dmFields = 0x00080000 | 0x00100000 | 0x00400000  # DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY
        rc = int(_user32.ChangeDisplaySettingsExW(device_name, ctypes.byref(dm), None, CDS_TEST, None))
        return {
            "ok": rc == DISP_CHANGE_SUCCESSFUL,
            "win32Code": rc,
            "reason": "CDS_TEST_OK" if rc == DISP_CHANGE_SUCCESSFUL else f"CDS_TEST_RC_{rc}",
            "desktopContext": desktop_ctx,
        }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="CampusStream Win32 Display Topology CLI")
    parser.add_argument(
        "--cmd",
        required=True,
        choices=[
            "list_displays",
            "get_host_metrics",
            "attach_virtual_display",
            "detach_virtual_display",
            "set_active_stream_display",
            "switch_topology",
            "test_display_mode",
        ],
    )
    parser.add_argument("--args", default="{}", help="JSON arguments for command")
    parser.add_argument("--json", action="store_true", help="Output JSON")
    ns = parser.parse_args(argv)

    try:
        args_dict = json.loads(ns.args) if (ns.args is not None and str(ns.args).strip() != "") else {}
    except json.JSONDecodeError as exc:
        parser.error(f"--args must be a valid JSON object: {exc}")
    if not isinstance(args_dict, dict):
        parser.error("--args must be a JSON object")
    provider = Win32DisplayTopologyProvider()

    try:
        if ns.cmd == "list_displays":
            out = provider.list_displays(include_detached=bool(args_dict.get("includeDetached", False)))
        elif ns.cmd == "get_host_metrics":
            out = provider.get_host_metrics()
        elif ns.cmd == "attach_virtual_display":
            out = provider.attach_virtual_display(
                width=args_dict.get("width", 3840),
                height=args_dict.get("height", 2160),
                hz=args_dict.get("hz", 120),
                dry_run=bool(args_dict.get("dryRun", False)),
                min_free_ram_gib=args_dict.get("minFreeRamGiB", 2.5),
                min_free_vram_mib=args_dict.get("minFreeVramMiB", 1536),
            )
        elif ns.cmd == "detach_virtual_display":
            out = provider.detach_virtual_display(
                display_id=str(args_dict.get("id", "")),
                dry_run=bool(args_dict.get("dryRun", False)),
            )
        elif ns.cmd == "set_active_stream_display":
            out = provider.set_active_stream_display(display_id=args_dict.get("id"))
        elif ns.cmd == "switch_topology":
            out = provider.switch_topology(
                mode=str(args_dict.get("mode", "internal")),
                dry_run=bool(args_dict.get("dryRun", True)),
            )
        elif ns.cmd == "test_display_mode":
            out = provider.test_display_mode(
                device_name=str(args_dict.get("deviceName", r"\\.\DISPLAY1")),
                width=_require_strict_int(args_dict.get("width", 2560), "width"),
                height=_require_strict_int(args_dict.get("height", 1440), "height"),
                hz=_require_strict_int(args_dict.get("hz", 60), "hz"),
            )
        else:
            raise ValueError(f"Unknown command: {ns.cmd}")
    except (ValueError, TypeError, RuntimeError, OSError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1

    print(json.dumps(out, ensure_ascii=False, indent=2 if not ns.json else None))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
