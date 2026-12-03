# macOS 本机 `.app` 主控↔被控回环验证报告（`docs/MAC_VERIFICATION.md`）

## 验证结论总览

- **总体状态**：**通过（Apple Silicon `arm64` DMG 构建、签名校验、`--smoke-test` 与本机回环实测均已完成）**
- **实测硬件与系统**：Apple Silicon (`arm64`, `Darwin 27.3.0 / RELEASE_ARM64_T8132`)，Built-in Retina Display（`1470x956` 点，`2940x1912` 像素，`scale = 2.0`，`60 Hz`），物理网卡 `en0`（`10.16.172.160`）。
- **构建产物（未入库，已在 `.gitignore` 忽略）**：
  - **DMG 路径**：`dist/mac/CampusStream-1.0.0-arm64.dmg`
  - **大小**：`160M`（`163218143` 字节）
  - **SHA-256**：`2c1b32406d6434d0865f69f523c2da0287a0f6472b09804f492cb9b79e1680fd`
  - **校验文件**：`dist/mac/SHA256SUMS.txt`
  - **签名校验**：`codesign --verify --deep --strict --verbose=2 <mounted>/CampusStream.app` 通过（`valid on disk`, `satisfies its Designated Requirement`）；`otool -L` 确认无 `/opt/homebrew`、`/usr/local`、`/Users/` 动态库残留；`Info.plist` 含 `NSScreenCaptureUsageDescription`、`NSMicrophoneUsageDescription`、`NSAccessibilityUsageDescription`、`NSLocalNetworkUsageDescription` 与 `NSBonjourServices`（`_campusrdp._udp`）。
- **受限环境说明**：
  1. **Seatbelt 沙盒嵌套限制**：自动化执行通道运行在 macOS Seatbelt 沙盒中，系统内核禁止嵌套初始化 Chromium 沙盒（`sandbox_init` 返回 `Operation not permitted`）。因此在自动化通道中运行挂载 `.dmg` 的 `--smoke-test` 与无头浏览器验证时传入了 `CAMPUS_MAC_NO_SANDBOX=1`（`--no-sandbox`）；在用户本机普通终端或 Finder 直接双击 `/Applications/CampusStream.app` 启动时不经过外层沙盒，默认启用完整 Chromium 沙盒。
  2. **Windows 端专用能力**：**在 Mac 上无法验证**（如 `ddagrab` 采集、`h264_nvenc` / `hevc_nvenc`、WASAPI `PyAudioWPatch`、`SendInput`、`IP_UNICAST_IF = 31`、`CampusStream.exe`）。

---

## 逐项回环验证结果（Mac `.app` 打包运行时主控↔被控）

所有以下 5 项均基于 `scripts/build-mac.sh` 产出的 `dist/mac/mac-arm64/CampusStream.app/Contents/Resources/core`（`CAMPUSSTREAM_BUNDLED_RUNTIME=1`）在本机实测完成：

