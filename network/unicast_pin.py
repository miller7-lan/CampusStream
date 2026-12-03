"""IPv4 egress pinning and route diagnostics for Windows and macOS."""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import json
import os
import re
import socket
import struct
import subprocess
import sys
from typing import Any

IP_UNICAST_IF = 31
IP_BOUND_IF = 25  # Darwin <netinet/in.h>, not exposed by all supported Pythons.
IPPROTO_IP = 0
AF_INET = 2

_ws2_32 = None
_iphlpapi = None


def _get_ws2_32():
    global _ws2_32
    if _ws2_32 is None:
        if sys.platform != "win32":
            raise OSError("ws2_32 IP_UNICAST_IF pinning is only supported on Windows")
        dll = ctypes.WinDLL("ws2_32", use_last_error=True)
        dll.setsockopt.argtypes = [
            ctypes.c_uint64,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_void_p,
            ctypes.c_int,
        ]
        dll.setsockopt.restype = ctypes.c_int
        dll.getsockopt.argtypes = [
            ctypes.c_uint64,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_int),
        ]
        dll.getsockopt.restype = ctypes.c_int
        dll.WSAGetLastError.argtypes = []
        dll.WSAGetLastError.restype = ctypes.c_int
        _ws2_32 = dll
    return _ws2_32


def _get_iphlpapi():
    global _iphlpapi
    if _iphlpapi is None:
        if sys.platform != "win32":
            raise OSError("iphlpapi GetBestRoute2 is only supported on Windows")
        dll = ctypes.WinDLL("iphlpapi", use_last_error=True)
        dll.GetBestRoute2.argtypes = [
            ctypes.c_void_p,  # InterfaceLuid
            ctypes.c_uint32,  # InterfaceIndex
            ctypes.c_void_p,  # SourceAddress
            ctypes.c_void_p,  # DestinationAddress
            ctypes.c_uint32,  # AddressSortOptions
            ctypes.c_void_p,  # BestRoute (MIB_IPFORWARD_ROW2, 104 bytes)
            ctypes.c_void_p,  # BestSourceAddress (SOCKADDR_INET, 28 bytes)
        ]
        dll.GetBestRoute2.restype = ctypes.c_uint32
        _iphlpapi = dll
    return _iphlpapi


def _extract_fd(sock_or_fd: socket.socket | int) -> int:
    if isinstance(sock_or_fd, socket.socket):
        return sock_or_fd.fileno()
    if isinstance(sock_or_fd, int):
        return sock_or_fd
    raise TypeError("sock_or_fd must be a socket.socket or integer socket handle")


def pin_socket_to_interface(
    sock_or_fd: socket.socket | int,
    if_index: int,
    local_ipv4: str | None = None,
    port: int = 0,
    bind_socket: bool = True,
) -> dict[str, Any]:
    """Pin a Winsock IPv4 socket to `if_index` via IP_UNICAST_IF (31, network byte order)
    and verify via getsockopt (host byte order), optionally binding `local_ipv4`."""
    if isinstance(if_index, bool) or not isinstance(if_index, int) or if_index <= 0 or if_index > 0xFFFFFFFF:
        raise ValueError(f"if_index must be a positive 32-bit integer, got {if_index!r}")

    fd = _extract_fd(sock_or_fd)
    if sys.platform == "darwin":
        # Duplicate borrowed descriptors so failures never close the caller's socket.
        with socket.fromfd(fd, socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.setsockopt(socket.IPPROTO_IP, IP_BOUND_IF, struct.pack("=I", if_index))
            verified, = struct.unpack("=I", sock.getsockopt(socket.IPPROTO_IP, IP_BOUND_IF, 4))
            if verified != if_index:
                raise OSError(f"IP_BOUND_IF mismatch: expected {if_index}, got {verified}")
            if bind_socket and local_ipv4 is not None and isinstance(sock_or_fd, socket.socket):
                sock.bind((local_ipv4, port))
                local_ipv4, port = sock.getsockname()[:2]
        return {"ok": True, "ip_bound_if": IP_BOUND_IF, "if_index": if_index,
                "verified_if_index": verified, "local_ipv4": local_ipv4, "local_port": port}
    ws2 = _get_ws2_32()

    # IP_UNICAST_IF expects network byte order in setsockopt
    net_if_index = ctypes.c_uint32(socket.htonl(if_index))
    rc = ws2.setsockopt(
        ctypes.c_uint64(fd),
        IPPROTO_IP,
        IP_UNICAST_IF,
        ctypes.byref(net_if_index),
        ctypes.sizeof(net_if_index),
    )
    if rc != 0:
        wsa_err = ws2.WSAGetLastError()
        raise OSError(wsa_err, f"setsockopt(IP_UNICAST_IF=31, ifIndex={if_index}) failed (WSA {wsa_err})")

    # getsockopt(IP_UNICAST_IF) returns host byte order on Windows
    got_val = ctypes.c_uint32(0)
    opt_len = ctypes.c_int(ctypes.sizeof(got_val))
    grc = ws2.getsockopt(
        ctypes.c_uint64(fd),
        IPPROTO_IP,
        IP_UNICAST_IF,
        ctypes.byref(got_val),
        ctypes.byref(opt_len),
    )
    if grc != 0:
        wsa_err = ws2.WSAGetLastError()
        raise OSError(wsa_err, f"getsockopt(IP_UNICAST_IF=31) failed (WSA {wsa_err})")

    if got_val.value != if_index:
        raise OSError(
            f"IP_UNICAST_IF verification mismatch: expected {if_index}, getsockopt returned {got_val.value}"
        )

    bound_ip = local_ipv4
    bound_port = port
    if bind_socket and local_ipv4 is not None and isinstance(sock_or_fd, socket.socket):
        sock_or_fd.bind((local_ipv4, port))
        bound_ip, bound_port = sock_or_fd.getsockname()[:2]

    return {
        "ok": True,
        "ip_unicast_if": IP_UNICAST_IF,
        "if_index": if_index,
        "verified_if_index": int(got_val.value),
        "local_ipv4": bound_ip,
        "local_port": bound_port,
    }


def create_pinned_udp_socket(
    if_index: int,
    local_ipv4: str,
    port: int = 0,
    reuse_addr: bool = False,
) -> tuple[socket.socket, dict[str, Any]]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    try:
        if reuse_addr:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        info = pin_socket_to_interface(sock, if_index, local_ipv4=local_ipv4, port=port, bind_socket=True)
        return sock, info
    except Exception:
        sock.close()
        raise


def create_pinned_tcp_socket(
    if_index: int,
    local_ipv4: str,
    port: int = 0,
    reuse_addr: bool = False,
    nodelay: bool = True,
) -> tuple[socket.socket, dict[str, Any]]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP)
    try:
        if reuse_addr:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        if nodelay:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        info = pin_socket_to_interface(sock, if_index, local_ipv4=local_ipv4, port=port, bind_socket=True)
        return sock, info
    except Exception:
        sock.close()
        raise


