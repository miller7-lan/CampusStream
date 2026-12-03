"""Pure-ctypes x64 Win32 SendInput mouse/keyboard injector, watchdog, and UIPI detector."""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import math
import os
import struct
import threading
import time
from typing import Any, Callable

# Pointer-sized unsigned int for ULONG_PTR (8 bytes on x64, 4 on x86)
ULONG_PTR = ctypes.c_uint64 if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_uint32

INPUT_MOUSE = 0
INPUT_KEYBOARD = 1
INPUT_HARDWARE = 2

MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_MIDDLEDOWN = 0x0020
MOUSEEVENTF_MIDDLEUP = 0x0040
MOUSEEVENTF_XDOWN = 0x0080
MOUSEEVENTF_XUP = 0x0100
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_HWHEEL = 0x1000
MOUSEEVENTF_MOVE_NOCOALESCE = 0x2000
MOUSEEVENTF_VIRTUALDESK = 0x4000
MOUSEEVENTF_ABSOLUTE = 0x8000

XBUTTON1 = 0x0001
XBUTTON2 = 0x0002

KEYEVENTF_EXTENDEDKEY = 0x0001
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004
KEYEVENTF_SCANCODE = 0x0008

MAPVK_VK_TO_VSC = 0
MAPVK_VK_TO_VSC_EX = 4

SM_CXSCREEN = 0
SM_CYSCREEN = 1
SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79

DESKTOP_READOBJECTS = 0x0001
UOI_NAME = 2
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
TOKEN_QUERY = 0x0008
TokenElevation = 20
ERROR_ACCESS_DENIED = 5

# Virtual keys that require KEYEVENTF_EXTENDEDKEY even when MapVirtualKeyW omits 0xE0
EXTENDED_VKS = frozenset({
    0x03,  # VK_CANCEL
    0x21,  # VK_PRIOR (PageUp)
    0x22,  # VK_NEXT (PageDown)
    0x23,  # VK_END
    0x24,  # VK_HOME
    0x25,  # VK_LEFT
    0x26,  # VK_UP
    0x27,  # VK_RIGHT
    0x28,  # VK_DOWN
    0x2C,  # VK_SNAPSHOT
    0x2D,  # VK_INSERT
    0x2E,  # VK_DELETE
    0x5B,  # VK_LWIN
    0x5C,  # VK_RWIN
    0x5D,  # VK_APPS
    0x6F,  # VK_DIVIDE
    0x90,  # VK_NUMLOCK
    0xA3,  # VK_RCONTROL
    0xA5,  # VK_RMENU (Right Alt)
})

# Modifier scancodes/VKs released LAST during release_all_keys()
MODIFIER_SCANCODES = frozenset({0x2A, 0x36, 0x1D, 0x38, 0x5B, 0x5C})
MODIFIER_VKS = frozenset({0x10, 0x11, 0x12, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, 0x5B, 0x5C})

BUTTON_NAME_TO_BIT = {
    "left": 1,
    "right": 2,
    "middle": 4,
    "x1": 8,
    "x2": 16,
}


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG),
        ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ("uMsg", wintypes.DWORD),
        ("wParamL", wintypes.WORD),
        ("wParamH", wintypes.WORD),
    ]


class _INPUT_UNION(ctypes.Union):
    _fields_ = [
        ("mi", MOUSEINPUT),
        ("ki", KEYBDINPUT),
        ("hi", HARDWAREINPUT),
    ]


class INPUT(ctypes.Structure):
    _fields_ = [
        ("type", wintypes.DWORD),
        ("DUMMYUNIONNAME", _INPUT_UNION),
    ]


_user32 = ctypes.WinDLL("user32", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
_advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)

