# CampusStream (`campus_remote_desktop`)

A modular, low-latency, high-bandwidth remote desktop system built specifically for daily personal multi-device control on university campus networks — supporting **Windows-to-Windows** and **Mobile/Tablet PWA-to-Windows** over multi-subnet campus LANs even when `Meta` TUN (`198.18.0.0/15`), `Sangfor aTrust`, or local proxies are active.

---

## 桌面端与 Android 独立客户端快速上手（无需浏览器）

现在已打包完成 **Windows 一体化桌面客户端** 与 **Android 原生 APK**，双击或安装即可直接互控，无需手动开网页或配置浏览器：

1. **Windows 桌面端（主控 / 被控二合一，v1.4.0）**
   - 直接运行 **`dist/windows/CampusStream/CampusStream.exe`** 或双击便捷启动脚本 **`dist/windows/启动CampusStream.bat`**。
   - **「共享本机（被控端）」**：点击启动共享，自动仅绑定物理校园网卡，展示本机 IP、6 位 PIN 码、配对二维码及 `campusrdp://v1/...` 配对链接；内建 **Sunshine 风格可折叠高级串流设置**（分辨率档位、30/60/90/120 FPS、4–150 Mbps 码率滑块、H.264/H.265、VBR/CBR、1/3/5s GOP、0%/15%/25% UDP FEC 冗余）并自动本地持久化。
   - **「连接设备（主控端）」与 UU 风格无遮挡控屏 UI**：支持手动输入对端校园网 IP + PIN 码、粘贴配对链接，或一键连接历史保存设备；内置独立远控窗口采用 **顶部居中自动隐藏半透明拉手药丸**（支持 `Pin` 置顶，不遮挡远程窗口标签栏）+ **右侧滑出控制与设置抽屉**（一键 `F9`/`F11`/`Esc`/`Win`/`Alt+Tab`/`Ctrl+Shift+Esc`/`Ctrl+Alt+Del`、剪贴板、显示器切换、强制 IDR、以及实时生效且持久化的 Moonlight/Sunshine 画质与解码设置）+ **三态 HUD**（`Detailed` / `Mini` 单行 / `Hidden`），底层强制通过 `IP_UNICAST_IF` 物理网卡直连。
   - **「校园网卡隔离状态」**：离线展示已识别的物理校园网卡与被过滤的虚拟/TUN 网卡（如 `Meta` TUN `198.18.0.0/15`、`169.254.0.0/16`），不请求任何公网 IP。

2. **UDP CRCF 交织异或前向纠错（v1.4.0）**
   - 针对校园 Wi-Fi 突发微丢包，UDP 媒体链路在 `CRCK` 分片基础上新增兼容的 `18` 字节小端 **`CRCF` 交织异或 FEC 校验分片**（支持 `0% / 15% / 25%` 冗余及超短尾分片精确恢复）与帧内平滑发包节流；客户端零等待即时重构丢失分组并在 HUD 中实时显示 `FEC +N` 恢复帧数。

2. **Android 原生客户端（手机 / 平板控 Windows，v1.3.0）**
   - 将 **`dist/android/CampusStream-android.apk`**（包名 `com.campusstream.android`，支持 Android 8.0 / API 26 及以上）拷贝至手机或平板安装。
   - 打开 App 后，点击**扫码配对**直接扫描 Windows 桌面端二维码，或手动输入校园网 IP 与 6 位 PIN 码连接（首次可一键信任主机证书指纹，免手动安装系统根证书）。
   - **VSync 平滑锁帧 + 真实 60fps 遥测（v1.3.0 新增）**：Android 端采用 `Choreographer` VSync `FramePacer`（最大 2 帧深度防堆积，抑制 Wi-Fi TCP 突发拥塞导致的多帧同 VSync 覆盖掉帧）、`MediaCodec` 零重排序与高通/联发科/海思低延迟解码提示、`TCP_NODELAY` + 2MiB 接收缓冲，以及 `onSurfaceTextureUpdated` 实测屏幕刷新统计（HUD 诚实展示 `显XX/解XXfps · p95 XXms`），工具栏支持一键切换 **`平滑锁帧: 开 / 关`** 与 **`编码: H.264 / H.265`**。
   - **宿主端零拷贝与智能 VBR**：`ultra` 档位启用原生分辨率零拷贝 `ddagrab -> NVENC`（避免 Windows `hwmap=direct:cuda` 失效触发的 CPU `hwdownload`），`smooth`/`balanced`/`ultra` 采用上限约束 VBR + `-dpb_size 1`，静止画面码率从 20Mbps 降至 KB/s 级，消除校园 Wi-Fi 队头拥塞。
   - **虚拟鼠标 + 悬浮鼠标条 + 双指缩放**：默认进入 **`虚拟鼠标`** 模式（可视鼠标光标 + 速度自适应平滑移动 + 可拖拽悬浮鼠标条：`左键`、`滚轮`、`右键`、`拖选`锁定），支持 **`鼠标 / 直触 / 触控板`** 顶栏一键切换；并支持 **1x–5x 双指捏合缩放**与**双指拖动画布**。
   - **防花屏连续帧解码与传输**：默认启用 **`WSS稳定`** 通道（连续帧序号校验 + `MediaCodec` CSD 初始化 + 断帧自动等待并请求关键帧，绝不将残缺 P 帧送入解码器），工具栏支持切换 **`通道: WSS稳定 / UDP极速`**，开启 UDP 丢包时自动回退为 WSS。

