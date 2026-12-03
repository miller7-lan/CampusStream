# macOS 本机 `.app` 构建、签名与测试验证报告（`docs/MAC_VERIFICATION.md`）

## 1. 验证结论总览

- **总体状态**：**`v1.5.0` Apple Silicon (`arm64`) `.dmg` 构建、SHA-256 校验、深度签名校验、`--smoke-test` 与挂载启动保活检查均已通过**；Node 全量测试对比基线由 `94/130` 提升至 `139/146`（5 次连跑稳定一致），Mac/跨平台 Python 测试集 `34/34` 通过（6 项 Win32 用例按预期跳过）。因自动化通道受 macOS Seatbelt 沙盒限制或缺少对应授权，**实机桌面双击沙盒启动、麦克风采集回传及 Windows 专用能力均如实标为未验证**。
- **实测环境**：
  - 硬件与系统：Apple Silicon (`arm64`)，`macOS 27.3`（`BuildVersion 26C5047e`，`Darwin 27.3.0 / RELEASE_ARM64_T8132`）
  - 显示器：`Built-in Retina Display`（`1470x956` 点，`2940x1912` 像素，`scale = 2.0`，`60 Hz`，`avfoundationScreenIndex = 0`）
  - 物理网卡：`en0`（`10.16.172.160`，`--smoke-test` 中剔除 16 个非校园物理接口）

---

## 2. DMG 产物、SHA-256、代码签名与启动实测

### 2.1 构建产物与校验和

- **构建脚本**：`scripts/build-mac.sh`（本轮修复了 macOS 系统自带 GNU Bash 3.2.57 在 `set -u` 下展开空数组 `APP_ARGS=()` 报 `APP_ARGS[@]: unbound variable` 的缺陷，改为 `${APP_ARGS[@]+"${APP_ARGS[@]}"}`）
- **项目内构建路径**：`dist/mac/CampusStream-1.5.0-arm64.dmg`
- **发布归档路径**：`~/CampusStream-release/v1.5.0-macos/CampusStream-1.5.0-arm64.dmg`
- **校验文件**：`~/CampusStream-release/v1.5.0-macos/SHA256SUMS.txt`
- **文件大小**：`160M`（`163257774` 字节）
- **SHA-256**：`6e0f7728e91aac63b226a6de4d8a0047221c80f521f105fd15abb2e4f43154b0`
- **校验命令与结果**（日志：`~/CampusStream-release/v1.5.0-macos/logs/sha256-verify.log`）：
  ```text
  $ shasum -a 256 -c SHA256SUMS.txt
  CampusStream-1.5.0-arm64.dmg: OK
  ```

### 2.2 代码签名、依赖隔离与 `Info.plist` 校验

- **挂载与签名校验**（日志：`~/CampusStream-release/v1.5.0-macos/logs/codesign-verify.log`）：
  - 执行 `hdiutil attach ... -readonly -nobrowse -mountpoint <mount>` 后运行：
    `codesign --verify --deep --strict --verbose=2 <mount>/CampusStream.app`
  - 结果：`valid on disk`、`satisfies its Designated Requirement`；内嵌 `Electron Framework.framework`、`ReactiveObjC.framework`、`Squirrel.framework`、`Mantle.framework` 及全部 `CampusStream Helper*.app` 均验证通过。
- **动态库独立性与架构校验**（日志：`~/CampusStream-release/v1.5.0-macos/logs/build-mac.log`）：
  - `lipo -archs` 确认 `darwin_net.node`、`system_audio`、`ffmpeg`、`ffprobe`、`python3` 均为 `arm64`。
  - `otool -L` 确认上述产物零 `/opt/homebrew`、`/usr/local`、`/Users/` 动态库依赖残留。
- **`Info.plist` 权限声明校验**（`logs/build-mac.log`）：
  - 已包含 `NSScreenCaptureUsageDescription`、`NSMicrophoneUsageDescription`、`NSAccessibilityUsageDescription`、`NSLocalNetworkUsageDescription` 与 `NSBonjourServices`（`_campusrdp._udp`）。

