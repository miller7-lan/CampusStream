# CampusStream E2E Test Report (2026-11-26T10-50-53-713Z)

## Summary KPIs
- **Started At**: `2026-11-26T10:50:53.713Z`
- **Finished At**: `2026-11-26T10:53:27.594Z`
- **Duration**: `153881 ms`
- **Workspace Root**: `D:\agentwork\微开发\campus_remote_desktop`
- **Filters**: `{"tier":1,"feature":null,"filter":null,"timeoutMs":null,"requireFullCoverage":false}`
- **Total**: **104** | **Passed**: **103** | **Failed**: **1** | **Pass Rate**: **99.0%**

## Tier Breakdown
| Tier | Total | Passed | Failed |
|------|------:|-------:|-------:|
| Tier 1 | 104 | 103 | 1 |
| Tier 2 | 0 | 0 | 0 |
| Tier 3 | 0 | 0 | 0 |
| Tier 4 | 0 | 0 | 0 |

## Error Code Breakdown
| Error Code | Count |
|------------|------:|
| `MISSING_ENTRYPOINT` | 0 |
| `TARGET_UNAVAILABLE` | 0 |
| `ASSERTION_FAILED` | 1 |
| `TIMEOUT` | 0 |

## Feature Coverage Matrix
| Feature | Tier 1 | Tier 2 | Tier 3 | Tier 4 | Total |
|---------|-------:|-------:|-------:|-------:|------:|
| F2.1 | 5 | 5 | 4 | 2 | 16 |
| F2.2 | 5 | 5 | 3 | 3 | 16 |
| F2.3 | 5 | 6 | 3 | 3 | 17 |
| F2.4 | 5 | 6 | 3 | 4 | 18 |
| F1.1 | 5 | 5 | 2 | 1 | 13 |
| F1.2 | 5 | 5 | 3 | 4 | 17 |
| F1.3 | 5 | 5 | 2 | 1 | 13 |
| F1.4 | 5 | 5 | 3 | 3 | 16 |
| F1.5 | 5 | 5 | 2 | 2 | 14 |
| F1.6 | 5 | 5 | 2 | 2 | 14 |
| F1.7 | 5 | 5 | 2 | 2 | 14 |
| F1.8 | 5 | 5 | 2 | 2 | 14 |
| F1.9 | 5 | 5 | 3 | 3 | 16 |
| F1.10 | 10 | 6 | 5 | 4 | 25 |
| F1.11a | 5 | 5 | 1 | 1 | 12 |
| F1.11b | 6 | 6 | 2 | 2 | 16 |
| F1.12 | 6 | 6 | 3 | 3 | 18 |
| F1.13 | 6 | 6 | 2 | 2 | 16 |
| F3.1 | 6 | 6 | 1 | 1 | 14 |

