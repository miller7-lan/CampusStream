# Campus Network Architecture, Multi-NIC Routing & Isolation Guide

> **Milestone**: M5 (`F1.13`, `F2.1–F2.4`) | **Constraint**: Strictly Local-Only Network Detection

## 1. Observed Campus Network Topology

Verified on `LAPTOP-ACTJM6T3` (`Windows 11 Home China 10.0.26200`) using `node network/nic_classifier.js --json --include-rejected` (strictly offline Win32 `GetAdaptersAddresses` + `GetIfEntry2` + `GetIpForwardTable2` inspection):

| `ifIndex` | Interface Name | Adapter Description | IPv4 / Prefix | Gateway | Link Speed | Classification |
|---:|---|---|---|---|---:|---|
| `8` | `以太网` | `Realtek PCIe GbE Family Controller` | `10.21.35.181/24` | `10.21.35.254` | `100 Mbps` | **ACCEPTED** (`ethernet`, `priorityScore=1265`) |
| `9` | `WLAN 4` | `Intel(R) Wi-Fi 6E AX211 160MHz` | `10.21.161.63/21` | `10.21.167.254` | `29–229 Mbps` (dynamic 802.11 PHY) | **ACCEPTED** (`wifi`, `priorityScore=969`) |
| `63` | `Meta` | `Meta Tunnel` | `198.18.0.1/30` | `198.18.0.2` (metric `0` `0.0.0.0/0`) | — | **REJECTED** (`META_TUN_CIDR` `198.18.0.0/15`) |
| `26` | `本地连接` | `Sangfor aTrust VNIC` | `169.254.72.2` | — | — | **REJECTED** (`DISCONNECTED` / `VIRTUAL_ADAPTER` via `atrust\|sangfor` metadata) |
| `11` | `本地连接* 1` | `Microsoft Wi-Fi Direct Virtual Adapter` | `169.254.154.60` | — | — | **REJECTED** (`DISCONNECTED` / `APIPA_CIDR` / `VIRTUAL_ADAPTER`) |
| `16` | `本地连接* 2` | `Microsoft Wi-Fi Direct Virtual Adapter #2` | `169.254.209.153` | — | — | **REJECTED** (`DISCONNECTED` / `APIPA_CIDR` / `VIRTUAL_ADAPTER`) |
| `21` | `蓝牙网络连接 3` | `Bluetooth Device (Personal Area Network) #3` | `169.254.179.231` | — | — | **REJECTED** (`DISCONNECTED` / `VIRTUAL_ADAPTER`) |
| `1` | `Loopback Pseudo-Interface 1` | `Software Loopback Interface` | `127.0.0.1/8` | — | — | **REJECTED** (`LOOPBACK` unless `--allow-loopback`) |

- **No Public IPv6**: `IPv6Address` is empty across campus interfaces; all discovery and media transport operate over IPv4.
- **Cross-Subnet Separation**: Wired Ethernet (`10.21.35.0/24`) and Wi-Fi (`10.21.160.0/21`) sit on distinct campus VLANs routed through campus gateways (`10.21.35.254` / `10.21.167.254`).

---

## 2. Strict Local-Only Network Detection Constraint

**Why External Probes Are Prohibited**:
When `Meta` TUN (`198.18.0.0/15`) or a campus VPN (`Sangfor aTrust`) is active, all outbound internet traffic (`curl` public IP APIs, STUN/external RTT pings) is intercepted by the local proxy/TUN adapter. Measuring public IP or internet latency produces false positives, leaks proxy endpoints, and blocks startup when external routes are restricted.

**How CampusStream Classifies NICs Strictly Offline (`network/nic_classifier.js` & `win_net_native.cpp`)**:
Every adapter is evaluated locally through Win32 `GetAdaptersAddresses` + `GetIfEntry2` across 5 deterministic stages:
1. **Operational Status & DAD**: Requires `IfOperStatusUp` (`operStatus === 1`) and `IpDadStatePreferred` (`dadState === 4`), ignoring `SkipAsSource` interfaces.
2. **Adapter Hardware & Metadata Filter**: Rejects `VIRTUAL_ADAPTER_REGEX` matches (`atrust`, `sangfor`, `meta tunnel`, `wintun`, `clash`, `mihomo`, `wireguard`, `openvpn`, `zerotier`, `tailscale`, `hyper-v`, `vmware`, `virtualbox`, `bluetooth`, `wi-fi direct`) and non-hardware/tunnel `ifType` (`131` `IF_TYPE_TUNNEL`, `24` loopback, etc.). Note that `Sangfor aTrust VNIC` renamed to `本地连接` is still caught via `InterfaceDescription` + `Virtual==True`.
3. **Reserved CIDR Exclusions**:
   - Rejects `198.18.0.0/15` (`META_TUN_CIDR`)
   - Rejects `169.254.0.0/16` (`APIPA_CIDR`)
   - Rejects `100.64.0.0/10` (`CGNAT`, unless explicitly allowed)
   - Rejects `127.0.0.0/8` (`LOOPBACK`, unless `--allow-loopback` is passed for local testing)
   - Rejects `0.0.0.0/8`, `224.0.0.0/4`, `240.0.0.0/4`
4. **RFC1918 Campus Priority Scoring**: Ranks physical Ethernet (`+1000` base) and physical Wi-Fi (`+800` base) plus gateway presence, link speed bonus, and inverse route metric.
5. **Local Proxy Registry Inspection (`network/proxy_guard.js`)**: Reads WinINet `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` (`ProxyEnable`, `ProxyServer=127.0.0.1:7897`, `ProxyOverride`) locally without making any outbound network request.

---