### 2.3 挂载 DMG 启动实测结果

在自动化 Seatbelt 沙盒通道中（内核禁止嵌套调用 Chromium `sandbox_init`），分别对挂载点 `<mount>/CampusStream.app/Contents/MacOS/CampusStream` 进行了默认参数启动与 `--no-sandbox` 启动实测（日志：`~/CampusStream-release/v1.5.0-macos/logs/build-mac.log`、`~/CampusStream-release/v1.5.0-macos/logs/dmg-launch.log`）：

| 启动方式 | 实测结果 | 关键输出摘要 |
|---|---|---|
| **默认参数直接启动**（无 `--no-sandbox`，Seatbelt 沙盒内） | **受嵌套沙盒限制退出（exit 133）** | 报错 `sandbox initialization failed: Operation not permitted`、`GPU process isn't usable. Goodbye.`（10 秒保活检查为 `false`）；属 macOS Seatbelt 禁止嵌套 Chromium 沙盒所致 |
| **`CAMPUS_MAC_NO_SANDBOX=1` 运行 `--smoke-test`** | **通过** | `isPackaged: true`、`nicIsolation.ok: true`（仅识别 `en0:10.16.172.160`，剔除 16 个接口）、`launcherUi.ok: true`（3 个标签页）、`hostStart.ok: true`、`viewerStream.ok: true`（`transport: "udp"`, `decoderMode: "annexb"`, `framesRendered: 8`, `1920x1080`, `afterPreset: "smooth"`） |
| **`--no-sandbox` 独立 GUI 启动 10s 保活** | **通过** | 启动后持续存活超过 10 秒（`NOSANDBOX_APP_ALIVE_AFTER_10S=true`），`SIGTERM` 正常退出，`hdiutil detach` 成功弹出镜像 |

---

## 3. 各功能模块实测与未验证项清单

| 功能项 | 当前状态 | 实测依据与说明 |
|---|---|---|
| **DMG 打包、SHA-256、签名、独立运行时与 `--smoke-test`** | **已验证（通过）** | 本轮 `scripts/build-mac.sh` 全 6 步完成；`shasum -c`、`codesign --verify --deep --strict --verbose=2`、`otool -L` 与 `--smoke-test`（`testpattern` UDP 推流至 WebCodecs 渲染 8 帧）均通过 |
| **TCC 屏幕录制 / 辅助功能状态探测** | **已验证（通过）** | 当前会话内 `CGPreflightScreenCaptureAccess() == True`、`CGPreflightPostEventAccess() == True` |
| **AVFoundation 真实屏幕采集 + VideoToolbox H.264/HEVC 编码** | **已验证（通过）** | `pytest-mac.log` 中 `test_capture_darwin.py::DarwinNativeCapture::test_capture_selected_display`（`avfoundation` + `h264_videotoolbox` 真实采集 `Built-in Retina Display`）与 `test_nut_and_annex_b_compatibility`（H.264/HEVC VBR & CBR）通过 |
| **ScreenCaptureKit `system_audio` 音频采集二进制** | **已验证（通过）** | 直接运行 `vendor/mac-native/system_audio` 成功输出 `CSAU` PCM 音频流头；`test_audio_darwin.py` 6/6 通过 |
| **剪贴板 `NSPasteboard` 读写与显示器枚举** | **已验证（通过）** | `test_desktop_darwin.py::test_native_private_pasteboard` 与 `test_native_display_and_permissions` 通过 |
| **Quartz `CGEventPost` 键鼠事件编码** | **仅单元测试验证（真机桌面注入未单独实测）** | `test_desktop_darwin.py::test_native_event_marshalling` 使用 monkeypatch 拦截 `CGEventPost` 校验 Unicode/Retina 坐标与滚轮字段；未在真实桌面上触发实际鼠标点击/键盘注入 |
| **麦克风采集与语音回传（`NSMicrophoneUsageDescription`）** | **未验证** | 本轮未安装/调用 `AVFoundation` 麦克风权限探测，也未进行真实麦克风硬件采集回环 |
| **打包后 `.app` 内真实屏幕+系统音频+键鼠端到端回环** | **未验证** | 本轮 `.app` 内的 `--smoke-test` 使用 `testpattern` 合成画面源；真实屏幕/音频/键鼠模块已分别由独立测试验证，但未在打包 `.app` 内串联运行真屏真音频交互回环 |
| **非沙盒环境下 Finder 双击 `/Applications/CampusStream.app` 与首次 TCC 弹窗流程** | **未验证** | 自动化通道处于 Seatbelt 沙盒内，无法模拟正常桌面双击无 `--no-sandbox` 启动及系统隐私弹窗授权交互 |
| **Windows 端专用能力**（`ddagrab`、NVENC、WASAPI `PyAudioWPatch`、`SendInput`、`IP_UNICAST_IF=31`、PowerShell、`CampusStream.exe`） | **在 Mac 上无法验证** | 依赖 Windows Win32/DXGI/WASAPI/Winsock API 与 NVIDIA NVENC 硬件 |