_user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
_user32.SendInput.restype = wintypes.UINT
_user32.GetSystemMetrics.argtypes = [ctypes.c_int]
_user32.GetSystemMetrics.restype = ctypes.c_int
_user32.MapVirtualKeyW.argtypes = [wintypes.UINT, wintypes.UINT]
_user32.MapVirtualKeyW.restype = wintypes.UINT
_user32.GetForegroundWindow.argtypes = []
_user32.GetForegroundWindow.restype = wintypes.HWND
_user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
_user32.GetWindowThreadProcessId.restype = wintypes.DWORD
_user32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
_user32.OpenInputDesktop.restype = wintypes.HANDLE
_user32.CloseDesktop.argtypes = [wintypes.HANDLE]
_user32.CloseDesktop.restype = wintypes.BOOL
_user32.GetThreadDesktop.argtypes = [wintypes.DWORD]
_user32.GetThreadDesktop.restype = wintypes.HANDLE
_user32.GetUserObjectInformationW.argtypes = [
    wintypes.HANDLE,
    ctypes.c_int,
    ctypes.c_void_p,
    wintypes.DWORD,
    ctypes.POINTER(wintypes.DWORD),
]
_user32.GetUserObjectInformationW.restype = wintypes.BOOL

_kernel32.GetCurrentThreadId.argtypes = []
_kernel32.GetCurrentThreadId.restype = wintypes.DWORD
_kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
_kernel32.OpenProcess.restype = wintypes.HANDLE
_kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
_kernel32.CloseHandle.restype = wintypes.BOOL

_advapi32.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
_advapi32.OpenProcessToken.restype = wintypes.BOOL
_advapi32.GetTokenInformation.argtypes = [
    wintypes.HANDLE,
    ctypes.c_int,
    ctypes.c_void_p,
    wintypes.DWORD,
    ctypes.POINTER(wintypes.DWORD),
]
_advapi32.GetTokenInformation.restype = wintypes.BOOL


def _read_desktop_name(hdesk: int | None) -> tuple[str | None, int]:
    if not hdesk:
        return None, ctypes.get_last_error()
    buf = ctypes.create_unicode_buffer(256)
    needed = wintypes.DWORD(0)
    ok = _user32.GetUserObjectInformationW(hdesk, UOI_NAME, buf, ctypes.sizeof(buf), ctypes.byref(needed))
    if not ok:
        return None, ctypes.get_last_error()
    return buf.value, 0


def get_thread_desktop_name() -> str | None:
    hdesk = _user32.GetThreadDesktop(_kernel32.GetCurrentThreadId())
    name, _ = _read_desktop_name(hdesk)
    return name


def get_input_desktop_name() -> tuple[str | None, int]:
    ctypes.set_last_error(0)
    hdesk = _user32.OpenInputDesktop(0, False, DESKTOP_READOBJECTS)
    if not hdesk:
        return None, ctypes.get_last_error()
    try:
        return _read_desktop_name(hdesk)
    finally:
        _user32.CloseDesktop(hdesk)


def is_pid_elevated(pid: int) -> tuple[bool, bool, int]:
    """Return (is_elevated, is_protected_or_denied, winerr) for a PID."""
    ctypes.set_last_error(0)
    hproc = _kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not hproc:
        err = ctypes.get_last_error()
        return False, (err == ERROR_ACCESS_DENIED), err
    try:
        htok = wintypes.HANDLE()
        ctypes.set_last_error(0)
        if not _advapi32.OpenProcessToken(hproc, TOKEN_QUERY, ctypes.byref(htok)):
            err = ctypes.get_last_error()
            return False, (err == ERROR_ACCESS_DENIED), err
        try:
            elevated = wintypes.DWORD(0)
            ret_len = wintypes.DWORD(0)
            ctypes.set_last_error(0)
            ok = _advapi32.GetTokenInformation(
                htok, TokenElevation, ctypes.byref(elevated), ctypes.sizeof(elevated), ctypes.byref(ret_len)
            )
            if not ok:
                err = ctypes.get_last_error()
                return False, (err == ERROR_ACCESS_DENIED), err
            return bool(elevated.value), False, 0
        finally:
            _kernel32.CloseHandle(htok)
    finally:
        _kernel32.CloseHandle(hproc)