---

## Mac 安装与授权说明（macOS `arm64`）

CampusStream macOS 桌面端（`CampusStream.app`，要求 macOS `13.0+` / Apple Silicon `arm64`）由 `scripts/build-mac.sh` 打包为 `dist/mac/CampusStream-<version>-arm64.dmg`，内置独立的 `arm64` Python、FFmpeg、`darwin_net.node` 与 `system_audio` 运行时，并使用本地 **ad-hoc 签名**（`codesign --force --sign - --timestamp=none`，未经 Apple Developer 公证）。

### 1. 安装与首次打开 ad-hoc 签名应用

1. 双击挂载 `CampusStream-<version>-arm64.dmg`，将 **`CampusStream.app`** 拖入 **`/Applications`（应用程序）** 文件夹。
2. 由于应用采用 ad-hoc 签名，首次打开（尤其是经浏览器或隔空投送下载、带有 `com.apple.quarantine` 属性时）会被 macOS Gatekeeper 拦截，可通过以下任一方式放行：
   - **方法 A：右键打开（图形界面）**
     1. 打开「访达 → 应用程序」，**按住 `Control` 键点击（或右键点击）`CampusStream.app` → 选择「打开」**。
     2. 在弹出提示中点击 **「打开」**（仅首次需要）。
     3. 若在 macOS Sequoia (15+) 中未出现直接「打开」按钮，请前往 **「系统设置 → 隐私与安全性」** 底部，在「已阻止使用“CampusStream”」旁点击 **「仍要打开」** 并输入密码确认。
   - **方法 B：终端执行 `xattr` 清除隔离属性**
     ```bash
     xattr -dr com.apple.quarantine /Applications/CampusStream.app
     open /Applications/CampusStream.app
     ```
     > 如仍提示文件已损坏或签名校验受阻，可执行 `xattr -cr /Applications/CampusStream.app` 清除全部扩展属性后再打开。

### 2. 三项系统权限（TCC）授权步骤

当 Mac 作为**被控端（共享本机）**时，需授予以下三项隐私权限；若仅作为主控端观看和操作远端设备，通常无需开启被控端采集与输入权限。授权变更后**必须完全退出（`Cmd+Q`）并重新打开 `CampusStream.app`** 方可生效：

1. **屏幕录制（Screen Recording）** — 用于桌面画面采集（AVFoundation）与系统音频采集（ScreenCaptureKit / `system_audio`）
   - 打开 **「系统设置 → 隐私与安全性 → 屏幕录制」**（部分系统显示为 **「屏幕与系统音频录制」**）。
   - 勾选 **`CampusStream`**（若应用内「macOS 权限提示」列出受限子进程路径，如打包内置 `python3` 或 `system_audio`，请按提示一并添加并勾选）。
   - 快捷方式：点击应用内 **「打开屏幕录制设置」** 按钮，或在终端执行：
     ```bash
     open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
     ```

