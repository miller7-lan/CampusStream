# Open-Source Remote Desktop Evaluation & Architecture Rationale

> **Milestone**: M5 (`F1.13`) | **Project**: CampusStream (`campus_remote_desktop`)

## 1. Evaluation Context & Target Constraints

CampusStream was designed to deliver a UU-Remote-like daily remote control experience on a university campus network under concrete host, toolchain, and network constraints observed on the target environment (`Windows 11 Home China 10.0.26200 Build 26200`, `i7-14650HX`, `RTX 4060 Laptop GPU`, `16 GB RAM`):

1. **Cross-Platform Control**: Windows-to-Windows and Mobile/Tablet-to-Windows (video, 48 kHz audio, mouse/keyboard/touch/IME, clipboard).
2. **Millisecond Latency & Live Quality Presets**: `<= 30 ms` LAN/loopback E2E latency, `>= 4` live-switchable quality presets (`smooth`, `balanced`, `ultra`, `max`), and `>= 80%` link saturation without disconnecting.
3. **Zero Heavy Native Buildchains on Host**: The target Windows machine ships with `Node.js v24.21.0`, `Python 3.13.12` + `uv`, `git 2.55.0`, `MinGW64 g++ 14.2.0`, and `winget` — **no MSVC, Rust, Go, or .NET SDK** preinstalled.
4. **Campus Multi-NIC & Virtual TUN Isolation**: Dual physical NICs on separate campus subnets (`10.21.35.181/24` Ethernet vs `10.21.161.63/21` WLAN 4), zero public IPv6, no cross-VLAN mDNS, and active `Meta` TUN (`198.18.0.0/15`) + `Sangfor aTrust VNIC` + WinINet proxy (`127.0.0.1:7897`).
5. **Strict Local-Only Detection**: Never probe public IPs (`curl`) or external internet latency (Meta TUN intercepts external probes).

---

## 2. Candidate Open-Source Solutions Evaluated

| Candidate | License | Language / Stack | Build / Runtime Requirements | Strengths | Critical Gaps for CampusStream |
|---|---|---|---|---|---|
| **LizardByte/Sunshine** (`v2026.914.233613` winget) | `GPL-3.0` | C++ / CMake / Boost / ViGEmBus | MSVC / CMake / MinGW64 + elevated ViGEmBus driver | Mature GameStream host, NVENC + DXGI DDA, solid Windows capture | Requires Moonlight client pairing; **cannot live-switch resolution/FPS/bitrate mid-stream without restarting session**; lacks campus multi-NIC `IP_UNICAST_IF` pinning and `S1..S4` JSON stage telemetry; GPL-3.0 monolith |
| **ClassicOldSong/Apollo** (`v0.4.6` winget) | `GPL-3.0` (core) + `MIT` (`SudoVDA`) | C++ / CMake | MSVC / CMake + Admin UAC for `SudoVDA` `IddCx` driver | Sunshine fork with `SudoVDA` virtual display auto-matching client aspect/Hz | Same mid-stream preset restart limitation and missing `IP_UNICAST_IF` / campus TUN isolation; `SudoVDA` requires Admin elevation + driver install |
| **moonlight-qt** (`v6.2.0.0`) & **moonlight-web** | `GPL-3.0` | C++/Qt (`moonlight-qt`), C++/Rust/TS (`moonlight-web`) | Qt/MSVC or Rust + Cargo + WebRTC | Low-latency GameStream receiver; `moonlight-web` offers browser access | `moonlight-qt` has no Mobile PWA/browser client or machine-readable `S1..S4` telemetry; `moonlight-web` requires Rust buildchain + WebRTC jitter buffering |
| **rustdesk/rustdesk** | `AGPL-3.0` | Rust + Flutter + C++ | Rust + Flutter SDK + `vcpkg` + MSVC + LLVM | Full desktop + mobile client ecosystem, self-hostable relay | Heavyweight build toolchain unavailable on host; `AGPL-3.0` copyleft; desktop-relay oriented rather than `160 Mbps` NVENC CBR high-bitrate streaming |
| **bluenviron/mediamtx** & **AlexxIT/go2rtc** | `MIT` | Go (prebuilt binary) | Go toolchain to extend; WebRTC `<video>` player | Zero-install single binary, RTSP/WebRTC/WHEP out of the box | **No mouse/keyboard/touch/clipboard control plane**; standard browser `<video>` WebRTC adds `80–150 ms` jitter/playout buffer; no campus `IP_UNICAST_IF` egress pinning |
| **TigerVNC / noVNC** | `GPL-2.0` / `MPL-2.0` | C++ / JS (HTML5 Canvas) | CMake / C++ | Simple RFB protocol, browser noVNC client | CPU-heavy framebuffer encoding, no hardware NVENC high-FPS `1440p60`/`4K` pipeline, poor audio & relative-mouse gaming/desktop feel |
| **Windows Remote Desktop (RDP)** | Proprietary | Windows OS built-in | Incoming RDP Server requires **Windows Pro/Enterprise** | Native OS integration & Dynamic Resolution | **Disabled on `Windows 11 Home China Build 26200`** (`TermService` incoming listener unavailable without unsupported third-party hacks) |

