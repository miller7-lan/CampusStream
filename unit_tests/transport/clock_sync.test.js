import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ClockSyncEstimator,
  TelemetryTracker,
  computeClockSyncSample,
  hostNowUs,
  summarizeMs,
} from '../../transport/clock_sync.js';

describe('transport/clock_sync (BigInt NTP 4-timestamp sync & S1..S4 TelemetryTracker)', () => {
  it('computes exact positive and negative clock offset with BigInt precision', () => {
    // True host = client + 50_000 us, network one-way = 1_200 us
    const sPos = computeClockSyncSample({
      clientSendUs: 1_000_000n,
      hostRecvUs: 1_051_200n,
      hostSendUs: 1_051_300n,
      clientRecvUs: 1_002_500n,
    });
    assert.equal(sPos.rttUs, 2400n);
    assert.equal(sPos.offsetUs, 50_000n);

    // Negative skew: host = client - 120_000 us
    const sNeg = computeClockSyncSample({
      clientSendUs: 2_000_000n,
      hostRecvUs: 1_881_000n,
      hostSendUs: 1_881_200n,
      clientRecvUs: 2_002_200n,
    });
    assert.equal(sNeg.rttUs, 2000n);
    assert.equal(sNeg.offsetUs, -120_000n);
  });

  it('filters asymmetric RTT spikes using lowest-RTT 50% median offset', () => {
    const est = new ClockSyncEstimator({ maxSamples: 12 });
    const trueOffset = 40_000n;

    // 6 clean samples (RTT = 1000 us)
    for (let i = 0; i < 6; i += 1) {
      const t1 = BigInt(10_000_000 + i * 100_000);
      const t2 = t1 + trueOffset + 500n;
      const t3 = t2 + 50n;
      const t4 = t1 + 1050n;
      est.addSample({ clientSendUs: t1, hostRecvUs: t2, hostSendUs: t3, clientRecvUs: t4 });
    }
    // 2 asymmetric spike outliers (one-way downstream stall of +80_000 us -> skewed offset)
    for (let i = 0; i < 2; i += 1) {
      const t1 = 20_000_000n;
      const t2 = t1 + trueOffset + 500n;
      const t3 = t2 + 50n;
      const t4 = t1 + 81_050n;
      est.addSample({ clientSendUs: t1, hostRecvUs: t2, hostSendUs: t3, clientRecvUs: t4 });
    }

    const res = est.getEstimate();
    assert.equal(res.sampleCount, 8);
    assert.equal(res.usedCount, 4);
    assert.equal(res.offsetUs, 40_000n);

    const transit = est.computeOneWayTransitUs(1_001_000n, 1_040_200n);
    assert.equal(transit.clampedUs, 800n);
  });

  it('joins host frame timings with client telemetry_report to compute S1..S4 & E2E', () => {
    const tracker = new TelemetryTracker({ capacity: 64, exposeLimit: 32, windowMs: 2000 });
    tracker.recordHostFrame(
      {
        seq: 10,
        presetId: 'balanced',
        codec: 'h264',
        width: 1920,
        height: 1080,
        fps: 60,
        isKeyframe: true,
        payloadBytes: 50_000,
        tCapUs: 10_000_000n,
        tEncStartUs: 10_000_800n,
        tEncEndUs: 10_004_300n,
      },
      10_004_600n,
      50_040,
      1000
    );

    const joined = tracker.ingestClientReport(
      {
        frameSeq: 10,
        tRecvUs: 10_005_600n,
        tDecUs: 10_010_600n,
        tRenUs: 10_011_100n,
        clockOffsetUs: 0,
        rttUs: 1500,
      },
      1010
    );

    assert.equal(joined.s1Ms, 0.8);
    assert.equal(joined.s2Ms, 3.5);
    assert.equal(joined.ipcMs, 0.3);
    assert.equal(joined.s3Ms, 1);
    assert.equal(joined.s4Ms, 5.5);
    assert.equal(joined.e2eMs, 11.1);

    const summary = tracker.getSummary(1010);
    assert.equal(summary.stages.s1CaptureMs, 0.8);
    assert.equal(summary.stages.s2EncodeMs, 3.5);
    assert.equal(summary.stages.e2eMs, 11.1);
    assert.equal(summary.video.framesSent, 1);

    const stats = summarizeMs([1, 2, 3, 4, 5]);
    assert.equal(stats.p50, 3);
    assert.equal(stats.min, 1);
    assert.equal(stats.max, 5);
    assert.ok(hostNowUs() > 0n);
  });
});
