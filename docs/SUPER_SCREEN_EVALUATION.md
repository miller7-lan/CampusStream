# Super Screen (R5) Empirical Feasibility & Load Evaluation

> Generated automatically by `super-screen/evaluate_superscreen.py` at `2026-11-26T00:27:10Z`. All measurements are live empirical readings from this host.

## 1. Executive Decision Summary

- **Virtual Display Driver Installation (`IddCx` / `Virtual-Display-Driver` / `SudoVDA`)**: **`DEFER`**
- **Core Win32 Multi-Monitor Control (`IDisplayTopologyProvider`)**: **`IMPLEMENT`**

Defer bundled IddCx virtual display driver installation; implement Win32 SetDisplayConfig/ChangeDisplaySettingsEx multi-monitor control with objective Go/Defer gates.

### Key Empirical Reasons
- Host runs un-elevated (IsAdminElevated=false); installing/provisioning a UMDF IddCx driver requires Administrator elevation.
- Physical free RAM is 1.872 GiB (< 2.50 GiB minimum threshold) before adding a secondary DWM swapchain.
- No CampusStream MIT IddCx driver is installed; third-party GameViewer oem165.inf is strictly protected and untouched.
- FFmpeg h264_nvenc 4K@120 lavfi benchmark achieved 52.82 fps (< 114.0 fps 0.95x real-time threshold).

---

## 2. Host Environment & Driver Audit

| Metric | Measured Value |
|---|---|
| Hostname / OS | `LAPTOP-ACTJM6T3` / `Windows 11 (10.0.26200)` |
| CPU | `Intel64 Family 6 Model 183 Stepping 1, GenuineIntel` |
| Admin Elevated (`IsAdminElevated`) | `False` |
| Desktop Context | `SessionId=1`, `WinSta=WinSta0`, `ThreadDesktop=exebox-67GVMWAFCSUSPL4HGBM5NEJ6QL`, `InputDesktop=Default` (`isInputDesktop=False`) |
| Physical RAM | Total `15.781 GiB`, Available `1.872 GiB` (`88.1%` used; Go-gate `>= 2.50 GiB`) |
| GPU | `NVIDIA GeForce RTX 4060 Laptop GPU` (Driver `616.56`) |
| GPU VRAM / NVENC | Total `8188 MiB`, Used `2050 MiB`, Free `5907 MiB`, Baseline NVENC Sessions `0` |
| `IddCx.dll` | `C:\Windows\System32\drivers\UMDF\IddCx.dll` (Exists: `True`, Version: `10.0.26100.9549`, Size: `458752` bytes) |
| CampusStream MIT VDD Installed | `False` |
| Attached / Detached Displays | `1` attached / `13` detached |

### Protected Third-Party Virtual Display Drivers (Strictly Untouched)

| INF / Package | Provider | Driver Version | Display Slots | Policy |
|---|---|---|---|---|
| `oem165.inf` (`gamevieweridddriver.inf`) | GameViewer | 15.6.5.199 | 0 attached / 10 detached | Read-Only Protected (`untouched`) |

---

## 3. DWM Refresh Rate Mismatch Analysis

- **Primary Display**: `\\.\DISPLAY1` (`Generic PnP Monitor`) running at `2560x1600 @ 165.04 Hz` (`hz=165`).
- **Supported Modes at Native Resolution**: `[30, 48, 60, 75, 100, 120, 165] Hz`.
- **DWM Composition Impact**: Windows DWM composites the desktop at the primary monitor's active refresh rate (`165.04 Hz`) when extending across mixed-refresh monitors. Attaching a `120 Hz` or `144 Hz` virtual display while the physical panel sits at `~60 Hz` introduces VSync pacing mismatch/micro-stutter (`dwmMismatchRisk=False`) unless the user explicitly switches the physical panel to `120 Hz` first.

---

## 4. Empirical FFmpeg `h264_nvenc` Benchmark Results

- **Binary**: `vendor/ffmpeg/bin/ffmpeg.exe` (`9.1-essentials_build-www.gyan.dev Copyright (c) 2000-2026 the FFmpeg developers`)
- **NVENC Profile**: `-c:v h264_nvenc -preset p1 -tune ull -zerolatency 1 -delay:v 0 -bf 0 -rc cbr`

### 4.1 FFmpeg `lavfi testsrc2` Sustained Throughput (`2.0s` per tier)