def _pack_sockaddr_inet_ipv4(ipv4: str) -> ctypes.Array[ctypes.c_char]:
    buf = ctypes.create_string_buffer(28)
    # sockaddr_in: sin_family (u16=2), sin_port (u16=0), sin_addr (4 bytes)
    struct.pack_into("<HH", buf, 0, AF_INET, 0)
    buf[4:8] = socket.inet_aton(ipv4)
    return buf


def _unpack_sockaddr_inet_ipv4(raw_bytes: bytes) -> str:
    family = struct.unpack_from("<H", raw_bytes, 0)[0]
    if family != AF_INET:
        return ""
    return socket.inet_ntoa(raw_bytes[4:8])


def get_best_route_ipv4(dest_ipv4: str, if_index: int = 0) -> dict[str, Any]:
    """Query Windows GetBestRoute2 for `dest_ipv4`, optionally pinned to `if_index`."""
    if sys.platform == "darwin":
        socket.inet_pton(socket.AF_INET, dest_ipv4)
        failure = {"status": 1, "if_index": 0, "src_ip": "", "next_hop": "", "metric": 0}
        try:
            scope = ["-ifscope", socket.if_indextoname(if_index)] if if_index else []
            result = subprocess.run(
                ["/sbin/route", "-n", "get", "-inet", *scope, dest_ipv4],
                capture_output=True, text=True, timeout=2, check=True,
            )
            interface = re.search(r"^\s*interface:\s*(\S+)", result.stdout, re.MULTILINE)
            if not interface:
                return failure
            actual_index = socket.if_nametoindex(interface.group(1))
            if if_index and actual_index != if_index:
                return failure
            gateway = re.search(r"^\s*gateway:\s*(\S+)", result.stdout, re.MULTILINE)
            next_hop = ""
            if gateway:
                cand = gateway.group(1)
                try:
                    socket.inet_pton(socket.AF_INET, cand)
                    next_hop = cand
                except OSError:
                    next_hop = ""
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
                if if_index:
                    pin_socket_to_interface(probe, if_index, bind_socket=False)
                probe.connect((dest_ipv4, 9))
                src = probe.getsockname()[0]
            return {"status": 0, "if_index": actual_index, "src_ip": src,
                    "next_hop": next_hop, "metric": 0}
        except (OSError, subprocess.SubprocessError):
            return failure
    iphlpapi = _get_iphlpapi()
    dst_buf = _pack_sockaddr_inet_ipv4(dest_ipv4)
    best_row = ctypes.create_string_buffer(104)  # sizeof(MIB_IPFORWARD_ROW2) == 104
    best_src = ctypes.create_string_buffer(28)   # sizeof(SOCKADDR_INET) == 28

    status = iphlpapi.GetBestRoute2(
        None,
        ctypes.c_uint32(if_index),
        None,
        dst_buf,
        ctypes.c_uint32(0),
        best_row,
        best_src,
    )
    if status != 0:
        return {
            "status": int(status),
            "if_index": 0,
            "src_ip": "",
            "next_hop": "",
            "metric": 0,
        }

    row_raw = best_row.raw
    # Verified offsets on Windows x64: InterfaceIndex=8, NextHop=44, Metric=84
    out_if_index = struct.unpack_from("<I", row_raw, 8)[0]
    next_hop = _unpack_sockaddr_inet_ipv4(row_raw[44:72])
    metric = struct.unpack_from("<I", row_raw, 84)[0]
    src_ip = _unpack_sockaddr_inet_ipv4(best_src.raw)

    return {
        "status": 0,
        "if_index": int(out_if_index),
        "src_ip": src_ip,
        "next_hop": next_hop,
        "metric": int(metric),
    }


