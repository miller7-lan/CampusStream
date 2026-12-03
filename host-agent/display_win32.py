"""Pure-ctypes Win32 + DXGI display enumeration for CampusStream (F1.1)."""

from __future__ import annotations

import ctypes
from ctypes import wintypes
from typing import Any

_PTR_SIZE = ctypes.sizeof(ctypes.c_void_p)
_user32 = ctypes.WinDLL("user32", use_last_error=True)
_shcore = ctypes.WinDLL("shcore", use_last_error=True)
_dxgi = ctypes.WinDLL("dxgi", use_last_error=True)

# Constants
ENUM_CURRENT_SETTINGS = -1
DISPLAY_DEVICE_ATTACHED_TO_DESKTOP = 0x00000001
DISPLAY_DEVICE_PRIMARY_DEVICE = 0x00000004
MONITORINFOF_PRIMARY = 0x00000001
MDT_EFFECTIVE_DPI = 0
QDC_ONLY_ACTIVE_PATHS = 0x00000002
DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME = 1
DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME = 2
ERROR_INSUFFICIENT_BUFFER = 122
DXGI_ERROR_NOT_FOUND = -2005270526  # 0x887A0002 signed 32-bit
DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = ctypes.c_void_p(-4)


class LUID(ctypes.Structure):
    _fields_ = [("LowPart", wintypes.DWORD), ("HighPart", wintypes.LONG)]


class POINTL(ctypes.Structure):
    _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]


class DISPLAY_DEVICEW(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("DeviceName", wintypes.WCHAR * 32),
        ("DeviceString", wintypes.WCHAR * 128),
        ("StateFlags", wintypes.DWORD),
        ("DeviceID", wintypes.WCHAR * 128),
        ("DeviceKey", wintypes.WCHAR * 128),
    ]


class _DEVMODEW_DISPLAY(ctypes.Structure):
    _fields_ = [
        ("dmPosition", POINTL),
        ("dmDisplayOrientation", wintypes.DWORD),
        ("dmDisplayFixedOutput", wintypes.DWORD),
    ]


class _DEVMODEW_UNION(ctypes.Union):
    _fields_ = [("_display", _DEVMODEW_DISPLAY), ("_pad", ctypes.c_byte * 16)]


class DEVMODEW(ctypes.Structure):
    _fields_ = [
        ("dmDeviceName", wintypes.WCHAR * 32),
        ("dmSpecVersion", wintypes.WORD),
        ("dmDriverVersion", wintypes.WORD),
        ("dmSize", wintypes.WORD),
        ("dmDriverExtra", wintypes.WORD),
        ("dmFields", wintypes.DWORD),
        ("_u1", _DEVMODEW_UNION),
        ("dmColor", ctypes.c_short),
        ("dmDuplex", ctypes.c_short),
        ("dmYResolution", ctypes.c_short),
        ("dmTTOption", ctypes.c_short),
        ("dmCollate", ctypes.c_short),
        ("dmFormName", wintypes.WCHAR * 32),
        ("dmLogPixels", wintypes.WORD),
        ("dmBitsPerPel", wintypes.DWORD),
        ("dmPelsWidth", wintypes.DWORD),
        ("dmPelsHeight", wintypes.DWORD),
        ("dmDisplayFlags", wintypes.DWORD),
        ("dmDisplayFrequency", wintypes.DWORD),
        ("dmICMMethod", wintypes.DWORD),
        ("dmICMIntent", wintypes.DWORD),
        ("dmMediaType", wintypes.DWORD),
        ("dmDitherType", wintypes.DWORD),
        ("dmReserved1", wintypes.DWORD),
        ("dmReserved2", wintypes.DWORD),
        ("dmPanningWidth", wintypes.DWORD),
        ("dmPanningHeight", wintypes.DWORD),
    ]


class MONITORINFOEXW(ctypes.Structure):
    _fields_ = [
        ("cbSize", wintypes.DWORD),
        ("rcMonitor", wintypes.RECT),
        ("rcWork", wintypes.RECT),
        ("dwFlags", wintypes.DWORD),
        ("szDevice", wintypes.WCHAR * 32),
    ]


class DISPLAYCONFIG_RATIONAL(ctypes.Structure):
    _fields_ = [("Numerator", wintypes.UINT), ("Denominator", wintypes.UINT)]


