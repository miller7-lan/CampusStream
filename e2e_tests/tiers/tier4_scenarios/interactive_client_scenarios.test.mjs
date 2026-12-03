import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  assertCleanBrowserSession,
  assertNoHorizontalOverflow,
  authenticateWss,
  dispatchTwoFingerScroll,
  dispatchTwoFingerTap,
  getDesktopInfo,
  getWindowFromPoint,
  invokeSuperScreenAction,
  launchIsolatedTkWindow,
  openDesktopClientClean,
  recvCr40AudioFrames,
  requireTargets,
  setupDaemonClipboardRestore,
  snapshotOem165State,
  snapshotWin32State,
  startHostDaemon,
  startWinClientBridge,
  waitForCondition,
} from '../tier3_pairwise/_t3_t4_helpers.mjs';
import { directFetch } from '../../../network/proxy_guard.js';

export const tests = [
  {
    id: 'T4-SCEN-05',
    tier: 4,
    features: ['F1.7', 'F1.8', 'F1.9', 'F1.10', 'F1.11a', 'F1.11b'],
    title: 'Windows-to-Windows interactive productivity (mouse/keyboard/IME, clipboard, audio, HUD)',
    description:
      'Runs full Windows Desktop Client session via win_client.js pinned bridge against host_daemon.js, exercising live HUD, 40B CR 0x02 audio unlock, bidirectional Win32 clipboard UI, mouse/key input, and Ctrl+Alt+Shift+Q escape.',
    timeoutMs: 60000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const snap = await snapshotWin32State(ctx);

      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        audioSource: 'synthetic',
        preset: 'smooth',
      });

      const { conn: diagConn, authOk: diagAuth } = await authenticateWss(ctx, daemon.wssUrl, {
        pin: daemon.pin,
        mediaTransport: 'wss',
        ca: daemon.caCertPem,
        rejectUnauthorized: true,
      });
      await setupDaemonClipboardRestore(ctx, diagConn);

      const diagAudio = await recvCr40AudioFrames(ctx, diagConn, { minCount: 3, timeoutMs: 8000 });
      ctx.assert.equal(diagAudio[0].sampleRate, 48000);
      ctx.assert.equal(diagAudio[0].channels, 2);

      const pairingRes = await directFetch(`${daemon.httpsUrl}/api/pairing`, {
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
      });
      const pairing = await pairingRes.json();

      const bridge = await startWinClientBridge(ctx, {
        uri: pairing.uri,
        caFile: daemon.caCertPath,
        nic: '127.0.0.1',
        transport: 'udp',
        allowLoopback: true,
      });

      const session = await openDesktopClientClean(ctx, bridge.localUrl, { headless: true });
      const { page } = session;

      const state = await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusWinApp?.getState?.());
          if (!st || !st.authenticated) return null;
          if (st.metrics.framesRendered >= 5 && st.metrics.audioFramesReceived >= 5 && st.metrics.fps > 0) return st;
          return null;
        },
        { timeoutMs: 15000, label: 'T4-SCEN-05 Win Client media + HUD ready' }
      );
      ctx.assert.equal(state.metrics.decodeErrors, 0);

      // Toggle WebAudio unlock/mute via [data-testid="btn-audio"]
      const initialMuted = Boolean(state.metrics.audio.muted);
      await page.locator('[data-testid="btn-audio"]').click();
      const toggledAudio = await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusWinApp?.getState?.());
          if (!st || st.metrics?.audio?.state !== 'running') return null;
          return st.metrics.audio.muted === !initialMuted ? st : null;
        },
        { timeoutMs: 4000, label: 'Win Client audio toggle 1' }
      );
      if (toggledAudio.metrics.audio.muted) {
        await page.locator('[data-testid="btn-audio"]').click();
        await waitForCondition(
          async () => {
            const st = await page.evaluate(() => window.__campusWinApp?.getState?.());
            return st?.metrics?.audio?.muted === false ? st : null;
          },
          { timeoutMs: 4000, label: 'Win Client audio unmute' }
        );
      }

      // Bidirectional clipboard push & pull
      await page.locator('[data-testid="btn-clipboard-toggle"]').click();
      await page.locator('[data-testid="clipboard-text"]').fill('T4_Win2Win_Clip_99');
      await page.locator('[data-testid="btn-clip-push"]').click();
      await waitForCondition(
        async () => {
          const msg = await page.locator('[data-testid="clipboard-msg"]').textContent();
          return msg && /Pushed/i.test(msg) ? msg : null;
        },
        { timeoutMs: 5000, label: 'Win Client clipboard push' }
      );

      ctx.proto.sendJson(diagConn, { type: 'clipboard_get', id: 'scen05-cget' });
      const hostClip = await ctx.proto.recvJson(diagConn, {
        type: 'clipboard_data',
        predicate: (m) => m?.id === 'scen05-cget',
        timeoutMs: 4000,
      });
      ctx.assert.equal(hostClip.text, 'T4_Win2Win_Clip_99');

      ctx.proto.sendJson(diagConn, { type: 'clipboard_set', id: 'scen05-cset', text: 'T4_Host_Reply_88' });
      await ctx.proto.recvJson(diagConn, {
        type: 'clipboard_ack',
        predicate: (m) => m?.id === 'scen05-cset',
        timeoutMs: 4000,
      });
      await page.locator('[data-testid="btn-clip-pull"]').click();
      await waitForCondition(
        async () => ((await page.locator('[data-testid="clipboard-text"]').inputValue()) === 'T4_Host_Reply_88' ? true : null),
        { timeoutMs: 5000, label: 'Win Client clipboard pull' }
      );
      await page.locator('[data-testid="btn-clipboard-toggle"]').click();

      // Mouse & keyboard interaction (isolated Tk window on Default desktop) + host telemetry oracle
      const teleBeforeRes = await directFetch(`${daemon.httpsUrl}/api/telemetry`, {
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
        allowLoopback: true,
        headers: { Authorization: `Bearer ${diagAuth.sessionToken}` },
      });
      ctx.assert.equal(teleBeforeRes.status, 200);
      const teleBefore = await teleBeforeRes.json();
      const baselineUdpInputs = Number(teleBefore.network?.udpStats?.inputReceived || 0);

      if (desk.isInteractiveDefaultDesktop) {
        const tkWin = await launchIsolatedTkWindow(ctx);
        await tkWin.focus();
        const activeDisp =
          (diagAuth.displays || []).find((d) => d.id === diagAuth.activeDisplay) ||
          (diagAuth.displays || [])[0];
        const targetRect = activeDisp?.rect || snap.virtualRect;
        const xNorm = Math.min(1, Math.max(0, (tkWin.center.x - targetRect.x) / Math.max(1, targetRect.width - 1)));
        const yNorm = Math.min(1, Math.max(0, (tkWin.center.y - targetRect.y) / Math.max(1, targetRect.height - 1)));

        const drawRect = await page.evaluate(() => {
          const c = document.getElementById('remote-canvas');
          const r = c.getBoundingClientRect();
          const st = window.__campusWinApp.getState();
          const vw = st.metrics.width || c.width || r.width;
          const vh = st.metrics.height || c.height || r.height;
          const scale = Math.min(r.width / vw, r.height / vh);
          const drawW = vw * scale;
          const drawH = vh * scale;
          const offX = (r.width - drawW) / 2;
          const offY = (r.height - drawH) / 2;
          return { x: r.left + offX, y: r.top + offY, width: drawW, height: drawH };
        });
        ctx.assert.ok(drawRect.width > 100 && drawRect.height > 100, 'Canvas draw rect too small');
        const clickX = drawRect.x + drawRect.width * xNorm;
        const clickY = drawRect.y + drawRect.height * yNorm;

        await page.mouse.move(clickX, clickY);
        await page.mouse.click(clickX, clickY);

        const ptWin = await getWindowFromPoint(ctx, tkWin.center.x, tkWin.center.y);
        ctx.assert.equal(ptWin.rootHwnd, tkWin.rootHwnd, 'Win Client mouse click did not land inside isolated Tk window');

        await page.keyboard.press('KeyA');
        await waitForCondition(
          async () => ((await tkWin.getText()).toLowerCase().includes('a') ? true : null),
          { timeoutMs: 4000, label: 'Isolated Tk window received KeyA from Win Client' }
        );
      } else {
        const box = await page.locator('#remote-canvas').boundingBox();
        ctx.assert.ok(box && box.width > 100 && box.height > 100);
        await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
        await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
        await page.keyboard.press('KeyA');
      }

      const teleAfter = await waitForCondition(
        async () => {
          const r = await directFetch(`${daemon.httpsUrl}/api/telemetry`, {
            caPem: daemon.caCertPem,
            certSha256: daemon.certSha256,
            allowLoopback: true,
            headers: { Authorization: `Bearer ${diagAuth.sessionToken}` },
          });
          if (!r.ok) return null;
          const j = await r.json();
          const cur = Number(j.network?.udpStats?.inputReceived || 0);
          return cur >= baselineUdpInputs + 2 ? j : null;
        },
        { timeoutMs: 5000, label: 'host_daemon udpStats.inputReceived increment from Win Client' }
      );

      const bridgeStRes = await ctx.env.fetchHttps(`${bridge.baseUrl}/api/client-status`);
      ctx.assert.equal(bridgeStRes.statusCode, 200);
      ctx.assert.equal(bridgeStRes.bodyJson?.connected, true);
      ctx.assert.equal(bridgeStRes.bodyJson?.activeTransport, 'udp');
      ctx.assert.equal(bridgeStRes.bodyJson?.error, null);

      await page.keyboard.down('ShiftLeft');
      await page.keyboard.down('ControlLeft');
      await page.keyboard.down('AltLeft');
      await page.keyboard.press('KeyQ');
      await page.keyboard.up('AltLeft');
      await page.keyboard.up('ControlLeft');
      await page.keyboard.up('ShiftLeft');

      const escaped = await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusWinApp?.getState?.());
          return st && st.hotkeyCaptureEnabled === false && st.pressedCodes.length === 0 ? st : null;
        },
        { timeoutMs: 4000, label: 'Ctrl+Alt+Shift+Q escape' }
      );
      ctx.assert.equal(escaped.hotkeyCaptureEnabled, false);

      assertCleanBrowserSession(ctx, session, 'T4-SCEN-05');
      return {
        metrics: {
          framesRendered: state.metrics.framesRendered,
          audioFrames: state.metrics.audioFramesReceived,
          clipboardRoundtrip: true,
          udpInputsReceived: Number(teleAfter.network.udpStats.inputReceived) - baselineUdpInputs,
        },
      };
    },
  },
  {
    id: 'T4-SCEN-06',
    tier: 4,
    features: ['F2.3', 'F2.4', 'F1.8', 'F1.9', 'F1.10', 'F1.11b'],
    title: 'Mobile/Tablet PWA responsive session (touch/trackpad, 2-finger gestures, IME, LAN CA)',
    description:
      'Verifies Mobile PWA manifest/SW/CA cert, pairs via campusrdp://v1/ URI in 390x844 touch browser, decodes WebCodecs video, exercises Direct/Trackpad/pinch/2-finger gestures, IME, HUD/audio, and tablet 768x1024/1024x768 orientation.',
    timeoutMs: 60000,
    async run(ctx) {
      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        audioSource: 'synthetic',
        preset: 'smooth',
      });

      const [manifestRes, swRes, caRes, pairingRes] = await Promise.all([
        directFetch(`${daemon.httpsUrl}/mobile/manifest.webmanifest`, { caPem: daemon.caCertPem, certSha256: daemon.certSha256 }),
        directFetch(`${daemon.httpsUrl}/mobile/sw.js`, { caPem: daemon.caCertPem, certSha256: daemon.certSha256 }),
        directFetch(`${daemon.httpsUrl}/ca.crt`, { caPem: daemon.caCertPem, certSha256: daemon.certSha256 }),
        directFetch(`${daemon.httpsUrl}/api/pairing`, { caPem: daemon.caCertPem, certSha256: daemon.certSha256 }),
      ]);
      ctx.assert.equal(manifestRes.status, 200);
      const manifest = await manifestRes.json();
      ctx.assert.equal(manifest.start_url, '/mobile/');
      ctx.assert.equal(swRes.status, 200);
      ctx.assert.equal(swRes.headers['service-worker-allowed'], '/');
      const caPem = await caRes.text();
      ctx.assert.equal(new crypto.X509Certificate(caPem).ca, true);
      const pairing = await pairingRes.json();

      const session = await ctx.browser.openMobilePwa(`${daemon.httpsUrl}/mobile/`, {
        headless: true,
        viewport: { width: 390, height: 844 },
      });
      const { page } = session;

      const isSecure = await page.evaluate(() => window.isSecureContext);
      ctx.assert.equal(isSecure, true, 'Mobile PWA must run in Secure Context');

      await page.locator('[data-testid="pairing-input"]').fill(pairing.uri);
      await page.locator('[data-testid="btn-pair-connect"]').click();

      const mobState = await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusMobileApp?.getState?.());
          return st && st.authenticated && st.metrics?.framesRendered >= 5 ? st : null;
        },
        { timeoutMs: 14000, label: 'Mobile PWA WebCodecs decode' }
      );
      ctx.assert.equal(mobState.metrics.decodeErrors, 0);

      // Direct -> Trackpad -> 2-finger scroll/tap -> pinch -> reset
      await page.locator('[data-testid="tb-touch-mode"]').click();
      await ctx.browser.touchSwipe(session, 150, 300, 220, 360, 6);
      await dispatchTwoFingerScroll(session, 195, 360, -70, 6);
      await dispatchTwoFingerTap(session, 195, 360);
      await ctx.browser.pinchZoom(session, 195, 360, 80, 190, 6);
      const zoomed = await page.evaluate(() => window.__campusMobileApp.getState().zoomScale);
      ctx.assert.ok(zoomed > 1.05);
      await page.locator('[data-testid="tb-zoom-reset"]').click();

      // Virtual key + IME + HUD + Audio
      await page.locator('[data-testid="tb-key-escape"]').click();
      await page.locator('[data-testid="tb-keyboard"]').click();
      await ctx.browser.typeText(session, '校园远程', { useIme: true });
      await page.locator('[data-testid="tb-hud"]').click();
      ctx.assert.equal(await page.locator('[data-testid="stats-hud"]').isVisible(), true);
      await page.locator('[data-testid="tb-audio"]').click();

      // Responsive tablet portrait & landscape checks
      await assertNoHorizontalOverflow(ctx, page, 'mobile 390x844');
      await page.setViewportSize({ width: 768, height: 1024 });
      await assertNoHorizontalOverflow(ctx, page, 'tablet 768x1024');
      await page.setViewportSize({ width: 1024, height: 768 });
      await assertNoHorizontalOverflow(ctx, page, 'tablet 1024x768');

      assertCleanBrowserSession(ctx, session, 'T4-SCEN-06', {
        allowedConsoleErrorPatterns: [/SSL certificate error occurred when fetching the script/i],
      });
      return {
        metrics: {
          framesRendered: mobState.metrics.framesRendered,
          zoomed,
          isSecureContext: isSecure,
        },
      };
    },
  },
  {
    id: 'T4-SCEN-07',
    tier: 4,
    features: ['F1.1', 'F1.2', 'F1.10', 'F3.1'],
    title: 'Multi-monitor + R5 Super Screen evaluation/switching during active remote control',
    description:
      'Gated on M5 super-screen/ and docs/SUPER_SCREEN_EVALUATION.md; exercises super-screen attach/set-active alongside live Desktop Client [data-testid="display-select"] switching while keeping oem165.inf untouched.',
    timeoutMs: 45000,
    async run(ctx) {
      const targets = requireTargets(ctx, ['super-screen', 'docs/SUPER_SCREEN_EVALUATION.md']);
      const evalDoc = fs.readFileSync(targets['docs/SUPER_SCREEN_EVALUATION.md'], 'utf8');
      ctx.assert.ok(evalDoc.trim().length >= 500, 'SUPER_SCREEN_EVALUATION.md too short');
      ctx.assert.match(evalDoc, /\b(Go|No-Go|Defer|Deferred|Proceed|Abandon)\b|决定|结论|放弃|延后|通过/i);

      const beforeOem = snapshotOem165State();
      let attachedId = null;
      ctx.onCleanup(async () => {
        if (attachedId) {
          await invokeSuperScreenAction(ctx, 'detach-virtual', { id: attachedId }).catch(() => {});
        }
      });

      const listRes = await invokeSuperScreenAction(ctx, 'list-displays');
      ctx.assert.equal(listRes.exitCode, 0);
      const ssDisplays = Array.isArray(listRes.json) ? listRes.json : listRes.json?.displays;
      ctx.assert.ok(Array.isArray(ssDisplays) && ssDisplays.length >= 1, 'Expected >= 1 super-screen display');

      const attachRes = await invokeSuperScreenAction(ctx, 'attach-virtual', { width: 1920, height: 1080, hz: 60 });
      ctx.assert.ok(attachRes.json && typeof attachRes.json === 'object');
      if (attachRes.json.supported === true) {
        attachedId = attachRes.json.display?.id || null;
      } else {
        ctx.assert.equal(attachRes.json.supported, false);
        ctx.assert.ok(typeof attachRes.json.reason === 'string' && attachRes.json.reason.length > 0);
      }

      const activeRes = await invokeSuperScreenAction(ctx, 'set-active', { id: '\\\\.\\DISPLAY1' });
      ctx.assert.equal(activeRes.exitCode, 0);
      ctx.assert.equal(activeRes.json?.ok, true);
      ctx.assert.equal(activeRes.json?.displayId?.toUpperCase(), '\\\\.\\DISPLAY1');

      const desk = await getDesktopInfo(ctx);
      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: desk.isInteractiveDefaultDesktop ? 'ddagrab' : 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
      });

      const statusRes = await directFetch(`${daemon.httpsUrl}/api/status`, {
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
        allowLoopback: true,
      });
      ctx.assert.equal(statusRes.status, 200);
      const statusJson = await statusRes.json();
      const daemonDisplays = statusJson.transport?.displays || [];
      ctx.assert.ok(daemonDisplays.length >= 1, 'Expected >= 1 display in daemon /api/status transport.displays');
      const ssIds = new Set(ssDisplays.map((d) => String(d.id).toUpperCase()));
      for (const dd of daemonDisplays) {
        ctx.assert.ok(ssIds.has(String(dd.id).toUpperCase()), `daemon display ${dd.id} missing from super-screen list-displays`);
      }

      const pairingRes = await directFetch(`${daemon.httpsUrl}/api/pairing`, {
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
      });
      const pairing = await pairingRes.json();

      const bridge = await startWinClientBridge(ctx, {
        uri: pairing.uri,
        caFile: daemon.caCertPath,
        nic: '127.0.0.1',
        transport: 'wss',
        allowLoopback: true,
      });

      const session = await openDesktopClientClean(ctx, bridge.localUrl, { headless: true });
      const { page } = session;

      const state = await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusWinApp?.getState?.());
          return st && st.authenticated && st.metrics?.framesRendered >= 3 ? st : null;
        },
        { timeoutMs: 12000, label: 'T4-SCEN-07 Desktop Client render' }
      );
      const selectEl = page.locator('[data-testid="display-select"]');
      const optionVals = await selectEl.locator('option').evaluateAll((opts) => opts.map((o) => o.value));
      ctx.assert.ok(optionVals.length >= 1, 'Expected >= 1 option in display-select');
      for (const v of optionVals) {
        ctx.assert.ok(ssIds.has(String(v).toUpperCase()), `UI display-select option ${v} missing from super-screen list-displays`);
      }

      const targetDisplayId = optionVals.find((v) => String(v).toUpperCase() === '\\\\.\\DISPLAY1') || optionVals[0];
      const framesBeforeSwitch = state.metrics.framesRendered;
      await selectEl.selectOption(targetDisplayId);
      await selectEl.dispatchEvent('change');
      const postSwitch = await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusWinApp?.getState?.());
          return st &&
            st.metrics?.activeDisplay?.toUpperCase() === String(targetDisplayId).toUpperCase() &&
            st.metrics.framesRendered > framesBeforeSwitch
            ? st
            : null;
        },
        { timeoutMs: 8000, label: 'display-select activeDisplay switch & post-switch frames' }
      );

      const afterOem = snapshotOem165State();
      ctx.assert.equal(beforeOem.sha256, afterOem.sha256);
      assertCleanBrowserSession(ctx, session, 'T4-SCEN-07');

      return {
        metrics: {
          virtualSupported: Boolean(attachRes.json.supported),
          displayOptions: optionVals.length,
          activeDisplay: postSwitch.metrics.activeDisplay,
          framesRendered: postSwitch.metrics.framesRendered,
        },
      };
    },
  },
];