## Test Results
| ID | Tier | Features | Status | Error Code | Duration (ms) | Title |
|----|-----:|----------|--------|------------|--------------:|-------|
| `T1-F1.1-01` | 1 | F1.1 | passed | - | 1185 | Enumerate active displays via list_displays |
| `T1-F1.1-02` | 1 | F1.1 | passed | - | 1217 | Primary display bounds and workRect invariants |
| `T1-F1.1-03` | 1 | F1.1 | passed | - | 1524 | Default display selection on start_stream |
| `T1-F1.1-04` | 1 | F1.1 | passed | - | 1419 | Explicit case-insensitive displayId selection |
| `T1-F1.1-05` | 1 | F1.1 | passed | - | 1183 | includeDetached=true superset enumeration check |
| `T1-F1.10-01` | 1 | F1.10 | passed | - | 3165 | Windows Desktop Client local IP_UNICAST_IF bridge binds 127.0.0.1 and pins physical campus NIC |
| `T1-F1.10-02` | 1 | F1.10 | passed | - | 1506 | Windows Desktop Client Edge/Chrome launcher & multi-NIC campusrdp://v1/ pairing flow |
| `T1-F1.10-03` | 1 | F1.10 | passed | - | 1968 | Shared WebCodecs VideoDecoder + OffscreenCanvas Worker renders live video frames |
| `T1-F1.10-04` | 1 | F1.10 | passed | - | 1712 | Shared WebAudio player initializes AudioContext and processes live audio packets |
| `T1-F1.10-05` | 1 | F1.10 | passed | - | 1544 | Windows Desktop Client Pointer Lock (rel mouse) & Keyboard Lock (scancode) forwarding |
| `T1-F1.10-06` | 1 | F1.10 | passed | - | 1249 | Mobile/Tablet PWA responsive viewport (390x844, hasTouch: true) & touch-action: none |
| `T1-F1.10-07` | 1 | F1.10 | passed | - | 1899 | Mobile PWA Direct Touch vs Virtual Trackpad toggle maps tap & swipe to abs vs rel mouse |
| `T1-F1.10-08` | 1 | F1.10 | passed | - | 2059 | Mobile PWA 2-finger scroll, 2-finger right-click tap, and 2-finger pinch zoom gestures |
| `T1-F1.10-09` | 1 | F1.10 | passed | - | 1807 | Mobile PWA floating modifier/function key bar & hidden <textarea> IME text bridge |
| `T1-F1.10-10` | 1 | F1.10 | passed | - | 1547 | Pairing QR code rendering, HTTPS/WSS TLS cert & Root CA .crt download helper |
| `T1-F1.11A-01` | 1 | F1.11a | passed | - | 1172 | ASCII set_clipboard and get_clipboard roundtrip |
| `T1-F1.11A-02` | 1 | F1.11a | passed | - | 1181 | Unicode CJK, emoji, and CRLF multiline clipboard roundtrip |
| `T1-F1.11A-03` | 1 | F1.11a | passed | - | 1196 | Empty string set_clipboard roundtrip |
| `T1-F1.11A-04` | 1 | F1.11a | passed | - | 1172 | Clipboard sequence number monotonicity across writes |
| `T1-F1.11A-05` | 1 | F1.11a | passed | - | 1155 | JSON-escaped quotes and backslashes clipboard roundtrip |
| `T1-F1.11B-01` | 1 | F1.11b | passed | - | 2084 | Live stats HUD displays and updates fps, mbps, e2e_ms, and S1..S4 stages |
| `T1-F1.11B-02` | 1 | F1.11b | passed | - | 1520 | Live quality preset selector UI switches smooth -> balanced -> ultra -> max |
| `T1-F1.11B-03` | 1 | F1.11b | passed | - | 1476 | Remote hotkey capture toggle forwards system/browser shortcuts when enabled |
| `T1-F1.11B-04` | 1 | F1.11b | passed | - | 1588 | Windows Desktop Client bidirectional clipboard UI (client -> host & host -> client) |
| `T1-F1.11B-05` | 1 | F1.11b | passed | - | 1821 | Mobile PWA bidirectional clipboard UI drawer (mobile -> host & host -> mobile) |
| `T1-F1.11B-06` | 1 | F1.11b | passed | - | 2106 | Client telemetry_report feedback loop emits stage timestamps to host |
| `T1-F1.12-01` | 1 | F1.12 | passed | - | 2142 | Host Daemon WSS auth and CR binary video/audio packet framing conformance |
| `T1-F1.12-02` | 1 | F1.12 | passed | - | 2377 | NTP 4-timestamp clock_ping / clock_pong synchronization over WSS |
| `T1-F1.12-03` | 1 | F1.12 | passed | - | 7652 | Stage-by-stage S1..S4 telemetry and <= 30 ms loopback E2E latency SLA |
| `T1-F1.12-04` | 1 | F1.12 | passed | - | 1948 | Dual-channel UDP + WSS endpoint advertisement and local egress without Meta TUN leak |
| `T1-F1.12-05` | 1 | F1.12 | passed | - | 7118 | CBR link saturation benchmark achieves >= 80% of target capacity without crash |
| `T1-F1.12-06` | 1 | F1.12 | passed | - | 6776 | Preset verification benchmark confirms smooth/balanced/ultra/max bitrate & dimension shifts |
| `T1-F1.13-01` | 1 | F1.13 | passed | - | 1 | README.md quickstart, pairing & campus-network guide completeness |
| `T1-F1.13-02` | 1 | F1.13 | passed | - | 5 | THIRD_PARTY_NOTICES.md OSS projects, licenses & local improvements |
| `T1-F1.13-03` | 1 | F1.13 | passed | - | 2 | docs/OSS_EVALUATION.md & docs/CAMPUS_NETWORK.md completeness |
| `T1-F1.13-04` | 1 | F1.13 | passed | - | 6213 | scripts/ one-click scripts syntax check & --help / --dry-run invocation |
| `T1-F1.13-05` | 1 | F1.13 | failed | `ASSERTION_FAILED` | 2 | Parent workspace integrity baseline (18 pre-existing entries intact) |
| `T1-F1.13-06` | 1 | F1.13 | passed | - | 4 | Root manifest (package.json, pyproject.toml) & THIRD_PARTY_NOTICES.md alignment |
| `T1-F1.2-01` | 1 | F1.2 | passed | - | 1958 | Live ddagrab capture and CRPC Annex-B frames |
| `T1-F1.2-02` | 1 | F1.2 | passed | - | 1663 | Monotonic QPC capture and encode timestamps |
| `T1-F1.2-03` | 1 | F1.2 | passed | - | 1819 | Native display capture resolution match |
| `T1-F1.2-04` | 1 | F1.2 | passed | - | 1746 | Deterministic testpattern capture with AUD and Filler stripped |
| `T1-F1.2-05` | 1 | F1.2 | passed | - | 782 | Portable FFmpeg check CLI and raw stdio CRPC smoke test |
| `T1-F1.3-01` | 1 | F1.3 | passed | - | 1620 | secureDesktopActive contract on ddagrab stream start |
| `T1-F1.3-02` | 1 | F1.3 | passed | - | 1465 | Capture monitor never blocks IPC RPC loop |
| `T1-F1.3-03` | 1 | F1.3 | passed | - | 1538 | Input desktop probe stability during ddagrab capture |
| `T1-F1.3-04` | 1 | F1.3 | passed | - | 1805 | ddagrab stop and re-acquire continuity |
| `T1-F1.3-05` | 1 | F1.3 | passed | - | 1790 | Clean shutdown and zero orphaned ffmpeg.exe processes |
| `T1-F1.4-01` | 1 | F1.4 | passed | - | 1505 | Hardware h264_nvenc encoding verification |
| `T1-F1.4-02` | 1 | F1.4 | passed | - | 1487 | Hardware hevc_nvenc encoding verification |
| `T1-F1.4-03` | 1 | F1.4 | passed | - | 1411 | Explicit CPU libx264 software encoding |
| `T1-F1.4-04` | 1 | F1.4 | passed | - | 1516 | auto mode selects NVENC on capable RTX 4060 GPU |
| `T1-F1.4-05` | 1 | F1.4 | passed | - | 1841 | Live ddagrab / 1080p paired with h264_nvenc hardware path |
| `T1-F1.5-01` | 1 | F1.5 | passed | - | 1166 | Preset catalog exposes >= 4 CBR presets ordered by index |
| `T1-F1.5-02` | 1 | F1.5 | passed | - | 1885 | smooth (720p30) and balanced (1080p60) preset streams |
| `T1-F1.5-03` | 1 | F1.5 | passed | - | 1643 | ultra (1440p60, 50 Mbps) CBR preset stream |
| `T1-F1.5-04` | 1 | F1.5 | passed | - | 2470 | max high-bitrate (160 Mbps) CBR stream |
| `T1-F1.5-05` | 1 | F1.5 | passed | - | 1830 | max 120 fps preset configuration |
| `T1-F1.6-01` | 1 | F1.6 | passed | - | 2316 | Live preset escalation smooth -> balanced -> ultra |
| `T1-F1.6-02` | 1 | F1.6 | passed | - | 2025 | Live preset downgrade ultra -> smooth with contiguous seq |
| `T1-F1.6-03` | 1 | F1.6 | passed | - | 1697 | Live bitrate override via set_preset |
| `T1-F1.6-04` | 1 | F1.6 | passed | - | 1756 | On-demand request_idr keyframe recovery |
| `T1-F1.6-05` | 1 | F1.6 | passed | - | 2120 | Live set_preset transition on ddagrab / desktop-resolution stream |
| `T1-F1.7-01` | 1 | F1.7 | passed | - | 1641 | WASAPI loopback open and fast < 500ms stop_stream |
| `T1-F1.7-02` | 1 | F1.7 | passed | - | 1500 | Synthetic 440Hz 10ms Opus audio framing |
| `T1-F1.7-03` | 1 | F1.7 | passed | - | 1449 | Synthetic 20ms Opus audio framing |
| `T1-F1.7-04` | 1 | F1.7 | passed | - | 1724 | Raw PCM s16le 10ms and 20ms exact payload byte sizes |
| `T1-F1.7-05` | 1 | F1.7 | passed | - | 1660 | audioEnabled=false disables audio cleanly while video streams |
| `T1-F1.8-01` | 1 | F1.8 | passed | - | 1553 | Safe abs mouse move (buttons=0) and cursor restore |
| `T1-F1.8-02` | 1 | F1.8 | passed | - | 1537 | Safe rel mouse move (buttons=0) and zero-delta no-op |
| `T1-F1.8-03` | 1 | F1.8 | passed | - | 1517 | Left, right, and middle clicks inside isolated tkinter window |
| `T1-F1.8-04` | 1 | F1.8 | passed | - | 1538 | Vertical wheelY and horizontal wheelX injection |
| `T1-F1.8-05` | 1 | F1.8 | passed | - | 1508 | Held mouse button released by release_all_keys |
| `T1-F1.9-01` | 1 | F1.9 | passed | - | 1250 | Safe VK_SHIFT scancode (0x2A) down and up |
| `T1-F1.9-02` | 1 | F1.9 | passed | - | 1502 | Extended keys (VK_RCONTROL and VK_RIGHT) injection |
| `T1-F1.9-03` | 1 | F1.9 | passed | - | 1550 | Unicode / IME textUtf8 BMP and emoji injection |
| `T1-F1.9-04` | 1 | F1.9 | passed | - | 1143 | release_all_keys clears multiple held modifiers |
| `T1-F1.9-05` | 1 | F1.9 | passed | - | 1456 | stop_stream auto-releases held keys |
| `T1-F2.1-01` | 1 | F2.1 | passed | - | 92 | CLI nic_classifier.js --json --include-rejected classifies campus NICs and excludes TUN/APIPA |
| `T1-F2.1-02` | 1 | F2.1 | passed | - | 2348 | Cross-check nic_classifier.js valid NICs against Windows adapter attributes |
| `T1-F2.1-03` | 1 | F2.1 | passed | - | 86 | CLI --allow-loopback includes 127.0.0.1 while keeping Meta TUN excluded |
| `T1-F2.1-04` | 1 | F2.1 | passed | - | 94 | CLI --sort balanced vs --sort throughput priority ordering |
| `T1-F2.1-05` | 1 | F2.1 | passed | - | 2 | Module API classifyNics & listValidCampusNics across RFC1918 subnets and kinds |
| `T1-F2.2-01` | 1 | F2.2 | passed | - | 163 | IP_UNICAST_IF === 31 across JS, native addon, and Python unicast_pin.py |
| `T1-F2.2-02` | 1 | F2.2 | passed | - | 2 | Pinned UDP socket roundtrip and pinSocketToInterface re-pin verification |
| `T1-F2.2-03` | 1 | F2.2 | passed | - | 2 | connectPinnedTcp bidirectional stream with verifiedIfIndex |
| `T1-F2.2-04` | 1 | F2.2 | passed | - | 2282 | Real campus physical NICs bypass Meta TUN default route via IP_UNICAST_IF |
| `T1-F2.2-05` | 1 | F2.2 | passed | - | 158 | Python unicast_pin.py UDP/TCP pinning and GetBestRoute2 bypass check |
| `T1-F2.3-01` | 1 | F2.3 | passed | - | 1 | Multi-NIC pairing bundle URI/JSON roundtrip and virtual NIC filtering |
| `T1-F2.3-02` | 1 | F2.3 | passed | - | 45 | QR code generation produces terminal, SVG, and valid PNG encoding URI |
| `T1-F2.3-03` | 1 | F2.3 | passed | - | 560 | Parallel endpoint racer prefers udp+wss over wss_only and pre-rejects TUN/APIPA |
| `T1-F2.3-04` | 1 | F2.3 | passed | - | 709 | Live rendezvous.js subprocess registers, resolves by hostId/roomCode, and strips PIN |
| `T1-F2.3-05` | 1 | F2.3 | passed | - | 3 | Opportunistic mDNS announcement/decoding works on same-subnet without leaking PIN |
| `T1-F2.4-01` | 1 | F2.4 | passed | - | 212 | Root CA + LAN leaf SAN cert generation and idempotent ensureLanCerts |
| `T1-F2.4-02` | 1 | F2.4 | passed | - | 73 | HTTPS and WSS TLS handshakes succeed when trusting generated Root CA |
| `T1-F2.4-03` | 1 | F2.4 | passed | - | 39 | Root CA download handler (PEM/DER) and multi-platform trust instructions |
| `T1-F2.4-04` | 1 | F2.4 | passed | - | 98 | buildSanitizedProxyEnv and directFetch bypass trap HTTP_PROXY / NODE_USE_ENV_PROXY=1 |
| `T1-F2.4-05` | 1 | F2.4 | passed | - | 2308 | Zero external IP/latency probes in network/ and route safety classification |
| `T1-F3.1-01` | 1 | F3.1 | passed | - | 1 | docs/SUPER_SCREEN_EVALUATION.md completeness & Go/Defer decision |
| `T1-F3.1-02` | 1 | F3.1 | passed | - | 298 | super-screen/ listDisplays() matches active Windows primary display |
| `T1-F3.1-03` | 1 | F3.1 | passed | - | 419 | attachVirtualDisplay(1920, 1080, 60) honors Go or structured Defer contract |
| `T1-F3.1-04` | 1 | F3.1 | passed | - | 1150 | detachVirtualDisplay(id) cleanly restores topology (or reports deferred state) |
| `T1-F3.1-05` | 1 | F3.1 | passed | - | 297 | setActiveStreamDisplay('\\\\\\\\.\\\\DISPLAY1') selects & persists target display |
| `T1-F3.1-06` | 1 | F3.1 | passed | - | 1192 | oem165.inf (GameViewer Virtual Display Adapter) remains untouched |