class DISPLAYCONFIG_PATH_SOURCE_INFO(ctypes.Structure):
    _fields_ = [
        ("adapterId", LUID),
        ("id", wintypes.UINT),
        ("modeInfoIdx", wintypes.UINT),
        ("statusFlags", wintypes.UINT),
    ]


class DISPLAYCONFIG_PATH_TARGET_INFO(ctypes.Structure):
    _fields_ = [
        ("adapterId", LUID),
        ("id", wintypes.UINT),
        ("modeInfoIdx", wintypes.UINT),
        ("outputTechnology", wintypes.UINT),
        ("rotation", wintypes.UINT),
        ("scaling", wintypes.UINT),
        ("refreshRate", DISPLAYCONFIG_RATIONAL),
        ("scanLineOrdering", wintypes.UINT),
        ("targetAvailable", wintypes.BOOL),
        ("statusFlags", wintypes.UINT),
    ]


class DISPLAYCONFIG_PATH_INFO(ctypes.Structure):
    _fields_ = [
        ("sourceInfo", DISPLAYCONFIG_PATH_SOURCE_INFO),
        ("targetInfo", DISPLAYCONFIG_PATH_TARGET_INFO),
        ("flags", wintypes.UINT),
    ]


class DISPLAYCONFIG_MODE_INFO(ctypes.Structure):
    _fields_ = [("_raw", ctypes.c_byte * 64)]


class DISPLAYCONFIG_DEVICE_INFO_HEADER(ctypes.Structure):
    _fields_ = [
        ("type", wintypes.UINT),
        ("size", wintypes.UINT),
        ("adapterId", LUID),
        ("id", wintypes.UINT),
    ]


class DISPLAYCONFIG_SOURCE_DEVICE_NAME(ctypes.Structure):
    _fields_ = [
        ("header", DISPLAYCONFIG_DEVICE_INFO_HEADER),
        ("viewGdiDeviceName", wintypes.WCHAR * 32),
    ]


class DISPLAYCONFIG_TARGET_DEVICE_NAME(ctypes.Structure):
    _fields_ = [
        ("header", DISPLAYCONFIG_DEVICE_INFO_HEADER),
        ("flags", wintypes.UINT),
        ("outputTechnology", wintypes.UINT),
        ("edidManufactureId", wintypes.WORD),
        ("edidProductCodeId", wintypes.WORD),
        ("connectorInstance", wintypes.UINT),
        ("monitorFriendlyDeviceName", wintypes.WCHAR * 64),
        ("monitorDevicePath", wintypes.WCHAR * 128),
    ]


class GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", wintypes.DWORD),
        ("Data2", wintypes.WORD),
        ("Data3", wintypes.WORD),
        ("Data4", ctypes.c_ubyte * 8),
    ]


class DXGI_ADAPTER_DESC1(ctypes.Structure):
    _fields_ = [
        ("Description", wintypes.WCHAR * 128),
        ("VendorId", wintypes.UINT),
        ("DeviceId", wintypes.UINT),
        ("SubSysId", wintypes.UINT),
        ("Revision", wintypes.UINT),
        ("DedicatedVideoMemory", ctypes.c_size_t),
        ("DedicatedSystemMemory", ctypes.c_size_t),
        ("SharedSystemMemory", ctypes.c_size_t),
        ("AdapterLuid", LUID),
        ("Flags", wintypes.UINT),
    ]


class DXGI_OUTPUT_DESC(ctypes.Structure):
    _fields_ = [
        ("DeviceName", wintypes.WCHAR * 32),
        ("DesktopCoordinates", wintypes.RECT),
        ("AttachedToDesktop", wintypes.BOOL),
        ("Rotation", wintypes.UINT),
        ("Monitor", wintypes.HANDLE),
    ]


IID_IDXGIFactory1 = GUID(
    0x770AAE78,
    0xF26F,
    0x4DBA,
    (ctypes.c_ubyte * 8)(0xA8, 0x29, 0x25, 0x3C, 0x83, 0xD1, 0xB3, 0x87),
)

_MONITORENUMPROC = ctypes.WINFUNCTYPE(
    wintypes.BOOL,
    wintypes.HANDLE,
    wintypes.HDC,
    ctypes.POINTER(wintypes.RECT),
    wintypes.LPARAM,
)

# API signatures
_user32.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
_user32.SetProcessDpiAwarenessContext.restype = wintypes.BOOL

_user32.EnumDisplayDevicesW.argtypes = [
    wintypes.LPCWSTR,
    wintypes.DWORD,
    ctypes.POINTER(DISPLAY_DEVICEW),
    wintypes.DWORD,
]
_user32.EnumDisplayDevicesW.restype = wintypes.BOOL

