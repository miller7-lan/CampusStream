"""Tests for Win32 CF_UNICODETEXT clipboard reader/writer & 1 MiB enforcement (F1.11a)."""

from __future__ import annotations

import threading
import pytest

import clipboard_win32
from clipboard_win32 import (
    MAX_CLIPBOARD_BYTES,
    ClipboardError,
    get_clipboard,
    get_clipboard_state,
    set_clipboard,
)

_CLIPBOARD_TEST_LOCK = threading.Lock()


def test_clipboard_1mib_utf8_cap_enforced() -> None:
    oversized = "a" * (MAX_CLIPBOARD_BYTES + 1)
    with pytest.raises(ClipboardError) as exc_info:
        set_clipboard(oversized)
    assert exc_info.value.code == "ERR_CLIPBOARD_TOO_LARGE"

    # Multi-byte UTF-8 boundary: 350,000 CJK chars = 1,050,000 bytes > 1 MiB
    cjk_over = "测" * 350_000
    with pytest.raises(ClipboardError) as exc_info2:
        set_clipboard(cjk_over)
    assert exc_info2.value.code == "ERR_CLIPBOARD_TOO_LARGE"


def test_clipboard_retry_on_access_denied(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = {"n": 0}

    def fake_open(_hwnd):
        calls["n"] += 1
        return calls["n"] >= 3

    monkeypatch.setattr(clipboard_win32._user32, "OpenClipboard", fake_open)
    clipboard_win32._open_clipboard_with_retry(attempts=5)
    assert calls["n"] == 3

    monkeypatch.setattr(clipboard_win32._user32, "OpenClipboard", lambda _h: False)
    with pytest.raises(ClipboardError) as exc_info:
        clipboard_win32._open_clipboard_with_retry(attempts=2)
    assert exc_info.value.code == "ERR_CLIPBOARD_LOCKED"


def test_clipboard_non_destructive_live_roundtrip() -> None:
    with _CLIPBOARD_TEST_LOCK:
        state = get_clipboard_state()
        if state["formatCount"] > 0 and not state["hasUnicodeText"]:
            pytest.skip(
                "Active clipboard holds non-text format (e.g. image/file); skipping live mutation to avoid wiping user data"
            )

        orig = get_clipboard()
        try:
            payload = "CampusStream 剪贴板测试 🚀 12345"
            w_res = set_clipboard(payload)
            assert w_res["ok"] is True
            assert w_res["byteLength"] == len(payload.encode("utf-8"))

            r_res = get_clipboard()
            assert r_res["available"] is True
            assert r_res["text"] == payload
        finally:
            if orig["available"]:
                set_clipboard(orig["text"])
            else:
                set_clipboard("")
