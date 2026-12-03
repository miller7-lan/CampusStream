"""64-bit pointer-safe Win32 CF_UNICODETEXT clipboard reader/writer (F1.11a)."""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import time
from typing import Any

CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002
ERROR_ACCESS_DENIED = 5
MAX_CLIPBOARD_BYTES = 1_048_576  # 1 MiB UTF-8 cap

_user32 = ctypes.WinDLL("user32", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

_user32.OpenClipboard.argtypes = [wintypes.HWND]
_user32.OpenClipboard.restype = wintypes.BOOL
_user32.CloseClipboard.argtypes = []
_user32.CloseClipboard.restype = wintypes.BOOL
_user32.EmptyClipboard.argtypes = []
_user32.EmptyClipboard.restype = wintypes.BOOL
_user32.IsClipboardFormatAvailable.argtypes = [wintypes.UINT]
_user32.IsClipboardFormatAvailable.restype = wintypes.BOOL
_user32.GetClipboardData.argtypes = [wintypes.UINT]
_user32.GetClipboardData.restype = wintypes.HANDLE
_user32.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
_user32.SetClipboardData.restype = wintypes.HANDLE
_user32.GetClipboardSequenceNumber.argtypes = []
_user32.GetClipboardSequenceNumber.restype = wintypes.DWORD
_user32.CountClipboardFormats.argtypes = []
_user32.CountClipboardFormats.restype = ctypes.c_int

_kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
_kernel32.GlobalAlloc.restype = wintypes.HGLOBAL
_kernel32.GlobalFree.argtypes = [wintypes.HGLOBAL]
_kernel32.GlobalFree.restype = wintypes.HGLOBAL
_kernel32.GlobalLock.argtypes = [wintypes.HGLOBAL]
_kernel32.GlobalLock.restype = ctypes.c_void_p
_kernel32.GlobalUnlock.argtypes = [wintypes.HGLOBAL]
_kernel32.GlobalUnlock.restype = wintypes.BOOL
_kernel32.GlobalSize.argtypes = [wintypes.HGLOBAL]
_kernel32.GlobalSize.restype = ctypes.c_size_t


class ClipboardError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _open_clipboard_with_retry(attempts: int = 10) -> None:
    delay_s = 0.005
    last_err = 0
    for idx in range(attempts):
        ctypes.set_last_error(0)
        if _user32.OpenClipboard(None):
            return
        last_err = ctypes.get_last_error()
        if idx < attempts - 1 and last_err in (ERROR_ACCESS_DENIED, 0):
            time.sleep(delay_s)
            delay_s = min(0.025, delay_s * 1.4)
        else:
            break
    raise ClipboardError(
        "ERR_CLIPBOARD_LOCKED",
        f"OpenClipboard failed after {attempts} attempts (winerr={last_err})",
    )


def get_clipboard_state() -> dict[str, Any]:
    """Inspect clipboard format availability without mutating contents."""
    return {
        "seq": int(_user32.GetClipboardSequenceNumber()),
        "hasUnicodeText": bool(_user32.IsClipboardFormatAvailable(CF_UNICODETEXT)),
        "formatCount": int(_user32.CountClipboardFormats()),
    }


def get_clipboard() -> dict[str, Any]:
    """Read CF_UNICODETEXT from Win32 clipboard, enforcing <= 1 MiB UTF-8."""
    seq = int(_user32.GetClipboardSequenceNumber())
    if not _user32.IsClipboardFormatAvailable(CF_UNICODETEXT):
        return {"text": "", "available": False, "seq": seq, "byteLength": 0}

    _open_clipboard_with_retry()
    try:
        seq = int(_user32.GetClipboardSequenceNumber())
        hmem = _user32.GetClipboardData(CF_UNICODETEXT)
        if not hmem:
            return {"text": "", "available": False, "seq": seq, "byteLength": 0}
        ptr = _kernel32.GlobalLock(hmem)
        if not ptr:
            err = ctypes.get_last_error()
            raise ClipboardError("ERR_CLIPBOARD_READ", f"GlobalLock failed (winerr={err})")
        try:
            byte_size = int(_kernel32.GlobalSize(hmem))
            max_chars = max(0, byte_size // 2)
            text = ctypes.wstring_at(ptr, max_chars).split("\x00", 1)[0] if max_chars else ""
        finally:
            _kernel32.GlobalUnlock(hmem)
    finally:
        _user32.CloseClipboard()

    utf8_len = len(text.encode("utf-8"))
    if utf8_len > MAX_CLIPBOARD_BYTES:
        raise ClipboardError(
            "ERR_CLIPBOARD_TOO_LARGE",
            f"Clipboard UTF-8 length {utf8_len} exceeds 1 MiB cap ({MAX_CLIPBOARD_BYTES})",
        )
    return {"text": text, "available": True, "seq": seq, "byteLength": utf8_len}


def set_clipboard(text: str) -> dict[str, Any]:
    """Write CF_UNICODETEXT to Win32 clipboard, enforcing <= 1 MiB UTF-8."""
    if not isinstance(text, str):
        raise ClipboardError("ERR_CLIPBOARD_INVALID", "Clipboard text must be a string")
    try:
        utf8_len = len(text.encode("utf-8"))
    except UnicodeEncodeError as exc:
        raise ClipboardError("ERR_CLIPBOARD_INVALID", f"Invalid Unicode clipboard text: {exc}") from exc
    if utf8_len > MAX_CLIPBOARD_BYTES:
        raise ClipboardError(
            "ERR_CLIPBOARD_TOO_LARGE",
            f"Clipboard UTF-8 length {utf8_len} exceeds 1 MiB cap ({MAX_CLIPBOARD_BYTES})",
        )

    try:
        encoded = text.encode("utf-16-le") + b"\x00\x00"
    except UnicodeEncodeError as exc:
        raise ClipboardError("ERR_CLIPBOARD_INVALID", f"Invalid UTF-16 clipboard text: {exc}") from exc
    hmem = _kernel32.GlobalAlloc(GMEM_MOVEABLE, len(encoded))
    if not hmem:
        err = ctypes.get_last_error()
        raise ClipboardError("ERR_CLIPBOARD_ALLOC", f"GlobalAlloc failed (winerr={err})")

    transferred = False
    try:
        ptr = _kernel32.GlobalLock(hmem)
        if not ptr:
            err = ctypes.get_last_error()
            raise ClipboardError("ERR_CLIPBOARD_ALLOC", f"GlobalLock failed (winerr={err})")
        try:
            ctypes.memmove(ptr, encoded, len(encoded))
        finally:
            _kernel32.GlobalUnlock(hmem)

        _open_clipboard_with_retry()
        try:
            if not _user32.EmptyClipboard():
                err = ctypes.get_last_error()
                raise ClipboardError("ERR_CLIPBOARD_WRITE", f"EmptyClipboard failed (winerr={err})")
            if not _user32.SetClipboardData(CF_UNICODETEXT, hmem):
                err = ctypes.get_last_error()
                raise ClipboardError("ERR_CLIPBOARD_WRITE", f"SetClipboardData failed (winerr={err})")
            transferred = True
        finally:
            _user32.CloseClipboard()
    finally:
        if not transferred:
            _kernel32.GlobalFree(hmem)

    return {
        "ok": True,
        "seq": int(_user32.GetClipboardSequenceNumber()),
        "byteLength": utf8_len,
    }
