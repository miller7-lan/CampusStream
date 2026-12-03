"""Tests for pure-ctypes Win32 + DXGI display enumeration (F1.1)."""

from __future__ import annotations

import pytest

from display_win32 import get_display_by_id, list_displays


def test_list_displays_active_primary() -> None:
    displays = list_displays(include_detached=False)
    assert len(displays) >= 1

    primary = next((d for d in displays if d["isPrimary"]), None)
    assert primary is not None
    assert primary["id"].startswith(r"\\.\DISPLAY")
    assert primary["attached"] is True
    assert primary["rect"]["width"] >= 640
    assert primary["rect"]["height"] >= 480
    assert primary["workRect"]["width"] <= primary["rect"]["width"]
    assert primary["dpi"] >= 96
    assert primary["scale"] >= 1.0
    assert primary["hz"] > 0
    assert primary["hzExact"] > 0
    assert len(primary["adapterName"]) > 0
    assert primary["dxgiAdapterIdx"] == 0
    assert primary["ddagrabOutputIdx"] == 0


def test_get_display_by_id_default_and_unknown() -> None:
    primary = get_display_by_id(None)
    assert primary["id"].startswith(r"\\.\DISPLAY")
    same = get_display_by_id(primary["id"])
    assert same["id"] == primary["id"]

    with pytest.raises(KeyError):
        get_display_by_id(r"\\.\DISPLAY999")