### Secondary Reference Projects Assessed

- **pavlobu/deskreen** (`AGPL-3.0`, Electron/WebRTC): Screen sharing to browsers only; no full low-latency input injection or `IP_UNICAST_IF` pinning.
- **screego/server** (`MIT`, Go/WebRTC): Screen share via TURN/WebRTC; lacks input control and ultra-low-latency WebCodecs path.
- **selkies-gstreamer** (`MPL-2.0`, Python/GStreamer): Linux-first container streaming; GStreamer runtime heavy on Windows Home.
- **gnif/LookingGlass** (`GPL-2.0`, C): Designed for QEMU/KVM IVSHMEM VM host-guest shared memory, not campus LAN devices.
- **Genymobile/scrcpy** (`Apache-2.0`, C/Java): Excellent architectural reference for low-latency Annex-B NAL streaming + ADB/control separation, but targets Android-to-PC rather than Windows-to-Windows/Mobile.

---

## 3. Why CampusStream's Clean-Room Modular Architecture Was Chosen

Instead of forking a monolithic `GPL-3.0`/`AGPL-3.0` C++ or Rust codebase that cannot be built cleanly on the host or easily extended for campus multi-NIC routing, CampusStream implements a clean-room modular architecture using the host's native toolchains (`Node.js 24`, `Python 3.13`, `MinGW64 g++ 14.2.0`, and portable `Gyan.FFmpeg 9.1`):

1. **Zero-MSVC / Zero-Rust / Zero-Go Buildability**:
   - The only compiled native binary is `network/native/win_net_native.cpp` (`~300` lines of C++17 N-API compiled directly by `C:\mingw64\bin\g++.exe` against Windows SDK `ws2_32`, `iphlpapi`, `ole32`, `oleaut32`).
   - Screen capture (`ddagrab`), hardware encoding (`h264_nvenc` / `hevc_nvenc`), and CPU fallback (`libx264`) are handled via portable `vendor/ffmpeg/bin/ffmpeg.exe` (`Gyan.FFmpeg 9.1`, `GPL-3.0`) invoked strictly out-of-process over `pipe:0`/`pipe:1`.
2. **Sub-250ms Live Preset Switching & `S1..S4` Microsecond Telemetry**:
   - Overlapped FFmpeg worker swap in `host-agent/capture_encode.py` switches across `smooth` (`720p30 4 Mbps`), `balanced` (`1080p60 20 Mbps`), `ultra` (`1440p60 50 Mbps`), and `max` (`1440p60/120 120-250 Mbps`) in **`178–233 ms` with `0` session disconnects**, whereas Sunshine/Apollo tear down and re-negotiate RTSP/Moonlight sessions.
   - End-to-end NTP-style 4-timestamp clock sync + `S1..S4` QPC telemetry verifies **`11.362 ms` p50 loopback latency** and **`160.21 Mbps` CBR goodput (`100.1%` of 160 Mbps target)**.
3. **WebCodecs `VideoDecoder` Bypassing WebRTC Jitter Buffers**:
   - Both `client-win/` (Edge/Chrome `--app` + local `127.0.0.1` `IP_UNICAST_IF` bridge) and `client-mobile/` (responsive PWA) share `client-shared/video_worker.js` using `VideoDecoder` with `optimizeForLatency: true` + `OffscreenCanvas`, eliminating the `80–150 ms` WebRTC `<video>` playout buffer.
4. **First-Class Campus Multi-NIC Egress Pinning (`IP_UNICAST_IF = 31`)**:
   - `network/nic_classifier.js` + `win_net_native.node` classify adapters strictly offline and pin UDP/TCP sockets to `ifIndex` (`htonl(ifIndex)`), bypassing `Meta` TUN's metric-0 `0.0.0.0/0` route (`198.18.0.0/15`).
5. **Clean License Boundary**:
   - First-party CampusStream modules integrate `MIT` / `BSD-3-Clause` / `Apache-2.0` packages (`ws`, `qrcode`, `node-forge` under `BSD-3-Clause`, `PyAudioWPatch`, `av`, `numpy`, `pycaw`, `comtypes`, `psutil`) and keep `GPL-3.0` FFmpeg isolated as an external CLI subprocess.
6. **Evidence-Based R5 Super Screen Gating**:
   - Rather than bundling an unrequested kernel/UMDF driver on an un-elevated (`IsAdminElevated=false`) 16 GB host, `super-screen/` implements safe Win32 `SetDisplayConfig` / `EnumDisplayDevicesW` multi-monitor control (`IDisplayTopologyProvider`) and gates virtual display attachment behind live empirical checks (`docs/SUPER_SCREEN_EVALUATION.md`), never touching third-party `oem165.inf` (`GameViewer`).