## Failures & Diagnostics
### `T1-F1.13-05` — Parent workspace integrity baseline (18 pre-existing entries intact)
- **Error Code**: `ASSERTION_FAILED`
- **Message**: Parent workspace integrity check failed: {"ok":false,"parentWorkspaceRoot":"D:\\agentwork\\微开发","baselineCount":18,"observedCount":5,"campusRemoteDesktopExists":true,"missingEntries":["病例3_早发子宫内膜癌术后低剂量MHT管理","病例4_POI伴经期头痛MHT阶梯换药管理","病例5_全宫切除伴偏头痛改用经皮雌二醇","病例6_MHT停药致异常出血与宫内光团","病例7_长期MHT合并GSM联合普罗雌烯管理","病例8_内膜癌放疗后拒绝全身HRT局用管理","病例9_围绝经期内膜增厚撤退后序贯MHT","病例10_宫颈鳞癌放化疗后MHT多学科协同","病例11_围绝经期子宫腺肌症芬悦宁管理","c65c12a52a58510d747660317bb957f7.png","病例1_例练经典平台填报速贴版.md","病例1_年轻未成熟畸胎瘤术后MHT规范管理.docx","病例2_例练经典平台填报速贴版.md","病例2_早发性卵巢功能不全50岁MHT减量管理.docx","病例大赛投稿计划书.md"],"unexpectedEntries":[{"name":"医学","type":"dir"}],"typeMismatches":[],"modifiedFiles":[],"symlinkEntries":[]} false !== true
- **Original Code**: `ERR_ASSERTION`
```text
AssertionError [ERR_ASSERTION]: Parent workspace integrity check failed: {"ok":false,"parentWorkspaceRoot":"D:\\agentwork\\微开发","baselineCount":18,"observedCount":5,"campusRemoteDesktopExists":true,"missingEntries":["病例3_早发子宫内膜癌术后低剂量MHT管理","病例4_POI伴经期头痛MHT阶梯换药管理","病例5_全宫切除伴偏头痛改用经皮雌二醇","病例6_MHT停药致异常出血与宫内光团","病例7_长期MHT合并GSM联合普罗雌烯管理","病例8_内膜癌放疗后拒绝全身HRT局用管理","病例9_围绝经期内膜增厚撤退后序贯MHT","病例10_宫颈鳞癌放化疗后MHT多学科协同","病例11_围绝经期子宫腺肌症芬悦宁管理","c65c12a52a58510d747660317bb957f7.png","病例1_例练经典平台填报速贴版.md","病例1_年轻未成熟畸胎瘤术后MHT规范管理.docx","病例2_例练经典平台填报速贴版.md","病例2_早发性卵巢功能不全50岁MHT减量管理.docx","病例大赛投稿计划书.md"],"unexpectedEntries":[{"name":"医学","type":"dir"}],"typeMismatches":[],"modifiedFiles":[],"symlinkEntries":[]}

false !== true

    at Object.run (file:///D:/agentwork/%E5%BE%AE%E5%BC%80%E5%8F%91/campus_remote_desktop/e2e_tests/tiers/tier1_ux_sys/f1_13_packaging_integrity.test.mjs:131:18)
    at file:///D:/agentwork/%E5%BE%AE%E5%BC%80%E5%8F%91/campus_remote_desktop/e2e_tests/runner.mjs:352:20
    at process.processTicksAndRejections (node:internal/process/task_queues:104:5)
    at async runWithTimeoutAndCleanup (file:///D:/agentwork/%E5%BE%AE%E5%BC%80%E5%8F%91/campus_remote_desktop/e2e_tests/runner.mjs:206:12)
    at async executeSuite (file:///D:/agentwork/%E5%BE%AE%E5%BC%80%E5%8F%91/campus_remote_desktop/e2e_tests/runner.mjs:351:21)
    at async main (file:///D:/agentwork/%E5%BE%AE%E5%BC%80%E5%8F%91/campus_remote_desktop/e2e_tests/runner.mjs:469:5)
    at async file:///D:/agentwork/%E5%BE%AE%E5%BC%80%E5%8F%91/campus_remote_desktop/e2e_tests/runner.mjs:477:1
```

