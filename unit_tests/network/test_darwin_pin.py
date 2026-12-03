"""macOS socket option uses a host-endian uint32 and borrowed descriptors stay open."""
import os
import socket
import struct
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from network import unicast_pin


class TestDarwinPin(unittest.TestCase):
    def test_host_byte_order_and_readback(self):
        with patch.object(unicast_pin.sys, "platform", "darwin"), patch.object(socket, "fromfd") as dup:
            sock = dup.return_value.__enter__.return_value
            sock.getsockopt.return_value = struct.pack("=I", 257)
            info = unicast_pin.pin_socket_to_interface(20, 257)
            sock.setsockopt.assert_called_once_with(socket.IPPROTO_IP, 25, struct.pack("=I", 257))
            self.assertEqual(info["verified_if_index"], 257)
            sock.getsockopt.return_value = struct.pack("=I", 1)
            with self.assertRaisesRegex(OSError, "mismatch"):
                unicast_pin.pin_socket_to_interface(20, 257)

    def test_darwin_route_parsing_and_scope_mismatch(self):
        route_out = "   route to: 10.20.0.1\n  interface: en0\n    gateway: 10.1.0.1\n"
        with (
            patch.object(unicast_pin.sys, "platform", "darwin"),
            patch.object(socket, "if_indextoname", return_value="en0"),
            patch.object(socket, "if_nametoindex", return_value=7),
            patch.object(unicast_pin.subprocess, "run") as run_mock,
            patch.object(unicast_pin, "pin_socket_to_interface"),
            patch.object(socket, "socket") as sock_cls,
        ):
            run_mock.return_value.stdout = route_out
            probe = sock_cls.return_value.__enter__.return_value
            probe.getsockname.return_value = ("10.1.2.3", 54321)
            res = unicast_pin.get_best_route_ipv4("10.20.0.1", if_index=7)
            self.assertEqual(
                res,
                {"status": 0, "if_index": 7, "src_ip": "10.1.2.3", "next_hop": "10.1.0.1", "metric": 0},
            )
            # Mismatched interface index must return status=1
            res_mismatch = unicast_pin.get_best_route_ipv4("10.20.0.1", if_index=9)
            self.assertEqual(res_mismatch["status"], 1)
            # On-link macOS routes print gateway: link#N, which must normalize to empty next_hop
            run_mock.return_value.stdout = "   route to: 10.1.2.99\n  interface: en0\n    gateway: link#7\n"
            res_onlink = unicast_pin.get_best_route_ipv4("10.1.2.99", if_index=7)
            self.assertEqual(res_onlink["status"], 0)
            self.assertEqual(res_onlink["next_hop"], "")

    @unittest.skipUnless(sys.platform == "darwin", "requires macOS IP_BOUND_IF and the lo0 interface")
    def test_udp_loopback_and_borrowed_fd(self):
        index = socket.if_nametoindex("lo0")
        sock, info = unicast_pin.create_pinned_udp_socket(index, "127.0.0.1")
        with sock:
            self.assertEqual(info["verified_if_index"], index)
            unicast_pin.pin_socket_to_interface(sock.fileno(), index)
            os.fstat(sock.fileno())
            sock.settimeout(2)
            sock.sendto(b"darwin", sock.getsockname())
            self.assertEqual(sock.recv(32), b"darwin")