---

## 4. Node 测试（`npm test`）与上游基线（`3f8fb82`）逐项对照

### 4.1 汇总对比

| 版本 / 测试运行 | 日志文件 | 测试总数 | Suite 数 | 通过 | 失败 | 取消/跳过 | 耗时 |
|---|---|---:|---:|---:|---:|---:|---:|
| **上游基线 `3f8fb82`（macOS 实测）** | `logs/baseline-npm-test.log` | 130 | 20 | 94 | 36 | 0 | 9.53s |
| **当前 `v1.5.0`（macOS 全量并发）** | `logs/npm-test.log`（及连续 5 次回归） | 146 | 23 | 139 | 7 | 0 | 84.97s（5 次范围 84.97s–96.83s） |

### 4.2 上游基线 `3f8fb82` 的 36 项失败 vs 当前 `v1.5.0` 状态逐项对照

1. **原生网卡绑定模块缺失（19 项失败 → 19 项全部通过）**：
   - 基线 `3f8fb82` 在 macOS 上直接加载 Windows PE 二进制 `network/native/win_net_native.node`，导致 `nic_classifier`、`proxy_guard`、`win_client`、`host_daemon_hardening`、`host_daemon_integration`、`udp_pinned_media` 及 `tier5_adversarial/clients_adversarial` 中共 19 个用例报 `ERR_NATIVE_ADDON_LOAD`（`slice is not valid mach-o file`）。
   - 当前 `v1.5.0` 使用 `darwin_net.node` 替代，上述 19 项全部通过。
2. **浏览器发现仅适配 Windows（10 项失败 → 9 项通过，1 项因网络栈差异失败）**：
   - 基线 `3f8fb82` 在 `clients_e2e.test.js`（3 项）与 `clients_adversarial.test.js`（7 项）均报 `AssertionError: Preinstalled Edge or Chrome executable is required`。
   - 当前 `v1.5.0` 适配 macOS Chrome/Edge 发现后，10 项中有 **9 项稳定通过**，仅剩 1 项 **`GAP-R6-1`** 因 macOS 网络栈差异超时（见第 5 节）。
3. **Win32 `unicast_pin` 测试（1 项失败 → 通过/平台适配）**：
   - 基线 `unit_tests/network/unicast_pin.test.js` 因 `win_net_native.node` 加载失败；当前 `v1.5.0` 已通过（且新增 `unit_tests/network/darwin.test.js`、`unit_tests/clients/darwin_client.test.js`、`unit_tests/packaging/darwin_packaging.test.js` 等 macOS 专项测试）。