def get_virtual_screen_rect() -> dict[str, int]:
    vx = int(_user32.GetSystemMetrics(SM_XVIRTUALSCREEN))
    vy = int(_user32.GetSystemMetrics(SM_YVIRTUALSCREEN))
    vw = int(_user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)) or int(_user32.GetSystemMetrics(SM_CXSCREEN)) or 1
    vh = int(_user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)) or int(_user32.GetSystemMetrics(SM_CYSCREEN)) or 1
    return {"x": vx, "y": vy, "width": vw, "height": vh}


def _require_finite_float(val: Any, name: str) -> float:
    if val is None or isinstance(val, bool):
        raise ValueError(f"{name} must be a finite number, got {val!r}")
    try:
        f = float(val)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{name} must be a finite number, got {val!r}") from exc
    if not math.isfinite(f):
        raise ValueError(f"{name} must be finite, got {val!r}")
    return f


def _require_int32(val: Any, name: str) -> int:
    if val is None or isinstance(val, bool):
        raise ValueError(f"{name} must be a 32-bit integer, got {val!r}")
    if isinstance(val, float) and not math.isfinite(val):
        raise ValueError(f"{name} must be finite, got {val!r}")
    try:
        iv = int(val)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{name} must be a 32-bit integer, got {val!r}") from exc
    if iv < -2147483648 or iv > 2147483647:
        raise ValueError(f"{name} out of int32 range: {iv}")
    return iv


def normalize_abs_coords(
    x_norm: float,
    y_norm: float,
    target_rect: dict[str, int],
    virtual_rect: dict[str, int],
) -> tuple[int, int]:
    """Map normalized [0,1] target display coordinates into [0, 65535] virtual-desktop coords."""
    xf = _require_finite_float(x_norm, "xNorm")
    yf = _require_finite_float(y_norm, "yNorm")
    xn = min(1.0, max(0.0, xf))
    yn = min(1.0, max(0.0, yf))
    tw = max(1, int(target_rect["width"]))
    th = max(1, int(target_rect["height"]))
    px = float(target_rect["x"]) + xn * float(max(1, tw - 1))
    py = float(target_rect["y"]) + yn * float(max(1, th - 1))

    vx = float(virtual_rect["x"])
    vy = float(virtual_rect["y"])
    vw = max(1, int(virtual_rect["width"]))
    vh = max(1, int(virtual_rect["height"]))

    abs_x = int(round((px - vx) * 65535.0 / float(max(1, vw - 1))))
    abs_y = int(round((py - vy) * 65535.0 / float(max(1, vh - 1))))
    return min(65535, max(0, abs_x)), min(65535, max(0, abs_y))


def _default_send_input(inputs: list[INPUT]) -> tuple[int, int]:
    if not inputs:
        return 0, 0
    arr = (INPUT * len(inputs))(*inputs)
    ctypes.set_last_error(0)
    sent = int(_user32.SendInput(len(inputs), arr, ctypes.sizeof(INPUT)))
    err = ctypes.get_last_error() if sent < len(inputs) else 0
    return sent, err