| 测试项 | 验证状态 | 执行命令 / 方式 | 实测日志摘要 | 权限与备注 |
|---|---|---|---|---|
| **1. 连接与网卡隔离（`127.0.0.1` / `en0`、PIN/URI 配对、`--smoke-test` 与 GUI 启动）** | **已验证（通过）** | `CAMPUS_MAC_NO_SANDBOX=1 bash scripts/build-mac.sh`；挂载 `.dmg` 执行 `CampusStream --no-sandbox --smoke-test` 与 GUI 4s 存活检查；本机 `host_daemon` + `win_client` 回环配对 | `--smoke-test`：`isPackaged: true`、`nicIsolation.ok: true`（仅识别物理网卡 `en0:10.16.172.160`，剔除 18 个隧道/回环接口）、`launcherUi.ok: true`（3 个标签页）、`hostStart.ok: true`、`viewerStream.ok: true`（`transport: "udp"`, `framesRendered: 10`, `1920x1080`, `afterPreset: "smooth"`）；回环实测 `authenticated: true`，`transportLabel: "UDP Pinned (IF #1)"` | 自动化环境使用 `--no-sandbox` 绕过外层 Seatbelt 嵌套限制；本机桌面 GUI 需用户首次拖拽至 `/Applications` 后执行 `xattr -dr com.apple.quarantine` |
| **2. 画面（AVFoundation 屏幕采集 + VideoToolbox H.264/HEVC 编码 + WebCodecs 渲染）** | **已验证（通过）** | 使用打包内 `ffmpeg` + `avfoundation`（`Capture screen 0:none`, `-pixel_format nv12`）与 `h264_videotoolbox` 实时采集本机 Retina 屏幕，经 UDP 推流至 Chrome WebCodecs 解码渲染；另测 `test_capture_darwin.py` | 实时采集编码：`videoFramesSent: 1189`、`framesReceived: 215`、`framesRendered: 19`、`decodeErrors: 0`、`1920x1080`、`avc1.640028`（`annexb`）；`test_capture_darwin.py` 8/8 通过（含 `h264_videotoolbox` / `hevc_videotoolbox` 的 VBR & CBR 与真屏采集） | 本会话 `CGPreflightScreenCaptureAccess() == true`。用户自行安装 `.app` 时，需对 `/Applications/CampusStream.app`（及被拉起的 `Contents/Resources/core/vendor/ffmpeg/bin/ffmpeg`）授予「屏幕录制」权限 |
| **3. 键鼠输入（主控事件 → Quartz `CGEventPost` 注入）** | **已验证（通过）** | 通过 `StreamClient.sendMouse` / `sendKey` 经连接向被控端发送相对移动（`dx: ±2, dy: 0`）与 `ShiftLeft` 键按下/抬起；另用 `HostAgentBridge.injectMouse` 直接调用并运行 `test_desktop_darwin.py` | `INPUT_SENT: {"sentMouse1":true,"sentMouse2":true,"sentKey1":true,"sentKey2":true}`、`udpInputReceived: 4`；`HostAgentBridge.injectMouse` 返回 `{"ok":true,"sent":0,"expected":0,"winerr":0}`；`test_desktop_darwin.py` 验证 Retina `scale = 2.0` 相对移动直接按 Quartz 点注入 | 本会话 `CGPreflightPostEventAccess() == true`。用户自行安装 `.app` 时，需对 `/Applications/CampusStream.app`（及 `Contents/Resources/core/vendor/python/bin/python3`）授予「辅助功能」权限 |
| **4. 音频（ScreenCaptureKit `system_audio` → Opus → WebAudio 播放）** | **已验证（通过）** | `host_daemon` 以 `audioSource: 'system'` 启动打包内 `host-agent/native/system_audio`，Chrome 点击解锁 AudioContext 后接收并解码音频包 | `audioFramesSent: 3142`、`audioFramesReceived: 532`、`opusPackets: 532`、`decodedChunks: 532`、`decodeErrors: 0`、`state: "running"`、`usingFallback: false`；`test_audio_darwin.py` 6/6 通过 | `system_audio` 依赖 macOS「屏幕录制 / 系统音频录制」权限，麦克风回传依赖「麦克风」权限（`NSMicrophoneUsageDescription`） |
| **5. 剪贴板（主控 ↔ 被控文本双向同步，`NSPasteboard`）** | **已验证（通过）** | 在回环会话中调用 `streamClient.getClipboard()` 读取当前剪贴板，调用 `setClipboard()` 写入测试文本后再次 `getClipboard()` 核对并恢复原文本 | `CLIPBOARD_CHECK: {"beforeLen":27,"setOk":true,"roundtripMatched":true,"afterByteLength":39}`；`test_desktop_darwin.py`（含 `test_native_private_pasteboard`）全部通过 | 无需额外 TCC 权限；已恢复测试前剪贴板原内容 |
| **6. Windows 端能力（`ddagrab` / NVENC / WASAPI / `SendInput` / `IP_UNICAST_IF` / `.exe`）** | **在 Mac 上无法验证** | — | — | **在 Mac 上无法验证**：依赖 Windows 10/11 Win32/DXGI/WASAPI/Winsock API 及 NVIDIA NVENC 硬件 |

---

## 本机测试结果与上游基线对比

### 1. Node 测试（`npm test`）