2. **辅助功能（Accessibility）** — 用于被控端接收远端鼠标移动、点击、滚轮与键盘事件并通过 Quartz `CGEventPost` 注入
   - 打开 **「系统设置 → 隐私与安全性 → 辅助功能」**。
   - 点击列表左下角 `+` 或直接启用 **`CampusStream`**（若日志/权限提示列出内置 `python3` 受限，按提示一并授权）。
   - 快捷方式：点击应用内 **「打开辅助功能设置」** 按钮，或在终端执行：
     ```bash
     open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
     ```

3. **麦克风（Microphone）** — 用于远端音频采集与语音回传（对应 `NSMicrophoneUsageDescription`）
   - 打开 **「系统设置 → 隐私与安全性 → 麦克风」**。
   - 勾选 **`CampusStream`** 允许访问麦克风，完成后重启应用。
   - 快捷方式：点击应用内 **「打开麦克风设置」** 按钮，或在终端执行：
     ```bash
     open "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
     ```

> 授权完成后，可在应用主界面的 **「macOS 权限提示」** 区域点击 **「重新检测权限」** 确认 `screenCapture` 与 `postEvent` 状态已就绪。

---

## Key Features

- **Millisecond-Level Low Latency**: `11.362 ms` p50 end-to-end loopback latency (`S1 Capture 0.562 ms` + `S2 Encode 3.718 ms` + `S_ipc 0.291 ms` + `S3 Transport 0.537 ms` + `S4 Decode 6.047 ms`), powered by FFmpeg `ddagrab` (DXGI Desktop Duplication) + NVIDIA `h264_nvenc` / `hevc_nvenc` (`-preset p1 -tune ull -zerolatency 1 -delay:v 0 -bf 0 -rc cbr`) with automatic `libx264` CPU fallback.
- **High-Bitrate Saturation & Live Preset Switching**: `4` live-switchable presets (`smooth`, `balanced`, `ultra`, `max`) plus custom bitrates up to `250 Mbps`. Overlapped worker swap switches presets in `178–233 ms` with **0 session disconnects**, sustaining `160.21 Mbps` CBR goodput (`100.1%` of 160 Mbps target).
- **Cross-Platform Control**:
  - **Windows Desktop Client (`client-win/`)**: Local `IP_UNICAST_IF`-pinned UDP + WSS bridge (`http://127.0.0.1:<port>`) launching a frameless Edge/Chrome `--app` window with `WebCodecs` (`OffscreenCanvas` Worker), `WebAudio`, Pointer Lock (`F9`), Keyboard Lock, NIC selector, live stats HUD, and bidirectional clipboard sync (`<= 1 MiB`).
  - **Mobile / Tablet PWA (`client-mobile/`)**: Responsive touch/tablet web app with `Direct Touch` vs `Virtual Trackpad` mode, 2-finger scroll/right-click/pinch-zoom, floating modifier & function-key bar, hidden `<textarea>` IME keyboard bridge, QR pairing (`BarcodeDetector`), and one-tap `/ca.crt` Root CA trust instructions.
- **Campus Network Isolation & Cross-Subnet Discovery**:
  - **Strictly Local-Only NIC Detection**: Inspects physical Ethernet/Wi-Fi Win32 attributes (`GetAdaptersAddresses` + `GetIfEntry2`) offline — never probes public IPs (`curl`) or external latency.
  - **`Meta` TUN & `aTrust` Bypass**: Pins UDP/TCP sockets using Winsock `IP_UNICAST_IF = 31` (`htonl(ifIndex)`) so cross-subnet campus traffic (`10.21.35.x <-> 10.21.161.y`) never leaks into `198.18.0.0/15` or local HTTP proxies (`127.0.0.1:7897`).
  - **Cross-Subnet Discovery**: Multi-NIC `campusrdp://v1/...` URI + QR bundle + 6-digit PIN + staggered endpoint racer + optional metadata-only rendezvous directory (`network/rendezvous.js`, PIN never transmitted) + local Root CA TLS (`isSecureContext` for `WebCodecs`).
- **Super Screen (R5) Multi-Monitor Control & Empirical Evaluation (`super-screen/`)**:
  - Implements `IDisplayTopologyProvider` (`listDisplays`, `setActiveStreamDisplay`, safe `SetDisplayConfig` `switchTopology`) without touching third-party `oem165.inf` (`GameViewer Virtual Display Adapter`), and gates virtual display driver attachment behind objective live RAM/VRAM/Admin/NVENC checks (`docs/SUPER_SCREEN_EVALUATION.md`).

---

## Architecture & Module Map

