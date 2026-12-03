import { connectAgentTcp } from './_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T1-F1.1-01',
    tier: 1,
    features: ['F1.1'],
    title: 'Enumerate active displays via list_displays',
    description:
      'Invokes list_displays over CRPC TCP and verifies at least one attached display with complete geometry, DPI, scale, refresh rate, and primary metadata.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const res = await client.rpcOk('list_displays');
      ctx.assert.ok(Array.isArray(res.displays), 'displays must be an array');
      ctx.assert.ok(res.displays.length >= 1, 'Expected at least 1 active display');
      for (const d of res.displays) {
        ctx.assert.equal(typeof d.id, 'string');
        ctx.assert.ok(d.id.length > 0, 'display.id must be non-empty');
        ctx.assert.equal(typeof d.name, 'string');
        ctx.assert.ok(d.rect && typeof d.rect.width === 'number' && typeof d.rect.height === 'number');
        ctx.assert.ok(d.workRect && typeof d.workRect.width === 'number');
        ctx.assert.ok(typeof d.dpi === 'number' && d.dpi > 0);
        ctx.assert.ok(typeof d.scale === 'number' && d.scale > 0);
        ctx.assert.ok(typeof d.hz === 'number' && d.hz > 0);
        ctx.assert.equal(typeof d.isPrimary, 'boolean');
        ctx.assert.equal(d.attached, true, 'Default list_displays must only return attached displays');
      }
      return { metrics: { displayCount: res.displays.length } };
    },
  },
  {
    id: 'T1-F1.1-02',
    tier: 1,
    features: ['F1.1'],
    title: 'Primary display bounds and workRect invariants',
    description:
      'Verifies exactly one display is marked isPrimary=true and its workRect fits inside rect with positive dimensions and refresh rate.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const res = await client.rpcOk('list_displays');
      const primaries = res.displays.filter((d) => d.isPrimary === true);
      ctx.assert.equal(primaries.length, 1, `Expected exactly 1 primary display, got ${primaries.length}`);
      const p = primaries[0];
      ctx.assert.ok(p.rect.width > 0 && p.rect.height > 0, 'Primary rect dimensions must be positive');
      ctx.assert.ok(p.hz > 0 && p.hzExact > 0, 'Primary refresh rates must be positive');
      ctx.assert.ok(p.workRect.x >= p.rect.x, 'workRect.x must be >= rect.x');
      ctx.assert.ok(p.workRect.y >= p.rect.y, 'workRect.y must be >= rect.y');
      ctx.assert.ok(
        p.workRect.x + p.workRect.width <= p.rect.x + p.rect.width,
        'workRect right edge must fit inside rect'
      );
      ctx.assert.ok(
        p.workRect.y + p.workRect.height <= p.rect.y + p.rect.height,
        'workRect bottom edge must fit inside rect'
      );
      return { metrics: { primaryId: p.id, width: p.rect.width, height: p.rect.height, hz: p.hz } };
    },
  },
  {
    id: 'T1-F1.1-03',
    tier: 1,
    features: ['F1.1'],
    title: 'Default display selection on start_stream',
    description:
      'Omits displayId in start_stream and confirms host-agent selects the primary display ID and delivers video frames.',
    timeoutMs: 20000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const { displays } = await client.rpcOk('list_displays');
      const primary = displays.find((d) => d.isPrimary) ?? displays[0];

      const started = await client.rpcOk(
        'start_stream',
        { presetId: 'smooth', source: 'ddagrab', audioEnabled: false },
        12000
      );
      ctx.assert.equal(started.video.ok, true);
      ctx.assert.equal(started.video.displayId, primary.id);

      if (!started.video.secureDesktopActive) {
        const frames = await client.waitForVideoFrames(2, 6000);
        ctx.assert.ok(frames.length >= 2);
      }
      await client.rpcOk('stop_stream');
      return { metrics: { selectedDisplayId: started.video.displayId } };
    },
  },
  {
    id: 'T1-F1.1-04',
    tier: 1,
    features: ['F1.1'],
    title: 'Explicit case-insensitive displayId selection',
    description:
      'Passes lowercase primary displayId to start_stream and verifies canonical case displayId resolution and frame streaming.',
    timeoutMs: 20000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const { displays } = await client.rpcOk('list_displays');
      const primary = displays.find((d) => d.isPrimary) ?? displays[0];

      const started = await client.rpcOk(
        'start_stream',
        {
          displayId: primary.id.toLowerCase(),
          presetId: 'smooth',
          source: 'ddagrab',
          audioEnabled: false,
        },
        12000
      );
      ctx.assert.equal(started.video.ok, true);
      ctx.assert.equal(started.video.displayId, primary.id);
      if (!started.video.secureDesktopActive) {
        const frames = await client.waitForVideoFrames(2, 6000);
        ctx.assert.ok(frames.length >= 2);
      }
      await client.rpcOk('stop_stream');
      return { metrics: { resolvedDisplayId: started.video.displayId } };
    },
  },
  {
    id: 'T1-F1.1-05',
    tier: 1,
    features: ['F1.1'],
    title: 'includeDetached=true superset enumeration check',
    description:
      'Compares list_displays(includeDetached=false) and list_displays(includeDetached=true) to confirm active IDs form a subset with valid attached flags.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      const active = await client.rpcOk('list_displays', { includeDetached: false });
      const all = await client.rpcOk('list_displays', { includeDetached: true });
      ctx.assert.ok(all.displays.length >= active.displays.length);
      const allById = new Map(all.displays.map((d) => [d.id, d]));
      for (const d of active.displays) {
        const match = allById.get(d.id);
        ctx.assert.ok(match, `Active display ${d.id} missing when includeDetached=true`);
        ctx.assert.equal(match.attached, true);
      }
      for (const d of all.displays) {
        ctx.assert.equal(typeof d.attached, 'boolean');
      }
      return { metrics: { activeCount: active.displays.length, totalCount: all.displays.length } };
    },
  },
];
