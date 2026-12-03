"""Tier-5 adversarial unit tests for network/unicast_pin.py."""

from __future__ import annotations

from pathlib import Path
import sys

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
NETWORK_DIR = str(REPO_ROOT / "network")
if NETWORK_DIR not in sys.path:
    sys.path.insert(0, NETWORK_DIR)

import unicast_pin  # noqa: E402


def test_pin_socket_rejects_boolean_if_index() -> None:
    with pytest.raises(ValueError):
        unicast_pin.pin_socket_to_interface(0, True, "127.0.0.1")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        unicast_pin.pin_socket_to_interface(0, False, "127.0.0.1")  # type: ignore[arg-type]


def test_pin_socket_rejects_non_positive_and_overflow_if_index() -> None:
    for bad in (0, -1, "1", None, 2**32):
        with pytest.raises(ValueError):
            unicast_pin.pin_socket_to_interface(0, bad, "127.0.0.1")  # type: ignore[arg-type]