```
[Host Display (ddagrab)] ──> [FFmpeg NVENC / libx264] ──(16B CRPC)──> [Host Daemon (transport/)]
[Host Audio (WASAPI)]   ──> [PyAudioWPatch / Opus/PCM] ──(16B CRPC)──┘   │
                                                                         │
   ├──(Pinned UDP via IP_UNICAST_IF=31, 40B CR + 16B CRCK)──────────────> [Win Client Bridge (127.0.0.1)] ──> [Edge/Chrome WebCodecs]
   └──(Pinned WSS/TLS via Physical NIC + Local Root CA)─────────────────> [Mobile/Tablet Browser PWA (WebCodecs + Touch/Trackpad)]
                                                                         │
[Client Mouse / Keyboard / Touch / Preset / Clipboard] ──(Control WS/CRUI)──> [SendInput + Watchdog + Clipboard]
```

| Directory / File | Role |
|---|---|
| `network/` | Offline 5-stage physical NIC classifier, MinGW64 C++17 `win_net_native.node` (`IP_UNICAST_IF = 31`, `GetBestRoute2`), `proxy_guard.js`, `tls_ca.js`, `discovery.js`, `rendezvous.js` |
| `host-agent/` | Python `VideoCaptureEngine` (`ddagrab` + NVENC/CPU overlapped swap), `PyAudioWPatch` WASAPI loopback, `SendInput` + held-key watchdog, Win32 display enum, clipboard, `CRPC` IPC |
| `transport/` | `host_daemon.js` (HTTPS/WSS + static client mounts + `/ca.crt` + REST APIs + UDP `48444` `CRDP`/`CRUH`/`CRUA`/`CRUK`/`CRUI` + `CRCK` chunking + NTP clock sync) |
| `benchmarks/` | Repeatable latency (`S1..S4`), CBR bandwidth saturation, and live preset-switch benchmark scripts & reports |
| `client-shared/` | Shared `WebCodecs` `OffscreenCanvas` worker, `AudioWorklet` PCM player, JPEG/MSE fallback, stats HUD, clipboard & input protocol |
| `client-win/` | Windows local `IP_UNICAST_IF`-pinned client bridge + Edge/Chrome `--app` launcher |
| `client-mobile/` | Mobile/Tablet PWA (`manifest.webmanifest`, `sw.js`, Direct Touch / Virtual Trackpad, IME bridge, QR scanner, CA guide) |
| `super-screen/` | `display_topology.{py,js}` (`IDisplayTopologyProvider`), `evaluate_superscreen.{py,js}`, `reports/superscreen_eval_latest.json` |
| `scripts/` | One-click `.ps1`/`.bat` launchers (`start-host`, `start-client`), `check-network.ps1`, `check-workspace-integrity.ps1` |
| `docs/` | `OSS_EVALUATION.md`, `CAMPUS_NETWORK.md`, `SUPER_SCREEN_EVALUATION.md` |
| `vendor/ffmpeg/` | Portable `Gyan.FFmpeg 9.1-essentials_build` (`ffmpeg.exe`, `ffprobe.exe`, `LICENSE`, `README.txt`) |
| `unit_tests/` | Per-module Node.js (`node:test`) and Python (`pytest` / `unittest`) suites |

---

## Hardware & Software Requirements

- **Host (Controlled Windows PC)**:
  - Windows 10 / 11 (verified on **Windows 11 Home China 10.0.26200 Build 26200**)
  - NVIDIA GPU with NVENC (`RTX 4060 Laptop GPU` verified) or CPU fallback (`libx264`)
  - **Node.js `>= 24.0.0`** (`v24.21.0` verified; use `npm.cmd` in PowerShell when execution policy is `Restricted`)
  - **Python `3.12–3.13`** (`3.13.12` in `.venv`) + **`uv`**
  - **Portable FFmpeg 9.1** at `vendor/ffmpeg/bin/ffmpeg.exe` (verified via `host-agent/ffmpeg_setup.py --check`)
  - Optional: `C:\mingw64\bin\g++.exe` (`14.2.0`) if rebuilding `network/native/win_net_native.node`
- **Windows Control Client**: Windows 10/11 + Node.js 24 + Microsoft Edge or Google Chrome.
- **Mobile / Tablet Control Client**: Modern browser supporting `WebCodecs` & `AudioWorklet` (Android Chrome/Edge, iPadOS/iOS Safari 16.4+) over campus Wi-Fi/LAN.

