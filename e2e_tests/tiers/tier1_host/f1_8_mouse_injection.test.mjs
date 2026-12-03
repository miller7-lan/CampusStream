import {
  assertSendInputOutcome,
  connectAgentTcp,
  getCursorPos,
  getDesktopInfo,
  getWindowFromPoint,
  launchIsolatedTkWindow,
  sleep,
  snapshotWin32State,
} from './_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T1-F1.8-01',
    tier: 1,
    features: ['F1.8'],
    title: 'Safe abs mouse move (buttons=0) and cursor restore',
    description:
      'Snapshots cursor and foreground window, sends abs move to (0.5, 0.5) via SendInput VIRTUALDESK, verifies cursor move on interactive Default desktop (or Win32 ERROR_ACCESS_DENIED on isolated desktop), and restores cursor.',
    timeoutMs: 20000,
    async run(ctx) {
      await snapshotWin32State(ctx);
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);
      const { displays } = await client.rpcOk('list_displays');
      const primary = displays.find((d) => d.isPrimary) ?? displays[0];

      const res = await client.rpcOk('inject_mouse', {
        mode: 'abs',
        xNorm: 0.5,
        yNorm: 0.5,
        buttons: 0,
      });
      assertSendInputOutcome(ctx, res, 1, desk.isInteractiveDefaultDesktop);

      if (desk.isInteractiveDefaultDesktop) {
        await sleep(40);
        const cur = await getCursorPos(ctx);
        const expX = primary.rect.x + Math.round((primary.rect.width - 1) * 0.5);
        const expY = primary.rect.y + Math.round((primary.rect.height - 1) * 0.5);
        ctx.assert.ok(Math.abs(cur.x - expX) <= 2, `Expected x near ${expX}, got ${cur.x}`);
        ctx.assert.ok(Math.abs(cur.y - expY) <= 2, `Expected y near ${expY}, got ${cur.y}`);
        return { metrics: { curX: cur.x, curY: cur.y, expX, expY } };
      }
      return { metrics: { interactiveDesktop: false, sendInputOutcome: res } };
    },
  },
  {
    id: 'T1-F1.8-02',
    tier: 1,
    features: ['F1.8'],
    title: 'Safe rel mouse move (buttons=0) and zero-delta no-op',
    description:
      'Applies relative delta (30, -20) verifying expected=1 and directional cursor shift on Default desktop, plus zero-delta (0, 0) returning sent=0, expected=0.',
    timeoutMs: 20000,
    async run(ctx) {
      await snapshotWin32State(ctx);
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);

      let start = null;
      if (desk.isInteractiveDefaultDesktop) {
        await client.rpcOk('inject_mouse', { mode: 'abs', xNorm: 0.5, yNorm: 0.5, buttons: 0 });
        await sleep(30);
        start = await getCursorPos(ctx);
      }

      const relRes = await client.rpcOk('inject_mouse', { mode: 'rel', dx: 30, dy: -20, buttons: 0 });
      assertSendInputOutcome(ctx, relRes, 1, desk.isInteractiveDefaultDesktop);

      if (desk.isInteractiveDefaultDesktop && start) {
        await sleep(30);
        const moved = await getCursorPos(ctx);
        ctx.assert.ok(moved.x > start.x, `Expected moved.x (${moved.x}) > start.x (${start.x})`);
        ctx.assert.ok(moved.y < start.y, `Expected moved.y (${moved.y}) < start.y (${start.y})`);
      }

      const noop = await client.rpcOk('inject_mouse', { mode: 'rel', dx: 0, dy: 0, buttons: 0 });
      ctx.assert.equal(noop.ok, true);
      ctx.assert.equal(noop.sent, 0);
      ctx.assert.equal(noop.expected, 0);
      return { metrics: { interactiveDesktop: desk.isInteractiveDefaultDesktop, relRes, noop } };
    },
  },
  {
    id: 'T1-F1.8-03',
    tier: 1,
    features: ['F1.8'],
    title: 'Left, right, and middle clicks inside isolated tkinter window',
    description:
      'On Default desktop, confirms WindowFromPoint is the isolated tkinter window before injecting left/right/middle clicks; on isolated desktops, validates button down/up INPUT dispatch without clicking OS UI.',
    timeoutMs: 25000,
    async run(ctx) {
      await snapshotWin32State(ctx);
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);
      ctx.onCleanup(async () => {
        await client.rpc('release_all_keys', {}, 2000).catch(() => {});
      });

      if (!desk.isInteractiveDefaultDesktop) {
        for (const btnName of ['left', 'right', 'middle']) {
          const downRes = await client.rpcOk('inject_mouse', { button: btnName, down: true });
          assertSendInputOutcome(ctx, downRes, 1, false);
          const upRes = await client.rpcOk('inject_mouse', { button: btnName, down: false });
          assertSendInputOutcome(ctx, upRes, 1, false);
        }
        return { metrics: { interactiveDesktop: false, clicksDispatched: 3 } };
      }

      const tkWin = await launchIsolatedTkWindow(ctx);
      const { displays } = await client.rpcOk('list_displays');
      const primary = displays.find((d) => d.isPrimary) ?? displays[0];

      const xNorm = (tkWin.center.x - primary.rect.x) / Math.max(1, primary.rect.width - 1);
      const yNorm = (tkWin.center.y - primary.rect.y) / Math.max(1, primary.rect.height - 1);
      await client.rpcOk('inject_mouse', { mode: 'abs', xNorm, yNorm, buttons: 0 });
      await sleep(60);

      const cur = await getCursorPos(ctx);
      const ptWin = await getWindowFromPoint(ctx, cur.x, cur.y);
      ctx.assert.equal(
        ptWin.rootHwnd,
        tkWin.rootHwnd,
        `Refusing click: WindowFromPoint rootHwnd=${ptWin.rootHwnd} != tkWin.rootHwnd=${tkWin.rootHwnd}`
      );

      for (const [btnName, tkBtn] of [
        ['left', 1],
        ['right', 3],
        ['middle', 2],
      ]) {
        const downRes = await client.rpcOk('inject_mouse', { button: btnName, down: true });
        ctx.assert.equal(downRes.ok, true);
        const upRes = await client.rpcOk('inject_mouse', { button: btnName, down: false });
        ctx.assert.equal(upRes.ok, true);
        await tkWin.waitEvent((e) => e.ev === 'btn_down' && e.button === tkBtn, 3000, `${btnName} down`);
        await tkWin.waitEvent((e) => e.ev === 'btn_up' && e.button === tkBtn, 3000, `${btnName} up`);
      }

      return { metrics: { tkRootHwnd: tkWin.rootHwnd, clicksVerified: 3 } };
    },
  },
  {
    id: 'T1-F1.8-04',
    tier: 1,
    features: ['F1.8'],
    title: 'Vertical wheelY and horizontal wheelX injection',
    description:
      'Verifies vertical wheelY (+-120) and horizontal wheelX (+-120) SendInput construction and delivery inside isolated tkinter window when on Default desktop.',
    timeoutMs: 25000,
    async run(ctx) {
      await snapshotWin32State(ctx);
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);

      let tkWin = null;
      if (desk.isInteractiveDefaultDesktop) {
        tkWin = await launchIsolatedTkWindow(ctx);
        const { displays } = await client.rpcOk('list_displays');
        const primary = displays.find((d) => d.isPrimary) ?? displays[0];
        const xNorm = (tkWin.center.x - primary.rect.x) / Math.max(1, primary.rect.width - 1);
        const yNorm = (tkWin.center.y - primary.rect.y) / Math.max(1, primary.rect.height - 1);
        await client.rpcOk('inject_mouse', { mode: 'abs', xNorm, yNorm, buttons: 0 });
        await sleep(60);

        const cur = await getCursorPos(ctx);
        const ptWin = await getWindowFromPoint(ctx, cur.x, cur.y);
        ctx.assert.equal(ptWin.rootHwnd, tkWin.rootHwnd, 'Cursor must be over isolated tk window');
      }

      const wyDown = await client.rpcOk('inject_mouse', { wheelY: -120 });
      assertSendInputOutcome(ctx, wyDown, 1, desk.isInteractiveDefaultDesktop);
      if (tkWin) await tkWin.waitEvent((e) => e.ev === 'wheel' && e.delta < 0, 3000, 'wheelY -120');

      const wyUp = await client.rpcOk('inject_mouse', { wheelY: 120 });
      assertSendInputOutcome(ctx, wyUp, 1, desk.isInteractiveDefaultDesktop);
      if (tkWin) await tkWin.waitEvent((e) => e.ev === 'wheel' && e.delta > 0, 3000, 'wheelY +120');

      const wxPos = await client.rpcOk('inject_mouse', { wheelX: 120 });
      assertSendInputOutcome(ctx, wxPos, 1, desk.isInteractiveDefaultDesktop);

      const wxNeg = await client.rpcOk('inject_mouse', { wheelX: -120 });
      assertSendInputOutcome(ctx, wxNeg, 1, desk.isInteractiveDefaultDesktop);

      return { metrics: { interactiveDesktop: desk.isInteractiveDefaultDesktop, wheelsTested: 4 } };
    },
  },
  {
    id: 'T1-F1.8-05',
    tier: 1,
    features: ['F1.8'],
    title: 'Held mouse button released by release_all_keys',
    description:
      'Holds left mouse button (safely inside isolated tkinter window on Default desktop) and verifies release_all_keys reports mouseButtonsReleased >= 1.',
    timeoutMs: 25000,
    async run(ctx) {
      await snapshotWin32State(ctx);
      const desk = await getDesktopInfo(ctx);
      const client = await connectAgentTcp(ctx);
      ctx.onCleanup(async () => {
        await client.rpc('release_all_keys', {}, 2000).catch(() => {});
      });

      let tkWin = null;
      if (desk.isInteractiveDefaultDesktop) {
        tkWin = await launchIsolatedTkWindow(ctx);
        const { displays } = await client.rpcOk('list_displays');
        const primary = displays.find((d) => d.isPrimary) ?? displays[0];
        const xNorm = (tkWin.center.x - primary.rect.x) / Math.max(1, primary.rect.width - 1);
        const yNorm = (tkWin.center.y - primary.rect.y) / Math.max(1, primary.rect.height - 1);
        await client.rpcOk('inject_mouse', { mode: 'abs', xNorm, yNorm, buttons: 0 });
        await sleep(60);

        const cur = await getCursorPos(ctx);
        const ptWin = await getWindowFromPoint(ctx, cur.x, cur.y);
        ctx.assert.equal(ptWin.rootHwnd, tkWin.rootHwnd, 'Cursor must be over isolated tk window');
      }

      const holdRes = await client.rpcOk('inject_mouse', { buttons: 1 });
      assertSendInputOutcome(ctx, holdRes, 1, desk.isInteractiveDefaultDesktop);
      if (tkWin) await tkWin.waitEvent((e) => e.ev === 'btn_down' && e.button === 1, 3000, 'left hold');

      const rel = await client.rpcOk('release_all_keys');
      ctx.assert.ok(rel.mouseButtonsReleased >= 1, `Expected mouseButtonsReleased >= 1, got ${rel.mouseButtonsReleased}`);
      if (tkWin) await tkWin.waitEvent((e) => e.ev === 'btn_up' && e.button === 1, 3000, 'left release_all_keys');
      return { metrics: rel };
    },
  },
];
