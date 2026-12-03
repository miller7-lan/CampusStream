"""Monotonic microsecond QPC clock for CampusStream host-agent."""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import time
import sys

if sys.platform != "win32":
    _QPC_FREQ = 1_000_000_000
    qpc_ticks = time.monotonic_ns
else:
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel32.QueryPerformanceCounter.argtypes = [ctypes.POINTER(wintypes.LARGE_INTEGER)]
    _kernel32.QueryPerformanceCounter.restype = wintypes.BOOL
    _kernel32.QueryPerformanceFrequency.argtypes = [ctypes.POINTER(wintypes.LARGE_INTEGER)]
    _kernel32.QueryPerformanceFrequency.restype = wintypes.BOOL


    def _read_frequency() -> int:
        freq = wintypes.LARGE_INTEGER()
        if not _kernel32.QueryPerformanceFrequency(ctypes.byref(freq)) or freq.value <= 0:
            raise OSError(ctypes.get_last_error(), "QueryPerformanceFrequency failed")
        return int(freq.value)


    _QPC_FREQ: int = _read_frequency()


    def qpc_ticks() -> int:
        """Return raw monotonic QPC counter value."""
        counter = wintypes.LARGE_INTEGER()
        if not _kernel32.QueryPerformanceCounter(ctypes.byref(counter)):
            raise OSError(ctypes.get_last_error(), "QueryPerformanceCounter failed")
        return int(counter.value)


def qpc_freq() -> int:
    """Return the QPC frequency in ticks per second."""
    return _QPC_FREQ


def qpc_us() -> int:
    """Return monotonic timestamp in integer microseconds derived from QPC."""
    ticks = qpc_ticks()
    return (ticks * 1_000_000) // _QPC_FREQ


def sleep_until_us(target_us: int) -> int:
    """Sleep until target_us (QPC microseconds) using coarse sleep + fine spin.

    Returns the actual qpc_us() upon wakeup.
    """
    while True:
        now = qpc_us()
        remaining = target_us - now
        if remaining <= 0:
            return now
        if remaining > 2_000:
            time.sleep((remaining - 1_200) / 1_000_000.0)
        elif remaining > 250:
            time.sleep(0)