4. **Windows 专用 PowerShell 与 Win32 显示拓扑测试（6 项失败 → 仍为 6 项失败，预期）**：
   - `unit_tests/super_screen/display_topology_and_eval.test.js`（2 项）：
     1. `Win32DisplayTopologyProvider lists live displays and enforces DEFER gates without touching oem165.inf`（依赖 Win32 `EnumDisplaySettingsEx` 与 `.venv/Scripts/python.exe`）
     2. `JS timeout handlers kill entire Windows process tree (child + grandchild) with zero orphans`（测试复制 `node` 为 `.venv/Scripts/python.exe`，在 macOS 下报 `@rpath/libnode.141.dylib` 加载失败）
   - `unit_tests/super_screen/scripts_and_integrity.test.js`（4 项，macOS 无 Windows `powershell`）：
     3. `All PowerShell scripts in scripts/ pass PS 5.1 AST syntax parsing`
     4. `start-host.{ps1,bat} and start-client.{ps1,bat} support --help and --dry-run with arg passthrough`
     5. `check-network.ps1 runs strictly locally and rejects Meta TUN and APIPA`
     6. `check-workspace-integrity.ps1 passes on real workspace and detects missing, extra, or .agents violations`

---

## 5. `GAP-R6-1` 失败原因与结论

- **用例**：`unit_tests/tier5_adversarial/clients_adversarial.test.js` — `win_client + win_app syncs UI to disconnected on failing nic-select and connect-form + modal cancel while connected (GAP-R6-1)`（`npm-test.log` 耗时 `13669.47ms`，在 `page.waitForFunction(..., { timeout: 10000 })` 处超时）。
- **根因结论（macOS 弱主机网络栈与测试假设不一致，非程序崩溃）**：
  - 该用例在 Case A1 中假设：将 `win_client` 的出站绑定网卡从默认切换到非回环物理网卡 IP（本机为 `en0: 10.16.172.160`）后，向 `127.0.0.1` 发起连接必然失败并使 UI 回落到 `Disconnected`。
  - 在 Windows（强主机/接口隔离行为）下该连接会失败；但在 macOS（BSD 弱主机网络栈）下，内核允许绑定了 `en0` IP 的本地 socket 通过内核本地回环投递路由继续连通 `127.0.0.1`。因此 `nic-select` 切换后连接依然成功保持 `authenticated === true`，导致等待 `authenticated === false` 的 10 秒断言超时。
  - **结论**：这是测试用例针对 Windows 强主机模型的回环断连假设与 macOS 内核路由语义不同所致，不代表 `win_client` / `win_app` 断线同步逻辑存在功能回归。

---

## 6. `host_daemon_integration` 并发失败修复情况

针对全量并发 `npm test` 下 `unit_tests/transport/host_daemon_integration.test.js` 曾出现的必现/偶发失败，已完成以下修复并经连续 5 次全量并发回归验证：

1. **修复内容**：
   - **`unit_tests/transport/host_daemon_integration.test.js`**：
     - 第 2 用例不再在非 Windows 平台调用 `taskkill`（此前报 `spawn taskkill ENOENT`），改为跨平台 `killProcessTree()`（Windows 走 `taskkill /PID ... /T /F`，POSIX 通过 `listDescendantPids()` + `SIGKILL` 清理进程树）。
     - `countFfmpegProcesses()` 在非 Windows 下不再调用 `powershell`（此前静默返回 `0`），也避免扫描其他并发测试启动的全局 `ffmpeg`，改为按当前用例 `agentPid` 记录 `observedFfmpegPids` 并轮询 `process.kill(pid, 0)` 确认零残留。
     - 将第 1 用例中仍在推流期间采样的 `fecShardsSent` 精确相等断言改为单调递增校验（`>=`），使用轮询确认 `streaming === false`，并将帧等待/迟到客户端 IDR 等待上限放宽至 `15000ms` / `10000ms` / `2500ms`（匹配 `smooth` 预设 3000ms GOP）。
   - **`host-agent/capture_encode.py`**：将 `_start_active_worker` 默认 `wait_first_frame_s`（原 `3.0s`）与 `_perform_overlapped_swap` 默认 `wait_s`（原 `2.5s`）均调整为 `6.0s`，缓解多进程并发下的 VideoToolbox/CPU 争用超时。
   - **`transport/ipc_bridge.js`**：将默认 `startupTimeoutMs` 与 `rpcTimeoutMs` 从 `10_000` 调整为 `20_000`，消除全量并发冷启动 Python 时的 `ERR_RPC_TIMEOUT`。
   - **`unit_tests/transport/ws_backpressure.test.js`**：用 `waitForMessages()` 轮询替代固定 `80ms` `setTimeout`。
