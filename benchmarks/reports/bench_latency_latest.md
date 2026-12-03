# CampusStream Latency Benchmark Report

- **Verdict**: **PASS** (Threshold: `<= 30 ms` p50 & p95)
- **Timestamp**: 2026-11-26T10:36:08.268Z
- **Source / Preset / Transport / Encoder / Decoder**: `testpattern` / `balanced` / `udp` / `auto` / `pyav`
- **Endpoint**: `127.0.0.1:59771` (UDP `53375`, ifIndex `1`)
- **Decoded Frames**: `240` (errors: `0`, dropped UDP: `0`)
- **Clock Calibration**: offset `0.019 ms`, WS RTT `0.260 ms` (16 samples)

| Stage | min (ms) | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | mean (ms) |
|---|---:|---:|---:|---:|---:|---:|
| S1 (Capture) | 0.410 | 0.487 | 1.069 | 1.439 | 1.874 | 0.593 |
| S2 (Encode) | 3.116 | 3.478 | 4.122 | 4.538 | 4.657 | 3.539 |
| S_ipc (Host IPC + Queue) | 0.209 | 0.257 | 0.315 | 0.426 | 0.480 | 0.266 |
| S3 (Network One-Way) | 0.433 | 0.497 | 0.639 | 0.737 | 0.943 | 0.516 |
| S4 (Client Decode) | 5.058 | 5.474 | 5.987 | 6.248 | 6.392 | 5.510 |
| E2E (Total) | 9.557 | 10.337 | 11.576 | 11.951 | 12.618 | 10.423 |
| Input RTT | 0.493 | 0.681 | 1.579 | 1.831 | 1.837 | 0.784 |