_user32.EnumDisplaySettingsW.argtypes = [
    wintypes.LPCWSTR,
    wintypes.DWORD,
    ctypes.POINTER(DEVMODEW),
]
_user32.EnumDisplaySettingsW.restype = wintypes.BOOL

_user32.EnumDisplayMonitors.argtypes = [
    wintypes.HDC,
    ctypes.POINTER(wintypes.RECT),
    _MONITORENUMPROC,
    wintypes.LPARAM,
]
_user32.EnumDisplayMonitors.restype = wintypes.BOOL

_user32.GetMonitorInfoW.argtypes = [wintypes.HANDLE, ctypes.POINTER(MONITORINFOEXW)]
_user32.GetMonitorInfoW.restype = wintypes.BOOL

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

_user32.DisplayConfigGetDeviceInfo.argtypes = [ctypes.POINTER(DISPLAYCONFIG_DEVICE_INFO_HEADER)]
_user32.DisplayConfigGetDeviceInfo.restype = wintypes.LONG

_shcore.GetDpiForMonitor.argtypes = [
    wintypes.HANDLE,
    ctypes.c_int,
    ctypes.POINTER(wintypes.UINT),
    ctypes.POINTER(wintypes.UINT),
]
_shcore.GetDpiForMonitor.restype = ctypes.c_long

_dxgi.CreateDXGIFactory1.argtypes = [ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)]
_dxgi.CreateDXGIFactory1.restype = ctypes.c_long

_dpi_initialized = False


def ensure_per_monitor_dpi_aware() -> None:
    global _dpi_initialized
    if _dpi_initialized:
        return
    try:
        _user32.SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
    except Exception:
        pass
    _dpi_initialized = True


def _com_vtable_fn(obj_ptr: int, slot: int, restype: Any, *argtypes: Any) -> Any:
    vtable = ctypes.cast(obj_ptr, ctypes.POINTER(ctypes.c_void_p)).contents.value
    fn_addr = ctypes.cast(vtable, ctypes.POINTER(ctypes.c_void_p))[slot]
    proto = ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)
    return proto(fn_addr)


def _com_release(obj_ptr: int) -> None:
    if obj_ptr:
        rel = _com_vtable_fn(obj_ptr, 2, wintypes.ULONG)
        rel(obj_ptr)