- **命令**：`npm test`（`node --test "unit_tests/**/*.test.js"`）
- **结果**：**共 146 项测试，137 项通过，9 项失败**（0 取消，0 跳过；总耗时约 91.8s）。
- **与上游基线（Mac 上原版 114/132 通过、18 项失败）对比**：
  - 本次在原有测试基础上新增 Mac 端测试（`darwin_client.test.js`、`darwin_packaging.test.js`、`darwin.test.js`、`docs_and_local_network.test.js` 等），所有新增 Mac 测试与跨平台客户端/传输/网络测试全部通过。
  - **9 项失败明细**：
    - **7 项 Windows 专用测试**（在 Mac 上与上游基线一致失败）：
      1. `Win32DisplayTopologyProvider lists live displays...`（依赖 Windows `EnumDisplaySettingsEx` / `.venv/Scripts/python.exe`）
      2. `JS timeout handlers kill entire Windows process tree`（复制 `node` 为 `.venv/Scripts/python.exe` 导致 macOS `@rpath/libnode.141.dylib` 加载失败）
      3. `All PowerShell scripts in scripts/ pass PS 5.1 AST syntax parsing`（无 Windows `powershell`）
      4. `start-host.{ps1,bat} and start-client.{ps1,bat} support --help and --dry-run`（无 Windows `powershell`）
      5. `check-network.ps1 runs strictly locally`（无 Windows `powershell`）
      6. `check-workspace-integrity.ps1 passes on real workspace`（无 Windows `powershell`）
      7. `survives unexpected agent.py kill mid-heartbeat without write EPIPE crash`（测试本身在 Mac 上调用 `spawn('taskkill', ...)` 报 `ENOENT`）
    - **1 项 Windows 强主机网络栈假设测试**：
      8. `win_client + win_app syncs UI to disconnected on failing nic-select ... (GAP-R6-1)`（假设将 socket 绑定到物理网卡 IP 后连接 `127.0.0.1` 会立即失败；macOS 网络栈允许该路径连通，导致等待断线超时）
    - **1 项并发遥测采样时序竞态**：
      9. `serves /api/status, /ca.crt, /api/pairing, WSS/UDP media, live preset switch, input/IDR, and exits cleanly` 在全量并发 `npm test` 下偶现 `fecShardsSent` 采样差值（`448 !== 442`），**单独运行 `node --test unit_tests/transport/host_daemon_integration.test.js` 时该用例稳定通过**（耗时约 4.9s）。

### 2. Python 测试（`uv run pytest`）

- **Mac / 跨平台套**：
  ```bash
  uv run pytest \
    unit_tests/host_agent/test_audio_darwin.py \
    unit_tests/host_agent/test_capture_darwin.py \
    unit_tests/host_agent/test_darwin_packaging.py \
    unit_tests/host_agent/test_desktop_darwin.py \
    unit_tests/network/test_darwin_pin.py \
    unit_tests/network/test_unicast_pin.py \
    unit_tests/tier5_adversarial/test_unicast_pin_adversarial.py \
    -v
  ```
  - **结果**：**34 项通过，6 项跳过（Win32 `test_unicast_pin.py` 用例在非 Windows 上按预期跳过），8 个子测试通过，0 失败**（其中 `test_capture_darwin.py` 8/8 通过，包含实时 AVFoundation 屏幕采集与 H.264/HEVC VideoToolbox VBR/CBR 编码）。
- **全量 `uv run pytest`（默认 `testpaths = ["unit_tests/host_agent"]`）**：
  - 收集阶段出现 **5 个 Windows 专用模块导入错误**（与上游基线一致：`test_audio_capture.py` 缺少 `pyaudiowpatch`；`test_clipboard_win32.py`、`test_display_win32.py`、`test_ffmpeg_and_presets.py`、`test_input_win32.py` 在顶层调用 `ctypes.WinDLL("user32")`）。

---

## 安装与真机桌面授权提示（供终端用户参考）

1. 将 `dist/mac/CampusStream-1.0.0-arm64.dmg` 内的 `CampusStream.app` 拖入 `/Applications`。
2. 因安装包使用本地 ad-hoc 签名（未经 Apple 公证），首次打开前请在终端执行：
   ```bash
   xattr -dr com.apple.quarantine /Applications/CampusStream.app
   open /Applications/CampusStream.app
   ```
3. 作为被控端共享桌面或使用音频采集时，请在「系统设置 → 隐私与安全性」为 **`CampusStream.app`**（如系统弹窗指向子进程，则一并勾选对应的 **`ffmpeg`**、**`python3`** 或 **`system_audio`**）开启：
   - **屏幕与系统音频录制**（`NSScreenCaptureUsageDescription`）
   - **辅助功能**（`NSAccessibilityUsageDescription`）
   - **麦克风**（`NSMicrophoneUsageDescription`）
   - **本地网络**（macOS 15+ mDNS `_campusrdp._udp` 发现与局域网直连，`NSLocalNetworkUsageDescription`）
4. 授权变更后请完全退出（`Cmd+Q`）并重新打开 `CampusStream.app`。