def diagnose_public_firewall(
    ports: list[int] | None = None,
    exe_paths: list[str] | None = None,
) -> dict[str, Any]:
    """Read-only Windows Defender Firewall Public profile inspection via COM HNetCfg.FwPolicy2."""
    ports = list(ports or [48443, 48444])
    exe_paths = [os.path.normpath(p).lower() for p in (exe_paths or [sys.executable])]
    if sys.platform != "win32":
        return {
            "supported": False,
            "public_profile_active": False,
            "firewall_enabled": False,
            "default_inbound_action": "unknown",
            "matched_rules": [],
            "missing_ports": ports,
            "missing_exe_paths": exe_paths,
            "remediation_hint": None,
        }

    ps_script = r"""
$fw = New-Object -ComObject HNetCfg.FwPolicy2
$cur = [int]$fw.CurrentProfileTypes
$pubEnabled = [bool]$fw.FirewallEnabled(4)
$defIn = [int]$fw.DefaultInboundAction(4)
$rulesOut = @()
foreach ($r in $fw.Rules) {
  if ($r.Enabled -and $r.Direction -eq 1 -and $r.Action -eq 1 -and (($r.Profiles -band 4) -ne 0 -or $r.Profiles -eq 0x7fffffff)) {
    $rulesOut += [pscustomobject]@{
      name = [string]$r.Name
      app = [string]$r.ApplicationName
      ports = [string]$r.LocalPorts
    }
  }
}
[pscustomobject]@{
  currentProfiles = $cur
  publicProfileActive = (($cur -band 4) -ne 0)
  firewallEnabled = $pubEnabled
  defaultInboundAction = $(if ($defIn -eq 1) { 'allow' } else { 'block' })
  rules = $rulesOut
} | ConvertTo-Json -Compress -Depth 4
"""
    proc = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_script],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        return {
            "supported": False,
            "error": proc.stderr.strip() or f"powershell exited {proc.returncode}",
            "public_profile_active": False,
            "firewall_enabled": False,
            "default_inbound_action": "unknown",
            "matched_rules": [],
            "missing_ports": ports,
            "missing_exe_paths": exe_paths,
            "remediation_hint": None,
        }

    data = json.loads(proc.stdout)
    rules = data.get("rules") or []
    if isinstance(rules, dict):
        rules = [rules]

    def _port_matches(local_ports: str, target: int) -> bool:
        if not local_ports:
            return False
        if local_ports.strip() == "*":
            return True
        target_s = str(target)
        for tok in local_ports.split(","):
            t = tok.strip()
            if t == "*" or t == target_s:
                return True
            if "-" in t:
                lo_s, _, hi_s = t.partition("-")
                if lo_s.isdigit() and hi_s.isdigit() and int(lo_s) <= target <= int(hi_s):
                    return True
        return False

    port_ok = [False] * len(ports)
    exe_ok = [False] * len(exe_paths)
    matched_rules: list[str] = []

    for rule in rules:
        app = os.path.normpath(rule.get("app") or "").lower() if rule.get("app") else ""
        lports = rule.get("ports") or ""
        name = rule.get("name") or ""
        exe_hit = False
        for i, ep in enumerate(exe_paths):
            if app and app == ep:
                exe_ok[i] = True
                exe_hit = True
        rule_applies = (not app) or exe_hit
        port_hit = False
        if rule_applies:
            for i, p in enumerate(ports):
                if _port_matches(lports, p) or (exe_hit and not lports):
                    port_ok[i] = True
                    port_hit = True
        if (exe_hit or port_hit) and name:
            matched_rules.append(name)

    missing_ports = [p for i, p in enumerate(ports) if not port_ok[i]]
    missing_exes = [e for i, e in enumerate(exe_paths) if not exe_ok[i]]
    needs_rule = (
        bool(data.get("publicProfileActive"))
        and bool(data.get("firewallEnabled"))
        and data.get("defaultInboundAction") == "block"
        and (bool(missing_ports) or bool(missing_exes))
    )

    return {
        "supported": True,
        "current_profiles": int(data.get("currentProfiles", 0)),
        "public_profile_active": bool(data.get("publicProfileActive")),
        "firewall_enabled": bool(data.get("firewallEnabled")),
        "default_inbound_action": data.get("defaultInboundAction", "block"),
        "matched_rules": matched_rules,
        "missing_ports": missing_ports,
        "missing_exe_paths": missing_exes,
        "remediation_hint": (
            f"Run elevated once to allow inbound TCP/UDP ports {missing_ports} on Public profile"
            if needs_rule
            else None
        ),
    }