---

## Quick Start & Pairing

### 1. Environment Check
Run from `d:\agentwork\微开发\campus_remote_desktop`:

```powershell
Set-Location -LiteralPath "d:\agentwork\微开发\campus_remote_desktop"
npm.cmd install
uv sync
uv run python host-agent/ffmpeg_setup.py --check
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-network.ps1
```

### 2. One-Click Launchers (`scripts/`)

- **Start Host** (double-click `scripts\start-host.bat` or run via PowerShell):
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-host.ps1 --nic auto --preset balanced
  # Dry-run check without starting daemon:
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-host.ps1 --dry-run
  ```
- **Start Windows Client** (`scripts\start-client.bat` or PowerShell):
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-client.ps1 --uri "campusrdp://v1/..."
  # Or connect by host IP + PIN:
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-client.ps1 --host 10.21.35.181 --port 48443 --pin 123456
  ```

### 3. Step-by-Step Host Startup

```powershell
npm.cmd run start:host -- --nic auto --preset balanced
```
The host daemon binds only validated physical campus NICs (default HTTPS/WSS `48443`, UDP `48444`) and prints the bound ports, 6-digit pairing `PIN`, and `campusrdp://v1/...` URI to stdout, while `GET /api/pairing` (and `/mobile/`) provides the QR code payload.

Useful host flags:
- `--nic <ifIndex|ip|auto>` (pin specific campus NIC)
- `--allow-loopback` (enable `127.0.0.1` for local testing)
- `--source ddagrab|testpattern`, `--encoder-mode auto|nvenc|cpu`, `--audio-source wasapi|synthetic|off`
- `--rendezvous-url http://<campus-ip>:48450 --room-code <CODE>` (optional cross-subnet directory registration)

### 4. Step-by-Step Windows Client Pairing

1. Start the client with the host URI, host IP+PIN, or rendezvous room:
   ```powershell
   npm.cmd run start:client -- --uri "campusrdp://v1/..."
   # Or via rendezvous:
   npm.cmd run start:client -- --rendezvous http://10.21.35.181:48450 --room MYROOM --pin 123456
   ```
2. The local bridge (`http://127.0.0.1:<ephemeral>`) automatically pins outbound UDP & TLS sockets via `IP_UNICAST_IF` and opens an Edge/Chrome `--app` window (`isSecureContext === true`).
3. **Controls & Shortcuts**:
   - Press **`F9`** (or click the Pointer Lock toggle) to lock relative mouse capture for gaming/3D apps; press `Esc` or `F9` to release.
   - Press **`Ctrl+Alt+Shift+Q`** (escape hatch) to release held keys, Pointer Lock, and Keyboard Lock without disconnecting the stream (use the **Disconnect** button to close the session).
   - Use the top toolbar to switch quality presets live, choose active display, sync clipboard, or inspect `S1..S4` latency in the HUD.

### 5. Step-by-Step Mobile / Tablet PWA Pairing & `/ca.crt` Root CA Trust

`WebCodecs` requires a trusted HTTPS secure context (`isSecureContext === true`). Follow these steps once per mobile device:

1. Ensure the mobile/tablet is on campus Wi-Fi and open `https://<host-campus-ip>:48443/mobile/` (or scan the host QR code).
2. Download the local Root CA from **`https://<host-campus-ip>:48443/ca.crt`** (or tap **Download /ca.crt** on the pairing screen).
3. Install & trust the Root CA certificate on your device:
   - **Android**: *Settings -> Security (or Biometrics & security) -> Encryption & credentials -> Install a certificate -> CA certificate -> Install anyway -> select `campusstream-root-ca.crt`*.
   - **iOS / iPadOS**: Open `/ca.crt` in Safari -> *Allow* profile download -> *Settings -> General -> VPN & Device Management -> CampusStream Root CA -> Install* -> then go to *Settings -> General -> About -> Certificate Trust Settings* and **enable full trust** for `CampusStream Root CA`.
   - **Windows (if browsing directly in Edge/Chrome)**: `certutil -addstore -f Root campusstream-root-ca.crt`.