2. **验证结果**：
   - 修改后连续执行 5 次全量并发 `npm test`，5 次结果完全一致（均为 `146 tests, 23 suites, 139 pass, 7 fail`），`host_daemon_integration.test.js`、`ws_backpressure.test.js` 与 `win_client` 桥接测试 **5/5 全通过**。

---

## 7. Python 测试（`uv run pytest`）与上游基线（`3f8fb82`）逐项对照

| 测试命令 / 范围 | 日志文件 | 基线 `3f8fb82` 结果 | 当前 `v1.5.0` 结果 | 说明 |
|---|---|---|---|---|
| **默认 `uv run pytest`**（`testpaths = ["unit_tests/host_agent"]`） | `baseline-uv-pytest.log` / `uv-pytest.log` | **6 个收集错误，0 项可执行**（`test_agent_ipc.py` 缺 `comtypes`；其余 5 个缺 `pyaudiowpatch` 或调用 `ctypes.WinDLL`） | **5 个 Windows 专用模块收集错误**（`test_audio_capture.py` 缺 `pyaudiowpatch`；`test_clipboard_win32.py`、`test_display_win32.py`、`test_ffmpeg_and_presets.py`、`test_input_win32.py` 调用 `ctypes.WinDLL`） | 当前已解决 `test_agent_ipc.py` 导入时的 `comtypes` 收集阻塞 |
| **`uv run pytest --continue-on-collection-errors`** | `uv-pytest-continue.log` | 无法跑通核心 agent IPC 用例 | **31 passed, 1 failed, 5 collection errors, 8 subtests passed**（15.74s） | 唯一执行期失败为 `test_agent_ipc.py::test_agent_tcp_large_1mib_clipboard_latency_and_escaped_payload`，因其直接 `from clipboard_win32 import get_clipboard, set_clipboard` 触发 `ctypes.WinDLL` 缺失 |
| **Mac + 跨平台专项集**（`test_audio_darwin.py`、`test_capture_darwin.py`、`test_darwin_packaging.py`、`test_desktop_darwin.py`、`test_darwin_pin.py`、`test_unicast_pin.py`、`test_unicast_pin_adversarial.py`） | `pytest-mac.log` | 基线分支无这些 Darwin 专项文件 | **34 passed, 6 skipped, 8 subtests passed, 0 failed**（10.65s） | 6 项 skipped 均为 `test_unicast_pin.py` 中的 Win32 专用测试；Darwin 音视频、打包、桌面与网卡绑定用例全部通过 |

---

## 8. 安装与真机桌面授权提示（供终端用户参考）

1. 打开 `CampusStream-1.5.0-arm64.dmg`，将 `CampusStream.app` 拖入 `/Applications`。
2. 因安装包采用本地 ad-hoc 签名（未经过 Apple 公证），首次在桌面打开前请执行：
   ```bash
   xattr -dr com.apple.quarantine /Applications/CampusStream.app
   open /Applications/CampusStream.app
   ```
3. 作为被控端共享桌面或音频时，请在「系统设置 → 隐私与安全性」为 **`CampusStream.app`**（若系统弹窗指向子进程，则一并授权对应的 **`ffmpeg`**、**`python3`** 或 **`system_audio`**）开启：
   - **屏幕与系统音频录制**（`NSScreenCaptureUsageDescription`）
   - **辅助功能**（`NSAccessibilityUsageDescription`）
   - **麦克风**（`NSMicrophoneUsageDescription`）
   - **本地网络**（macOS 15+ mDNS `_campusrdp._udp` 与局域网直连，`NSLocalNetworkUsageDescription`）
4. 授权修改完成后请完全退出（`Cmd+Q`）并重新打开 `CampusStream.app`。