class InputInjector:
    """Thread-safe Win32 mouse/keyboard injector with held-key watchdog and UIPI probe."""

    def __init__(
        self,
        *,
        target_rect_provider: Callable[[], dict[str, int]] | None = None,
        virtual_rect_provider: Callable[[], dict[str, int]] | None = None,
        send_input_fn: Callable[[list[INPUT]], tuple[int, int]] | None = None,
        status_callback: Callable[[str, dict[str, Any]], None] | None = None,
        watchdog_timeout_s: float = 1.0,
        watchdog_poll_s: float = 0.1,
        uipi_check_interval_s: float = 0.5,
    ) -> None:
        self._target_rect_provider = target_rect_provider or get_virtual_screen_rect
        self._virtual_rect_provider = virtual_rect_provider or get_virtual_screen_rect
        self._send_input = send_input_fn or _default_send_input
        self._status_cb = status_callback
        self._watchdog_timeout_s = float(watchdog_timeout_s)
        self._watchdog_poll_s = float(watchdog_poll_s)
        self._uipi_check_interval_s = float(uipi_check_interval_s)

        self._lock = threading.Lock()
        self._uipi_lock = threading.Lock()
        self._held_keys: dict[tuple[int, bool, int], float] = {}
        self._held_mouse_mask: int = 0
        self._last_activity_mono: float = time.monotonic()

        self._self_elevated, _, _ = is_pid_elevated(os.getpid())
        self._last_uipi_check_mono: float = 0.0
        self._last_uipi_emit_mono: float = 0.0
        self._last_uipi_hwnd: int = 0
        self._last_secure_emit_mono: float = 0.0

        self._stop_event = threading.Event()
        self._watchdog_thread: threading.Thread | None = None

    def start_watchdog(self) -> None:
        with self._lock:
            if self._watchdog_thread is not None and self._watchdog_thread.is_alive():
                return
            self._stop_event.clear()
            self._last_activity_mono = time.monotonic()
            self._watchdog_thread = threading.Thread(
                target=self._watchdog_loop,
                name="InputWatchdog",
                daemon=True,
            )
            self._watchdog_thread.start()

    def stop_watchdog(self, release_held: bool = True) -> None:
        self._stop_event.set()
        t = self._watchdog_thread
        if t is not None and t.is_alive() and threading.current_thread() is not t:
            t.join(timeout=1.5)
        self._watchdog_thread = None
        if release_held:
            self.release_all_keys()

    def heartbeat(self) -> None:
        with self._lock:
            self._last_activity_mono = time.monotonic()

    @property
    def held_key_count(self) -> int:
        with self._lock:
            return len(self._held_keys)

    @property
    def held_mouse_mask(self) -> int:
        with self._lock:
            return self._held_mouse_mask

    def _emit_status(self, event_type: str, detail: dict[str, Any]) -> None:
        if self._status_cb is not None:
            try:
                self._status_cb(event_type, detail)
            except Exception:
                pass

    def _watchdog_loop(self) -> None:
        while not self._stop_event.wait(self._watchdog_poll_s):
            should_release = False
            with self._lock:
                if (self._held_keys or self._held_mouse_mask) and (
                    time.monotonic() - self._last_activity_mono
                ) > self._watchdog_timeout_s:
                    should_release = True
            if should_release:
                released = self.release_all_keys()
                if released["totalReleased"] > 0:
                    self._emit_status("INPUT_WATCHDOG_RELEASED", released)

    def _check_uipi_and_desktop(self, force: bool = False) -> None:
        now = time.monotonic()
        with self._uipi_lock:
            if not force and (now - self._last_uipi_check_mono) < self._uipi_check_interval_s:
                return
            self._last_uipi_check_mono = now

        in_desk, desk_err = get_input_desktop_name()
        if desk_err == ERROR_ACCESS_DENIED or (in_desk is not None and in_desk.lower() != "default"):
            emit_secure = False
            with self._uipi_lock:
                if (now - self._last_secure_emit_mono) >= 2.0:
                    self._last_secure_emit_mono = now
                    emit_secure = True
            if emit_secure:
                self._emit_status(
                    "SECURE_DESKTOP_ACTIVE",
                    {
                        "isAdminElevated": self._self_elevated,
                        "inputDesktop": in_desk,
                        "winerr": desk_err,
                        "source": "input_desktop_probe",
                    },
                )
            return

        if self._self_elevated:
            return

        hwnd = int(_user32.GetForegroundWindow() or 0)
        if not hwnd:
            return
        pid = wintypes.DWORD(0)
        _user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if not pid.value:
            return
        fg_elevated, fg_denied, err = is_pid_elevated(pid.value)
        if fg_elevated or fg_denied:
            emit_uipi = False
            with self._uipi_lock:
                if hwnd != self._last_uipi_hwnd or (now - self._last_uipi_emit_mono) >= 2.0:
                    self._last_uipi_hwnd = hwnd
                    self._last_uipi_emit_mono = now
                    emit_uipi = True
            if emit_uipi:
                self._emit_status(
                    "UIPI_ELEVATION_REQUIRED",
                    {
                        "hwnd": hwnd,
                        "pid": int(pid.value),
                        "protected": fg_denied,
                        "winerr": err,
                    },
                )

    def _post_send_uipi_check(self, sent: int, err: int) -> None:
        if sent == 0 or err == ERROR_ACCESS_DENIED:
            self._check_uipi_and_desktop(force=True)
        else:
            self._check_uipi_and_desktop(force=False)

    def inject_mouse(self, cmd: dict[str, Any]) -> dict[str, Any]:
        mode = str(cmd.get("mode", "abs")).lower()
        inputs: list[INPUT] = []

        if mode == "abs":
            if "xNorm" in cmd or "yNorm" in cmd:
                if "xNorm" not in cmd or "yNorm" not in cmd:
                    raise ValueError("abs mode requires both 'xNorm' and 'yNorm'")
                t_rect = self._target_rect_provider()
                v_rect = self._virtual_rect_provider()
                ax, ay = normalize_abs_coords(cmd["xNorm"], cmd["yNorm"], t_rect, v_rect)
                inputs.append(
                    INPUT(
                        type=INPUT_MOUSE,
                        DUMMYUNIONNAME=_INPUT_UNION(
                            mi=MOUSEINPUT(
                                dx=ax,
                                dy=ay,
                                mouseData=0,
                                dwFlags=(
                                    MOUSEEVENTF_MOVE
                                    | MOUSEEVENTF_ABSOLUTE
                                    | MOUSEEVENTF_VIRTUALDESK
                                ),
                                time=0,
                                dwExtraInfo=0,
                            )
                        ),
                    )
                )
        elif mode == "rel":
            dx = _require_int32(cmd["dx"], "dx") if "dx" in cmd else 0
            dy = _require_int32(cmd["dy"], "dy") if "dy" in cmd else 0
            if dx != 0 or dy != 0:
                inputs.append(
                    INPUT(
                        type=INPUT_MOUSE,
                        DUMMYUNIONNAME=_INPUT_UNION(
                            mi=MOUSEINPUT(
                                dx=dx,
                                dy=dy,
                                mouseData=0,
                                dwFlags=MOUSEEVENTF_MOVE,
                                time=0,
                                dwExtraInfo=0,
                            )
                        ),
                    )
                )
        else:
            raise ValueError(f"Unsupported mouse mode: '{mode}'")

        wheel_y = _require_int32(cmd["wheelY"], "wheelY") if "wheelY" in cmd else 0
        wheel_x = _require_int32(cmd["wheelX"], "wheelX") if "wheelX" in cmd else 0

        with self._lock:
            self._last_activity_mono = time.monotonic()
            prev_mask = self._held_mouse_mask
            new_mask = prev_mask

            if "buttons" in cmd and cmd["buttons"] is not None:
                new_mask = int(cmd["buttons"]) & 0x1F
            elif "button" in cmd and cmd["button"] is not None:
                bname = str(cmd["button"]).lower()
                bit = BUTTON_NAME_TO_BIT.get(bname)
                if bit is None:
                    raise ValueError(f"Unsupported mouse button: '{bname}'")
                if cmd.get("down", True):
                    new_mask = prev_mask | bit
                else:
                    new_mask = prev_mask & ~bit

            diff = prev_mask ^ new_mask
            if diff:
                for bit, down_flag, up_flag, mdata in (
                    (1, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, 0),
                    (2, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, 0),
                    (4, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, 0),
                    (8, MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, XBUTTON1),
                    (16, MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, XBUTTON2),
                ):
                    if diff & bit:
                        is_down = bool(new_mask & bit)
                        inputs.append(
                            INPUT(
                                type=INPUT_MOUSE,
                                DUMMYUNIONNAME=_INPUT_UNION(
                                    mi=MOUSEINPUT(
                                        dx=0,
                                        dy=0,
                                        mouseData=mdata,
                                        dwFlags=down_flag if is_down else up_flag,
                                        time=0,
                                        dwExtraInfo=0,
                                    )
                                ),
                            )
                        )
            self._held_mouse_mask = new_mask

            if wheel_y != 0:
                inputs.append(
                    INPUT(
                        type=INPUT_MOUSE,
                        DUMMYUNIONNAME=_INPUT_UNION(
                            mi=MOUSEINPUT(
                                dx=0,
                                dy=0,
                                mouseData=wintypes.DWORD(wheel_y & 0xFFFFFFFF).value,
                                dwFlags=MOUSEEVENTF_WHEEL,
                                time=0,
                                dwExtraInfo=0,
                            )
                        ),
                    )
                )

            if wheel_x != 0:
                inputs.append(
                    INPUT(
                        type=INPUT_MOUSE,
                        DUMMYUNIONNAME=_INPUT_UNION(
                            mi=MOUSEINPUT(
                                dx=0,
                                dy=0,
                                mouseData=wintypes.DWORD(wheel_x & 0xFFFFFFFF).value,
                                dwFlags=MOUSEEVENTF_HWHEEL,
                                time=0,
                                dwExtraInfo=0,
                            )
                        ),
                    )
                )

            sent, err = self._send_input(inputs) if inputs else (0, 0)

        if inputs:
            self._post_send_uipi_check(sent, err)
        return {"ok": err == 0, "sent": sent, "expected": len(inputs), "winerr": err}

    def inject_key(self, cmd: dict[str, Any]) -> dict[str, Any]:
        text_utf8 = cmd.get("textUtf8")
        if text_utf8 is not None and text_utf8 != "":
            units_bytes = str(text_utf8).encode("utf-16-le")
            code_units = struct.unpack(f"<{len(units_bytes) // 2}H", units_bytes)
            inputs: list[INPUT] = []
            for unit in code_units:
                inputs.append(
                    INPUT(
                        type=INPUT_KEYBOARD,
                        DUMMYUNIONNAME=_INPUT_UNION(
                            ki=KEYBDINPUT(wVk=0, wScan=unit, dwFlags=KEYEVENTF_UNICODE, time=0, dwExtraInfo=0)
                        ),
                    )
                )
                inputs.append(
                    INPUT(
                        type=INPUT_KEYBOARD,
                        DUMMYUNIONNAME=_INPUT_UNION(
                            ki=KEYBDINPUT(
                                wVk=0,
                                wScan=unit,
                                dwFlags=KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                                time=0,
                                dwExtraInfo=0,
                            )
                        ),
                    )
                )
            with self._lock:
                self._last_activity_mono = time.monotonic()
                sent, err = self._send_input(inputs) if inputs else (0, 0)
            if inputs:
                self._post_send_uipi_check(sent, err)
            return {"ok": err == 0, "sent": sent, "expected": len(inputs), "winerr": err}

        down = bool(cmd.get("down", True))
        vk = int(cmd.get("vk") or 0)
        raw_sc = cmd.get("scancode")
        vsc_ex = 0
        if raw_sc is not None:
            scancode = int(raw_sc)
        elif vk:
            vsc_ex = int(_user32.MapVirtualKeyW(vk, MAPVK_VK_TO_VSC_EX))
            if vsc_ex == 0:
                vsc_ex = int(_user32.MapVirtualKeyW(vk, MAPVK_VK_TO_VSC))
            scancode = vsc_ex & 0xFF
        else:
            raise ValueError("inject_key requires 'scancode', 'vk', or non-empty 'textUtf8'")

        ext_override = cmd.get("extended")
        if ext_override is not None:
            is_extended = bool(ext_override)
        else:
            is_extended = ((scancode & 0xFF00) == 0xE000) or ((vsc_ex & 0xFF00) == 0xE000) or (vk in EXTENDED_VKS)

        sc_byte = scancode & 0xFF
        if vk == 0x13:  # VK_PAUSE special case
            flags = KEYEVENTF_KEYUP if not down else 0
            ki = KEYBDINPUT(wVk=0x13, wScan=0, dwFlags=flags, time=0, dwExtraInfo=0)
            key_id = (0, False, 0x13)
        else:
            flags = KEYEVENTF_SCANCODE
            if is_extended:
                flags |= KEYEVENTF_EXTENDEDKEY
            if not down:
                flags |= KEYEVENTF_KEYUP
            ki = KEYBDINPUT(wVk=0, wScan=sc_byte, dwFlags=flags, time=0, dwExtraInfo=0)
            key_id = (sc_byte, is_extended, 0)
        inp = INPUT(type=INPUT_KEYBOARD, DUMMYUNIONNAME=_INPUT_UNION(ki=ki))
        with self._lock:
            self._last_activity_mono = time.monotonic()
            if down:
                self._held_keys[key_id] = time.monotonic()
            else:
                self._held_keys.pop(key_id, None)
            sent, err = self._send_input([inp])

        self._post_send_uipi_check(sent, err)
        return {"ok": err == 0, "sent": sent, "expected": 1, "winerr": err}

    def release_all_keys(self) -> dict[str, Any]:
        with self._lock:
            keys_snapshot = list(self._held_keys.keys())
            mouse_mask = self._held_mouse_mask
            self._held_keys.clear()
            self._held_mouse_mask = 0

            non_mods: list[tuple[int, bool, int]] = []
            mods: list[tuple[int, bool, int]] = []
            for k in keys_snapshot:
                sc_byte, _ext, vk = k
                if vk != 0x13 and (sc_byte in MODIFIER_SCANCODES or vk in MODIFIER_VKS):
                    mods.append(k)
                else:
                    non_mods.append(k)

            inputs: list[INPUT] = []
            for sc_byte, is_ext, vk in non_mods + mods:
                if vk == 0x13:
                    ki = KEYBDINPUT(wVk=0x13, wScan=0, dwFlags=KEYEVENTF_KEYUP, time=0, dwExtraInfo=0)
                else:
                    flags = KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP
                    if is_ext:
                        flags |= KEYEVENTF_EXTENDEDKEY
                    ki = KEYBDINPUT(wVk=0, wScan=sc_byte, dwFlags=flags, time=0, dwExtraInfo=0)
                inputs.append(INPUT(type=INPUT_KEYBOARD, DUMMYUNIONNAME=_INPUT_UNION(ki=ki)))

            mouse_released = 0
            if mouse_mask:
                for bit, up_flag, mdata in (
                    (1, MOUSEEVENTF_LEFTUP, 0),
                    (2, MOUSEEVENTF_RIGHTUP, 0),
                    (4, MOUSEEVENTF_MIDDLEUP, 0),
                    (8, MOUSEEVENTF_XUP, XBUTTON1),
                    (16, MOUSEEVENTF_XUP, XBUTTON2),
                ):
                    if mouse_mask & bit:
                        mouse_released += 1
                        inputs.append(
                            INPUT(
                                type=INPUT_MOUSE,
                                DUMMYUNIONNAME=_INPUT_UNION(
                                    mi=MOUSEINPUT(dx=0, dy=0, mouseData=mdata, dwFlags=up_flag, time=0, dwExtraInfo=0)
                                ),
                            )
                        )

            if inputs:
                self._send_input(inputs)

        return {
            "keysReleased": len(keys_snapshot),
            "mouseButtonsReleased": mouse_released,
            "totalReleased": len(keys_snapshot) + mouse_released,
        }