4. Reload `https://<host-campus-ip>:48443/mobile/` (confirm TLS padlock without warnings), enter the **6-digit PIN** (or tap **Scan QR**), and optionally choose **Add to Home Screen** to install as a standalone PWA.
5. Toggle between **Direct Touch** and **Virtual Trackpad** modes; use 2-finger tap for right-click, 2-finger drag to scroll, 2-finger pinch to zoom, and the floating key bar for `Ctrl`/`Alt`/`Win`/`Esc`/IME text input.

---

## Quality Presets (`host-agent/presets.json`)

| Preset ID | Resolution | FPS | Target Bitrate / RC | Codec | Live Switch |
|---|---|---|---|---|---|
| `smooth` | `1280x720` | `30` | `4,000 kbps` (`VBR`, max `6,000`) | `h264_nvenc` (auto `libx264` fallback) | Yes (`< 250 ms`) |
| `balanced` *(default)* | `1920x1080` | `60` | `12,000 kbps` (`VBR`, max `18,000`) | `h264_nvenc` | Yes (`< 250 ms`) |
| `ultra` | `2560x1440` (`native`, zero-copy) | `60` | `25,000 kbps` (`VBR`, max `37,500`, `GOP 3s`, `FEC 15%`) | `h264_nvenc` / `hevc_nvenc` | Yes (`< 250 ms`) |
| `max` | `2560x1440` (`native`) | `60` / `120` | `120,000 kbps` (`CBR`, configurable `500–250,000 kbps`) | `h264_nvenc` / `hevc_nvenc` | Yes (`< 250 ms`) |

---

## Campus Network & NIC Selection

CampusStream strictly enforces **local-only network detection** (never curls public IP APIs or probes external latency):