def _enum_dxgi_outputs() -> dict[str, dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    factory_ptr = ctypes.c_void_p()
    hr = _dxgi.CreateDXGIFactory1(ctypes.byref(IID_IDXGIFactory1), ctypes.byref(factory_ptr))
    if hr < 0 or not factory_ptr.value:
        return result

    f_ptr = factory_ptr.value
    try:
        enum_adapters1 = _com_vtable_fn(
            f_ptr, 12, ctypes.c_long, wintypes.UINT, ctypes.POINTER(ctypes.c_void_p)
        )
        adapter_idx = 0
        while True:
            adapter_ptr = ctypes.c_void_p()
            hr_a = enum_adapters1(f_ptr, adapter_idx, ctypes.byref(adapter_ptr))
            if hr_a == DXGI_ERROR_NOT_FOUND or hr_a < 0 or not adapter_ptr.value:
                break
            a_ptr = adapter_ptr.value
            try:
                get_desc1 = _com_vtable_fn(
                    a_ptr, 10, ctypes.c_long, ctypes.POINTER(DXGI_ADAPTER_DESC1)
                )
                ad_desc = DXGI_ADAPTER_DESC1()
                ad_name = ""
                if get_desc1(a_ptr, ctypes.byref(ad_desc)) >= 0:
                    ad_name = ad_desc.Description.strip()

                enum_outputs = _com_vtable_fn(
                    a_ptr, 7, ctypes.c_long, wintypes.UINT, ctypes.POINTER(ctypes.c_void_p)
                )
                out_idx = 0
                while True:
                    out_ptr = ctypes.c_void_p()
                    hr_o = enum_outputs(a_ptr, out_idx, ctypes.byref(out_ptr))
                    if hr_o == DXGI_ERROR_NOT_FOUND or hr_o < 0 or not out_ptr.value:
                        break
                    o_ptr = out_ptr.value
                    try:
                        get_out_desc = _com_vtable_fn(
                            o_ptr, 7, ctypes.c_long, ctypes.POINTER(DXGI_OUTPUT_DESC)
                        )
                        odesc = DXGI_OUTPUT_DESC()
                        if get_out_desc(o_ptr, ctypes.byref(odesc)) >= 0:
                            dev = odesc.DeviceName.strip()
                            if dev:
                                result[dev] = {
                                    "dxgiAdapterIdx": adapter_idx,
                                    "ddagrabOutputIdx": out_idx,
                                    "dxgiAdapterName": ad_name,
                                    "attachedToDesktop": bool(odesc.AttachedToDesktop),
                                }
                    finally:
                        _com_release(o_ptr)
                    out_idx += 1
            finally:
                _com_release(a_ptr)
            adapter_idx += 1
    finally:
        _com_release(f_ptr)
    return result


def _query_display_config_info() -> dict[str, dict[str, Any]]:
    info: dict[str, dict[str, Any]] = {}
    for _ in range(3):
        num_paths = wintypes.UINT(0)
        num_modes = wintypes.UINT(0)
        rc1 = _user32.GetDisplayConfigBufferSizes(
            QDC_ONLY_ACTIVE_PATHS, ctypes.byref(num_paths), ctypes.byref(num_modes)
        )
        if rc1 != 0 or num_paths.value == 0:
            return info

        paths = (DISPLAYCONFIG_PATH_INFO * num_paths.value)()
        modes = (DISPLAYCONFIG_MODE_INFO * max(1, num_modes.value))()
        rc2 = _user32.QueryDisplayConfig(
            QDC_ONLY_ACTIVE_PATHS,
            ctypes.byref(num_paths),
            paths,
            ctypes.byref(num_modes),
            modes,
            None,
        )
        if rc2 == ERROR_INSUFFICIENT_BUFFER:
            continue
        if rc2 != 0:
            return info

        for idx in range(num_paths.value):
            p = paths[idx]
            src_name = DISPLAYCONFIG_SOURCE_DEVICE_NAME()
            src_name.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME
            src_name.header.size = ctypes.sizeof(DISPLAYCONFIG_SOURCE_DEVICE_NAME)
            src_name.header.adapterId = p.sourceInfo.adapterId
            src_name.header.id = p.sourceInfo.id
            if (
                _user32.DisplayConfigGetDeviceInfo(
                    ctypes.cast(ctypes.byref(src_name), ctypes.POINTER(DISPLAYCONFIG_DEVICE_INFO_HEADER))
                )
                != 0
            ):
                continue

            gdi_name = src_name.viewGdiDeviceName.strip()
            if not gdi_name:
                continue

            tgt_name = DISPLAYCONFIG_TARGET_DEVICE_NAME()
            tgt_name.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME
            tgt_name.header.size = ctypes.sizeof(DISPLAYCONFIG_TARGET_DEVICE_NAME)
            tgt_name.header.adapterId = p.targetInfo.adapterId
            tgt_name.header.id = p.targetInfo.id
            friendly = ""
            if (
                _user32.DisplayConfigGetDeviceInfo(
                    ctypes.cast(ctypes.byref(tgt_name), ctypes.POINTER(DISPLAYCONFIG_DEVICE_INFO_HEADER))
                )
                == 0
            ):
                friendly = tgt_name.monitorFriendlyDeviceName.strip()

            num = p.targetInfo.refreshRate.Numerator
            den = p.targetInfo.refreshRate.Denominator
            hz_exact = round(num / den, 3) if den > 0 else 0.0
            info[gdi_name] = {
                "friendlyName": friendly,
                "hzExact": hz_exact,
                "outputTechnology": int(p.targetInfo.outputTechnology),
            }
        return info
    return info


def _enum_monitors_and_dpi() -> dict[str, dict[str, Any]]:
    monitors: dict[str, dict[str, Any]] = {}

    def _callback(hmon: int, _hdc: int, _rect: Any, _lparam: int) -> bool:
        mi = MONITORINFOEXW()
        mi.cbSize = ctypes.sizeof(MONITORINFOEXW)
        if _user32.GetMonitorInfoW(hmon, ctypes.byref(mi)):
            dev = mi.szDevice.strip()
            dpi_x = wintypes.UINT(96)
            dpi_y = wintypes.UINT(96)
            if _shcore.GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, ctypes.byref(dpi_x), ctypes.byref(dpi_y)) != 0:
                dpi_x.value = 96
            dpi_val = int(dpi_x.value) or 96
            monitors[dev] = {
                "rect": {
                    "x": int(mi.rcMonitor.left),
                    "y": int(mi.rcMonitor.top),
                    "width": int(mi.rcMonitor.right - mi.rcMonitor.left),
                    "height": int(mi.rcMonitor.bottom - mi.rcMonitor.top),
                },
                "workRect": {
                    "x": int(mi.rcWork.left),
                    "y": int(mi.rcWork.top),
                    "width": int(mi.rcWork.right - mi.rcWork.left),
                    "height": int(mi.rcWork.bottom - mi.rcWork.top),
                },
                "dpi": dpi_val,
                "scale": round(dpi_val / 96.0, 4),
                "isPrimaryMonitor": bool(mi.dwFlags & MONITORINFOF_PRIMARY),
            }
        return True

    cb = _MONITORENUMPROC(_callback)
    _user32.EnumDisplayMonitors(None, None, cb, 0)
    return monitors


