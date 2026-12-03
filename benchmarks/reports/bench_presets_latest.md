# CampusStream Live Multi-Preset Switch Benchmark

- **Verdict**: **PASS**
- **Timestamp**: 2026-11-26T10:36:23.838Z
- **Session Disconnects**: `0` | **Seq Monotonic**: `true` | **Bitrate Monotonic**: `true`

| Preset | idx | Expected | Observed CR Header | First Frame IDR | Swap RPC (ms) | Client Gap (ms) | Measured FPS | Wire Mbps |
|---|---:|---|---|---|---:|---:|---:|---:|
| smooth | 0 | 1280x720@30 | 1280x720@30 (idx=0) | true | - | 22.12 | 30.78 | 5.61 |
| balanced | 1 | 1920x1080@60 | 1920x1080@60 (idx=1) | true | 151.19 | 7.40 | 60.66 | 26.21 |
| ultra | 2 | 2560x1440@60 | 2560x1440@60 (idx=2) | true | 176.48 | 10.12 | 60.53 | 64.06 |
| max | 3 | 2560x1440@60 | 2560x1440@60 (idx=3) | true | 175.34 | 18.50 | 60.37 | 125.26 |
