"""Tests for Win32 x64 SendInput structs, coordinate math, watchdog, UIPI, and Tier-B HWND (F1.8, F1.9)."""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import os
import threading
import time

import psutil
import pytest

from input_win32 import (
    INPUT,
    INPUT_KEYBOARD,
    INPUT_MOUSE,
    KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY,
    KEYEVENTF_KEYUP,
    KEYEVENTF_SCANCODE,
    KEYEVENTF_UNICODE,
    MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_HWHEEL,
    MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MOVE,
    MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL,
    MOUSEINPUT,
    InputInjector,
    get_input_desktop_name,
    get_thread_desktop_name,
    is_pid_elevated,
    normalize_abs_coords,
)


def test_tier_a_x64_input_struct_layout() -> None:
    assert ctypes.sizeof(ctypes.c_void_p) == 8
    assert ctypes.sizeof(INPUT) == 40
    assert INPUT.DUMMYUNIONNAME.offset == 8
    assert ctypes.sizeof(MOUSEINPUT) == 32
    assert ctypes.sizeof(KEYBDINPUT) == 24
    # Calling SendInput(0, None, 40) must return 0 cleanly without error
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    assert user32.SendInput(0, None, ctypes.sizeof(INPUT)) == 0


def test_tier_a_virtual_desktop_negative_origin_normalization() -> None:
    # Single display
    assert normalize_abs_coords(
        0.0, 0.0, {"x": 0, "y": 0, "width": 2560, "height": 1440}, {"x": 0, "y": 0, "width": 2560, "height": 1440}
    ) == (0, 0)
    assert normalize_abs_coords(
        1.0, 1.0, {"x": 0, "y": 0, "width": 2560, "height": 1440}, {"x": 0, "y": 0, "width": 2560, "height": 1440}
    ) == (65535, 65535)

    # Multi-monitor with secondary 1920x1080 monitor at negative X (-1920, 0)
    # Virtual screen: x=-1920, y=0, width=4480 (1920+2560), height=1440
    v_rect = {"x": -1920, "y": 0, "width": 4480, "height": 1440}
    sec_rect = {"x": -1920, "y": 0, "width": 1920, "height": 1080}
    pri_rect = {"x": 0, "y": 0, "width": 2560, "height": 1440}

    assert normalize_abs_coords(0.0, 0.0, sec_rect, v_rect) == (0, 0)
    ax, ay = normalize_abs_coords(0.0, 0.0, pri_rect, v_rect)
    # px = 0 -> (0 - (-1920)) / 4479 * 65535 ~= 28093
    assert 28080 <= ax <= 28110 and ay == 0


def test_tier_a_spy_mouse_keyboard_extended_unicode_and_watchdog() -> None:
    recorded: list[INPUT] = []
    statuses: list[tuple[str, dict]] = []

    def fake_send(inputs: list[INPUT]) -> tuple[int, int]:
        recorded.extend(inputs)
        return len(inputs), 0

    inj = InputInjector(
        target_rect_provider=lambda: {"x": 0, "y": 0, "width": 2560, "height": 1440},
        virtual_rect_provider=lambda: {"x": 0, "y": 0, "width": 2560, "height": 1440},
        send_input_fn=fake_send,
        status_callback=lambda t, d: statuses.append((t, d)),
        watchdog_timeout_s=0.15,
        watchdog_poll_s=0.03,
    )

    # Relative mouse + wheel/hwheel signed DWORD
    inj.inject_mouse({"mode": "rel", "dx": -15, "dy": 22, "wheelY": -120, "wheelX": 120})
    rel_moves = [x.DUMMYUNIONNAME.mi for x in recorded if x.type == INPUT_MOUSE]
    assert rel_moves[0].dx == -15 and rel_moves[0].dy == 22 and rel_moves[0].dwFlags == MOUSEEVENTF_MOVE
    assert rel_moves[1].dwFlags == MOUSEEVENTF_WHEEL and rel_moves[1].mouseData == (0xFFFFFFFF & -120)
    assert rel_moves[2].dwFlags == MOUSEEVENTF_HWHEEL and rel_moves[2].mouseData == 120

    recorded.clear()
    # VK_UP (0x26) MUST include KEYEVENTF_EXTENDEDKEY via EXTENDED_VKS
    inj.inject_key({"vk": 0x26, "down": True})
    ki = recorded[0].DUMMYUNIONNAME.ki
    assert ki.dwFlags == (KEYEVENTF_SCANCODE | KEYEVENTF_EXTENDEDKEY)
    assert ki.wScan == 0x48
    inj.inject_key({"vk": 0x26, "down": False})

    recorded.clear()
    # UTF-16LE surrogate pairs ("测🚀") -> 1 BMP + 2 surrogate units = 3 chars * 2 (down+up) = 6 INPUTs
    inj.inject_key({"textUtf8": "测🚀"})
    assert len(recorded) == 6
    assert all(x.DUMMYUNIONNAME.ki.dwFlags & KEYEVENTF_UNICODE for x in recorded)

    recorded.clear()
    # Watchdog: hold Left Shift (0x2A), 'A' (0x1E), and Left Mouse Button; wait > 0.15s for auto-release
    inj.start_watchdog()
    try:
        inj.inject_key({"scancode": 0x2A, "down": True})
        inj.inject_key({"scancode": 0x1E, "down": True})
        inj.inject_mouse({"mode": "abs", "xNorm": 0.5, "yNorm": 0.5, "buttons": 1})
        recorded.clear()
        time.sleep(0.32)
    finally:
        inj.stop_watchdog(release_held=True)

    assert inj.held_key_count == 0
    assert inj.held_mouse_mask == 0
    assert any(t == "INPUT_WATCHDOG_RELEASED" and d["totalReleased"] == 3 for t, d in statuses)
    # Verify non-modifier ('A'=0x1E) released BEFORE modifier (LShift=0x2A), plus MOUSEEVENTF_LEFTUP
    kb_ups = [x.DUMMYUNIONNAME.ki.wScan for x in recorded if x.type == INPUT_KEYBOARD]
    assert kb_ups == [0x1E, 0x2A]
    m_ups = [x.DUMMYUNIONNAME.mi.dwFlags for x in recorded if x.type == INPUT_MOUSE]
    assert MOUSEEVENTF_LEFTUP in m_ups


