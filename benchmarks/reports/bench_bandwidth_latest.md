# CampusStream High-Bitrate Bandwidth Saturation Benchmark

- **Verdict**: **PASS**
- **Bottleneck Classification**: `LOOPBACK_EXCEEDS_NVENC_PRESET_CEILING`
- **Timestamp**: 2026-11-26T10:36:15.834Z
- **Endpoint**: `127.0.0.1` (ifIndex `1`, NIC `Loopback`, Same-Host Local: `true`)
- **Preset Config**: `max` (`2560x1440@60`, target `160 Mbps` CBR, transport `udp`)

## Phase 1 vs Phase 2 Throughput Ceilings

| Metric | Value | Notes |
|---|---:|---|
| Raw Socket Baseline | 883.46 Mbps | 1.0s pinned socket probe (loss 0.00%) |
| Physical NIC Link Speed | N/A (Loopback) | From local NIC adapter attributes |
| Configured CBR Target | 160.00 Mbps | `max` preset target (`presets.json` cap 250 Mbps) |
| Wire Media Goodput | 159.21 Mbps | Measured 40B CR frames |
| VCL Payload Goodput | 159.19 Mbps | Pure Annex-B NAL payload |
| % of Configured Target | 99.5% | Required >= 80% |
| % of Raw Socket Baseline | 18.0% | Same-host loopback short-circuits above 250 Mbps cap |
| % of Physical NIC Link | N/A | Evaluated when physical NIC <= 250 Mbps selected |
| Received FPS | 60.34 fps | Frames: 180, Max Frame: 501.6 KB |
| Frame Loss | 0.000% | UDP incomplete drops: 0 |