## 3. Bypassing `Meta` TUN Metric-0 Route (`IP_UNICAST_IF = 31`)

Because `Meta` TUN installs a metric-0 `0.0.0.0/0` default route on `ifIndex=63`, an unpinned Windows socket sending to a cross-subnet campus peer (e.g., from `10.21.161.63` to `10.21.40.10` or `10.21.35.181`) is hijacked by the TUN interface:

Verified directly via `verifyCrossSubnetEgress({ ifIndex: 8, localIpv4: '10.21.35.181', destIpv4: '10.21.40.10' })` (`GetBestRoute2` in `network/native/win_net_native.cpp`):
- **Unpinned (`ifIndex=0`)**: Route resolves to `ifIndex=63`, `srcIp=198.18.0.1`, `nextHop=198.18.0.2` -> **`unpinnedHijackedByMeta: true`**.
- **Pinned Ethernet (`IP_UNICAST_IF=31, ifIndex=8`)**: Route resolves to `ifIndex=8`, `srcIp=10.21.35.181`, `nextHop=10.21.35.254` -> **`pinnedBypassesMeta: true`**.
- **Pinned WLAN 4 (`IP_UNICAST_IF=31, ifIndex=9`)**: Route resolves to `ifIndex=9`, `srcIp=10.21.161.63`, `nextHop=10.21.167.254` -> **`pinnedBypassesMeta: true`**.

### Winsock `IP_UNICAST_IF` Implementation Notes
- **Option ID**: `IPPROTO_IP = 0`, **`IP_UNICAST_IF = 31`** (never use legacy documentation typo `23`).
- **Byte-Order Asymmetry**: `setsockopt(sock, IPPROTO_IP, 31, &htonl(ifIndex), 4)` expects **network byte order (`htonl`)**, whereas `getsockopt` returns **host byte order** on Windows.
- **Socket Pinning (`network/unicast_pin.js`, `network/unicast_pin.py`, `win_net_native.cpp`)**: Both UDP datagram sockets (`transport/udp_media.js`, `client-win/win_client.js`) and outbound TCP/TLS sockets (`connectPinnedTcp`) apply `IP_UNICAST_IF` + explicit local campus IP binding.

---

## 4. Cross-Subnet Discovery Without mDNS or Public IPv6

Standard multicast DNS (`224.0.0.251:5353`) is link-local and cannot cross campus VLAN boundaries (`10.21.35.0/24 <-> 10.21.160.0/21`). CampusStream combines four discovery mechanisms:

1. **Multi-NIC Pairing Bundle (`campusrdp://v1/...` URI + QR Code + 6-digit PIN)**:
   - `host_daemon.js` embeds all valid physical campus NIC endpoints (`endpoints: [{ ip, httpsPort, udpPort, ifIndex, linkSpeedMbps, kind }]`) plus `certSha256` into a `campusrdp://v1/...` URI and scannable QR code (`GET /api/pairing` or terminal startup output).
2. **Staggered Parallel Endpoint Racer (`network/discovery.js: probeAndSelectBestEndpoint`)**:
   - The Windows client races `CRDP` UDP probes and `IP_UNICAST_IF`-pinned TLS `/healthz` checks across every advertised host endpoint, scoring paths in `balanced` (lowest RTT) or `throughput` (link speed + RTT) mode.
3. **Optional Metadata-Only Campus Rendezvous (`network/rendezvous.js`, port `48450`)**:
   - Registers room codes -> multi-NIC endpoint lists over HTTP/HTTPS on a reachable campus server (`mediaRelay: false`). **Session PINs are intentionally stripped and never stored or transmitted to the rendezvous server.**
4. **Opportunistic Same-Subnet mDNS (`_campusrdp._udp.local`)**:
   - Binds `IP_MULTICAST_IF` strictly to validated physical campus NICs (never `Meta` TUN or `aTrust`) when host and client share a subnet; gracefully skipped with `--no-mdns` or across VLANs.

---

## 5. International-Route Proxy Isolation & LAN TLS Root CA

Campus networks with international internet connectivity often run local Clash/Mihomo/v2ray proxies (`127.0.0.1:7897`) alongside `Meta` TUN. CampusStream guarantees campus media never traverses international routes or local HTTP proxies:

- **Sanitized Subprocess & HTTP Agents (`network/proxy_guard.js`)**:
  - `buildSanitizedProxyEnv()` strips `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, sets `NODE_USE_ENV_PROXY=0`, and populates `NO_PROXY` for `10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.1,localhost`.
  - `createDirectHttpAgents()` uses explicit pinned `http.Agent` / `https.Agent` instances bypassing global proxy env vars.
- **LAN TLS Root CA (`network/tls_ca.js`)**:
  - Generates a local Root CA (`3650` days validity) and a LAN leaf certificate (`90` days) containing **only** validated physical campus IP SANs + `127.0.0.1` (explicitly rejecting `198.18.0.0/15` and `169.254.0.0/16` SANs).
  - Enables `isSecureContext === true` for `WebCodecs` (`VideoDecoder`, `AudioWorklet`) on Windows Desktop (`http://127.0.0.1:<localPort>` bridge) and Mobile/Tablet PWA (`https://<campus-ip>:48443/mobile/` after trusting `/ca.crt`).

---

## 6. Verification Commands (Strictly Local-Only)

Run from `d:\agentwork\微开发\campus_remote_desktop`:

```powershell
# 1. One-shot local NIC & TUN exclusion check
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-network.ps1

# 2. Raw JSON classification (accepted + rejected interfaces)
node network/nic_classifier.js --json --include-rejected

# 3. Full M1 Node.js + Python network & IP_UNICAST_IF test suites
npm.cmd run test:network
npm.cmd run test:network:py
```