- Inspect detected vs rejected interfaces offline:
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-network.ps1
  ```
- Physical interfaces such as `[8] 以太网` (`10.21.35.181/24`, `100 Mbps`) and `[9] WLAN 4` (`10.21.161.63/21`, dynamic 802.11 PHY) are accepted, while `Meta` TUN (`198.18.0.0/15`), `Sangfor aTrust VNIC`, APIPA (`169.254.0.0/16`), Wi-Fi Direct, Bluetooth, and Loopback (unless `--allow-loopback`) are rejected.
- Force a specific physical NIC on either host or Windows client using `--nic 8` or `--nic "WLAN 4"`.
- See **[`docs/CAMPUS_NETWORK.md`](docs/CAMPUS_NETWORK.md)** for full `IP_UNICAST_IF = 31` route pinning details, cross-subnet discovery, and proxy isolation.

---

## Verified Benchmark & Evaluation Results

### 1. Loopback Latency, CBR Saturation & Preset Switch (`benchmarks/reports/*_latest.json`)

> **Environment Note**: Measured on `127.0.0.1` loopback (`--source testpattern`, `h264_nvenc`, `udp`, `RTX 4060 Laptop GPU`) per M3 verification suite.

| Benchmark | Configuration | Measured Result | Acceptance Target |
|---|---|---|---|
| **E2E Latency (`bench_latency.js`)** | `balanced` (`1080p60`), `240` frames, `0` drops | **`p50 = 11.362 ms`**, `p95 = 13.465 ms`, `mean = 11.584 ms` (`S1=0.562 ms`, `S2=3.718 ms`, `S3=0.537 ms`, `S4=6.047 ms`; Input RTT `p50=0.760 ms`) | `<= 30 ms` (**PASS**) |
| **Bandwidth Saturation (`bench_bandwidth.js`)** | `max` (`1440p60`), `160 Mbps` CBR target | **Wire goodput `160.21 Mbps`** (`100.1%` of 160 Mbps target), `60.16 fps`, `0%` frame loss (`Raw socket baseline: 823.01 Mbps`) | `>= 80%` (**PASS**) |
| **Live Preset Switch (`bench_presets.js`)** | `smooth -> balanced -> ultra -> max` (`351` frames) | `6.14 -> 29.09 -> 71.76 -> 145.05 Mbps`; swap RPC `177.76–232.59 ms`; client gap `8.24–30.25 ms`; **`disconnects = 0`** | `>= 3` presets, `0` disconnects (**PASS**) |

Reproduce anytime:
```powershell
npm.cmd run bench:all
```

### 2. Super Screen (R5) Empirical Evaluation (`docs/SUPER_SCREEN_EVALUATION.md`)

- **Decision**: **`IMPLEMENT`** core Win32 multi-monitor control (`super-screen/display_topology.{py,js}`) and **`DEFER`** bundled `IddCx` virtual display driver installation based on live host gates (`IsAdminElevated=false`, no CampusStream MIT VDD installed, free physical RAM `2.143 GiB < 2.50 GiB`, `1440p60` passes real-time at `125.79 fps` / `2.097x` while `4K@120` `lavfi` throughput fails `< 114 fps` at `92.77 fps`, and active primary display `\\.\DISPLAY1` runs at `59.951 Hz` creating DWM mismatch risk — exact free RAM, throughput, and active display Hz reflect live host state at evaluation time; re-run `npm.cmd run eval:superscreen` to refresh). Third-party `oem165.inf` (`GameViewer Virtual Display Adapter`) is strictly protected and untouched.
- Reproduce anytime:
  ```powershell
  npm.cmd run eval:superscreen
  ```

### 3. Automated Test Suites

```powershell
npm.cmd run test:network      # M1 Node.js network & IP_UNICAST_IF tests
npm.cmd run test:network:py   # M1 Python network tests
.venv\Scripts\python.exe -m pytest unit_tests/host_agent -v  # M2 Python host-agent tests
npm.cmd run test:transport    # M3 Node.js transport & daemon integration tests
npm.cmd run test:clients      # M4 Windows & Mobile PWA client tests (headless Edge WebCodecs)
npm.cmd run test:super-screen # M5 Super Screen, scripts, docs & workspace integrity tests
npm.cmd test                  # Full Node.js runner across M1–M5 (prefer sequential test:network, test:transport, test:clients, test:super-screen for FFmpeg-spawning suites)
```

---

## Documentation & Attribution

- **[`docs/OSS_EVALUATION.md`](docs/OSS_EVALUATION.md)** — Comparison of Sunshine, Apollo, Moonlight-qt/web, RustDesk, MediaMTX, go2rtc, TigerVNC/noVNC, and Win11 Home RDP vs CampusStream.
- **[`docs/CAMPUS_NETWORK.md`](docs/CAMPUS_NETWORK.md)** — Multi-NIC topology, `Meta` TUN `IP_UNICAST_IF = 31` bypass, cross-subnet discovery, and proxy isolation.
- **[`docs/SUPER_SCREEN_EVALUATION.md`](docs/SUPER_SCREEN_EVALUATION.md)** — Live empirical R5 host load/VRAM/NVENC measurements and Go/Defer gates.
- **[`docs/MAC_VERIFICATION.md`](docs/MAC_VERIFICATION.md)** — macOS `arm64` `.app` loopback verification report and blocker status.
- **[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)** — Complete OSS licenses (`Gyan.FFmpeg 9.1` GPL-3.0 out-of-process, `node-forge` BSD-3-Clause, all Node.js & Python dependencies).

---

## Troubleshooting

- **Windows Defender Firewall blocks campus peer connections**: Campus networks often default to the `Public` firewall profile. Allow Node.js (`node.exe`) and Python (`.venv\Scripts\python.exe`) on TCP `48443` and UDP `48444`, or inspect `GET /api/status -> network.firewall`.
- **`WebCodecs` unavailable / `isSecureContext` is false on Mobile**: Ensure you opened `https://` (not `http://`), downloaded `/ca.crt`, and enabled **full Root CA trust** in OS certificate settings.
- **`SECURE_DESKTOP_ACTIVE` or `UIPI_ELEVATION_REQUIRED` when UAC prompt opens**: Standard non-elevated host agents cannot capture UAC Secure Desktop or inject input into elevated windows. Dismiss the UAC prompt or launch the host elevated only when needed.
- **Cross-subnet traffic fails when `Meta` TUN is running**: Ensure you launch via `scripts/start-host.*` / `scripts/start-client.*` (or pass `--nic <ifIndex>`), which pins sockets via `IP_UNICAST_IF = 31` and bypasses `WinINet` proxy env vars (`127.0.0.1:7897`).
- **`ddagrab` capture issues on hybrid laptops**: Ensure `host_daemon.js` targets the primary dGPU display (`dxgiAdapterIdx: 0`, `ddagrabOutputIdx: 0`) and `vendor/ffmpeg/bin/ffmpeg.exe` passes `host-agent/ffmpeg_setup.py --check`.
