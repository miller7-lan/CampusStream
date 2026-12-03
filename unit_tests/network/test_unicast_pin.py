"""Unit tests for network/unicast_pin.py (Winsock IP_UNICAST_IF=31 & GetBestRoute2)."""

from __future__ import annotations

import os
import socket
import sys
import unittest

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from network.unicast_pin import (  # noqa: E402
    IP_UNICAST_IF,
    create_pinned_tcp_socket,
    create_pinned_udp_socket,
    diagnose_public_firewall,
    get_best_route_ipv4,
    pin_socket_to_interface,
)


@unittest.skipUnless(sys.platform == "win32", "requires Winsock, GetBestRoute2 and Windows Firewall")
class TestUnicastPinPython(unittest.TestCase):
    def test_ip_unicast_if_constant_is_31(self) -> None:
        self.assertEqual(IP_UNICAST_IF, 31)

    def test_udp_pin_and_loopback_roundtrip(self) -> None:
        rx, rx_info = create_pinned_udp_socket(1, "127.0.0.1", 0)
        tx, tx_info = create_pinned_udp_socket(1, "127.0.0.1", 0)
        try:
            self.assertEqual(rx_info["verified_if_index"], 1)
            self.assertEqual(tx_info["verified_if_index"], 1)
            rx.settimeout(2.0)
            tx.sendto(b"PY_PINNED_UDP_OK", ("127.0.0.1", rx_info["local_port"]))
            data, addr = rx.recvfrom(1024)
            self.assertEqual(data, b"PY_PINNED_UDP_OK")
            self.assertEqual(addr[0], "127.0.0.1")
            self.assertEqual(addr[1], tx_info["local_port"])
        finally:
            rx.close()
            tx.close()

    def test_tcp_pin_and_loopback_roundtrip(self) -> None:
        srv, srv_info = create_pinned_tcp_socket(1, "127.0.0.1", 0)
        cli, cli_info = create_pinned_tcp_socket(1, "127.0.0.1", 0)
        conn = None
        try:
            self.assertEqual(srv_info["verified_if_index"], 1)
            self.assertEqual(cli_info["verified_if_index"], 1)
            srv.listen(1)
            srv.settimeout(2.0)
            cli.settimeout(2.0)
            cli.connect(("127.0.0.1", srv_info["local_port"]))
            conn, _ = srv.accept()
            cli.sendall(b"PY_TCP_PIN")
            self.assertEqual(conn.recv(64), b"PY_TCP_PIN")
        finally:
            if conn:
                conn.close()
            cli.close()
            srv.close()

    def test_invalid_if_index_raises(self) -> None:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            with self.assertRaises(ValueError):
                pin_socket_to_interface(s, 0)
        finally:
            s.close()

    def test_get_best_route_bypasses_meta_when_pinned(self) -> None:
        # Loopback pinned route
        lb = get_best_route_ipv4("127.0.0.1", 1)
        self.assertEqual(lb["status"], 0)
        self.assertEqual(lb["if_index"], 1)

        # If physical NICs (e.g. 8 or 9) are present on this host, verify cross-subnet route
        unpinned = get_best_route_ipv4("10.21.40.10", 0)
        self.assertEqual(unpinned["status"], 0)
        if unpinned["src_ip"].startswith("198.18."):
            # Verify pinning to an active 10.21.x.x physical adapter resolves off Meta TUN
            pinned = get_best_route_ipv4("10.21.40.10", 8)
            if pinned["status"] == 0 and pinned["src_ip"].startswith("10.21."):
                self.assertEqual(pinned["if_index"], 8)
                self.assertFalse(pinned["next_hop"].startswith("198.18."))

    def test_diagnose_public_firewall_schema(self) -> None:
        fw = diagnose_public_firewall(ports=[48443, 48444])
        self.assertTrue(fw["supported"])
        self.assertIn(fw["default_inbound_action"], ("allow", "block"))
        self.assertIsInstance(fw["missing_ports"], list)
        self.assertIsInstance(fw["missing_exe_paths"], list)


if __name__ == "__main__":
    unittest.main()