def test_tier_a_real_uipi_pid_elevation_probe() -> None:
    self_elev, self_denied, err = is_pid_elevated(os.getpid())
    assert err == 0 and self_denied is False
    assert isinstance(self_elev, bool)

    exp_pid = next((p.pid for p in psutil.process_iter(["name"]) if (p.info["name"] or "").lower() == "explorer.exe"), None)
    if exp_pid is not None:
        elev, denied, _ = is_pid_elevated(exp_pid)
        assert elev is False and denied is False

    # PID 4 (System) is protected -> ERROR_ACCESS_DENIED (5) -> denied=True
    sys_elev, sys_denied, sys_err = is_pid_elevated(4)
    assert sys_elev is False and sys_denied is True and sys_err == 5


def test_tier_b_isolated_tkinter_live_sendinput() -> None:
    t_desk = get_thread_desktop_name()
    in_desk, err = get_input_desktop_name()
    if t_desk != "Default" or in_desk != "Default" or err != 0:
        pytest.skip(
            f"Requires active Default desktop (current thread_desktop={t_desk}, input_desktop={in_desk}, err={err})"
        )

    import tkinter as tk

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    orig_pt = wintypes.POINT()
    user32.GetCursorPos(ctypes.byref(orig_pt))
    orig_fg = user32.GetForegroundWindow()

    events: list[tuple[str, str]] = []
    root = tk.Tk()
    root.title("CampusStream Tier-B SendInput Isolation")
    root.geometry("360x220+100+100")
    root.attributes("-topmost", True)
    txt = tk.Text(root, width=40, height=10)
    txt.pack(fill="both", expand=True)

    txt.bind("<ButtonPress-1>", lambda e: events.append(("click", f"{e.x},{e.y}")))
    txt.bind("<MouseWheel>", lambda e: events.append(("wheel", str(e.delta))))
    txt.bind("<KeyPress>", lambda e: events.append(("key", e.char or e.keysym)))

    inj = InputInjector(watchdog_timeout_s=0.25, watchdog_poll_s=0.05)
    try:
        root.update()
        hwnd = int(root.winfo_id())
        root.focus_force()
        txt.focus_set()
        user32.SetForegroundWindow(hwnd)
        root.update()
        time.sleep(0.15)
        root.update()

        if user32.GetForegroundWindow() != int(user32.GetAncestor(hwnd, 2) or hwnd):
            pytest.skip("Focus lock prevented isolated tkinter window from taking foreground")

        cx = root.winfo_rootx() + root.winfo_width() // 2
        cy = root.winfo_rooty() + root.winfo_height() // 2
        sw = user32.GetSystemMetrics(78)
        sh = user32.GetSystemMetrics(79)
        inj.inject_mouse({"mode": "abs", "xNorm": cx / sw, "yNorm": cy / sh, "buttons": 1})
        inj.inject_mouse({"mode": "abs", "xNorm": cx / sw, "yNorm": cy / sh, "buttons": 0, "wheelY": -120})
        inj.inject_key({"scancode": 0x1E, "down": True})
        inj.inject_key({"scancode": 0x1E, "down": False})
        inj.inject_key({"textUtf8": "测"})

        for _ in range(15):
            root.update()
            time.sleep(0.02)

        assert any(k == "click" for k, _ in events)
        assert any(k == "wheel" for k, _ in events)
        assert any(k == "key" and v == "a" for k, v in events)
        assert any(k == "key" and v == "测" for k, v in events)
    finally:
        inj.stop_watchdog(release_held=True)
        try:
            root.destroy()
        except Exception:
            pass
        user32.SetCursorPos(orig_pt.x, orig_pt.y)
        if orig_fg:
            user32.SetForegroundWindow(orig_fg)