def list_displays(include_detached: bool = False) -> list[dict[str, Any]]:
    """Enumerate Windows displays fusing Win32 GDI, Monitor DPI, DisplayConfig, and DXGI."""
    ensure_per_monitor_dpi_aware()
    monitors = _enum_monitors_and_dpi()
    qdc = _query_display_config_info()
    dxgi_map = _enum_dxgi_outputs()

    displays: list[dict[str, Any]] = []
    idx = 0
    while True:
        dd = DISPLAY_DEVICEW()
        dd.cb = ctypes.sizeof(DISPLAY_DEVICEW)
        if not _user32.EnumDisplayDevicesW(None, idx, ctypes.byref(dd), 0):
            break
        idx += 1

        attached = bool(dd.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP)
        if not attached and not include_detached:
            continue

        dev_name = dd.DeviceName.strip()
        is_primary = bool(dd.StateFlags & DISPLAY_DEVICE_PRIMARY_DEVICE)

        # Monitor string fallback
        mon_dev = DISPLAY_DEVICEW()
        mon_dev.cb = ctypes.sizeof(DISPLAY_DEVICEW)
        mon_string = ""
        if _user32.EnumDisplayDevicesW(dev_name, 0, ctypes.byref(mon_dev), 0):
            mon_string = mon_dev.DeviceString.strip()

        dm = DEVMODEW()
        dm.dmSize = ctypes.sizeof(DEVMODEW)
        has_mode = bool(_user32.EnumDisplaySettingsW(dev_name, ENUM_CURRENT_SETTINGS, ctypes.byref(dm)))

        mon_info = monitors.get(dev_name, {})
        qdc_info = qdc.get(dev_name, {})
        dxgi_info = dxgi_map.get(dev_name, {})

        rect = mon_info.get("rect")
        if rect is None and has_mode:
            rect = {
                "x": int(dm._u1._display.dmPosition.x),
                "y": int(dm._u1._display.dmPosition.y),
                "width": int(dm.dmPelsWidth),
                "height": int(dm.dmPelsHeight),
            }
        elif rect is None:
            rect = {"x": 0, "y": 0, "width": 0, "height": 0}

        work_rect = mon_info.get("workRect", dict(rect))
        hz = int(dm.dmDisplayFrequency) if has_mode else 0
        hz_exact = float(qdc_info.get("hzExact") or hz)
        friendly_name = qdc_info.get("friendlyName") or mon_string or dev_name

        displays.append(
            {
                "id": dev_name,
                "name": friendly_name,
                "rect": rect,
                "workRect": work_rect,
                "dpi": int(mon_info.get("dpi", 96)),
                "scale": float(mon_info.get("scale", 1.0)),
                "hz": hz,
                "hzExact": hz_exact,
                "isPrimary": bool(is_primary or mon_info.get("isPrimaryMonitor", False)),
                "attached": attached,
                "adapterName": dd.DeviceString.strip(),
                "dxgiAdapterIdx": dxgi_info.get("dxgiAdapterIdx"),
                "ddagrabOutputIdx": dxgi_info.get("ddagrabOutputIdx"),
            }
        )

    return displays


def get_display_by_id(display_id: str | None = None) -> dict[str, Any]:
    displays = list_displays(include_detached=False)
    if not displays:
        raise RuntimeError("No active attached displays found")
    if not display_id:
        for d in displays:
            if d["isPrimary"]:
                return d
        return displays[0]
    for d in displays:
        if d["id"].lower() == display_id.strip().lower():
            return d
    raise KeyError(f"Display '{display_id}' not found among active displays: {[d['id'] for d in displays]}")