| Case | Resolution & FPS | Target Bitrate | Frames | Wall Time | Achieved FPS | Realtime Ratio | Peak VRAM (Delta) | Status |
|---|---|---|---|---|---|---|---|---|
| `1440p60` | 2560x1440 @ 60 Hz | 50 Mbps | 120 | 1.097s | 109.39 fps | 1.823x | 2301 MiB (+251 MiB) | PASS |
| `4k60` | 3840x2160 @ 60 Hz | 100 Mbps | 120 | 1.472s | 81.52 fps | 1.359x | 2504 MiB (+454 MiB) | PASS |
| `4k120` | 3840x2160 @ 120 Hz | 160 Mbps | 240 | 4.544s | 52.82 fps | 0.440x | 2538 MiB (+488 MiB) | FAIL |

### 4.2 CampusStream `VideoCaptureEngine (source=testpattern)` Pipeline Probe

| Case | Resolution & FPS | Target Bitrate | Frames Emitted | Achieved FPS | Encode Latency p50 | Encode Latency p95 |
|---|---|---|---|---|---|---|
| `tp_1440p60` | 2560x1440 @ 60 Hz | 50 Mbps | 82 | 77.01 fps | 5.835 ms | 46.389 ms |
| `tp_4k60` | 3840x2160 @ 60 Hz | 100 Mbps | 75 | 71.52 fps | 15.713 ms | 104.164 ms |
| `tp_4k120` | 3840x2160 @ 120 Hz | 160 Mbps | 104 | 97.81 fps | 93.350 ms | 97.888 ms |

*Note*: At `4K@120` (`3840x2160 @ 120 fps`), a raw YUV420p frame is `11.86 MiB` (`1.42 GB/s` across the `stdin` rawvideo pipe + CPU `TestPatternRing` / `testsrc2` upload), saturating CPU/pipe bandwidth before NVENC hardware itself saturates. `1440p60` (`50 Mbps`) remains comfortably real-time with low encode latency, while `4K@120` fails real-time sustainability on this host.

---

## 5. Objective Go/Defer Gate Matrix

| Gate | Description | Threshold | Measured | Weight | Result |
|---|---|---|---|---|---|
| `adminElevation` | Administrator privilege for UMDF `IddCx` driver install | `true` | `False` | Blocking | **FAIL** |
| `freeRamGiB` | Physical free RAM before adding virtual DWM swapchain | `>= 2.50 GiB` | `1.872 GiB` | Blocking | **FAIL** |
| `freeVramMiB` | GPU free VRAM headroom for 4K NVENC + DWM | `>= 1536 MiB` | `5907 MiB` | Blocking | **PASS** |
| `campusVddDriver` | CampusStream MIT `IddCx` driver installed (never `oem165.inf`) | `true` | `False` | Blocking | **FAIL** |
| `encode4k120Realtime` | FFmpeg `testsrc2` `4K@120` NVENC sustained throughput | `>= 114.0 fps` | `52.82 fps` | Advisory | **FAIL** |
| `dwmRefreshAlignment` | Primary panel vs 120 Hz virtual display VSync alignment | `>= 90 Hz` | `165.04 Hz` | Advisory | **PASS** |

---

## 6. Architecture & Safe Multi-Monitor Path

1. **`super-screen/display_topology.py` & `super-screen/display_topology.js`**: Implements `IDisplayTopologyProvider` (`listDisplays`, `getHostMetrics`, `attachVirtualDisplay`, `detachVirtualDisplay`, `setActiveStreamDisplay`, `switchTopology`).
2. **Existing Multi-Monitor Support**: Supports genuine physical/user-connected multi-monitor enumeration, active stream display switching (`\\.\DISPLAY1..n`), and safe `SetDisplayConfig` (`SDC_VALIDATE` / `SDC_APPLY` without `SDC_ALLOW_CHANGES`) + desktop-context guard (`isInputDesktop`).
3. **Opt-In Future Checklist**: If a user runs elevated (`IsAdminElevated=true`), ensures `>= 2.50 GiB` free physical RAM, aligns primary panel refresh to `120 Hz`, and manually installs an MIT-licensed `IddCx` driver (`Virtual-Display-Driver` or `SudoVDA`), `attachVirtualDisplay` re-evaluates gates dynamically. `oem165.inf` (`GameViewer`) is never modified or piggybacked.

---

## 7. Reproducibility & Process Leak Audit

- **Run Evaluator**: `npm.cmd run eval:superscreen` (or `.venv\Scripts\python.exe super-screen/evaluate_superscreen.py`)
- **Run M5 Tests**: `npm.cmd run test:super-screen`
- **Process Audit**: Pre-existing `ffmpeg.exe` PIDs `[]`, Spawned `6` processes (`[42140, 47744, 46412, 37504, 50364, 44344]`), Post-run `ffmpeg.exe` PIDs `[]`, External background `ffmpeg.exe` PIDs `[]`, **Own Leaked Count = `0`**.
