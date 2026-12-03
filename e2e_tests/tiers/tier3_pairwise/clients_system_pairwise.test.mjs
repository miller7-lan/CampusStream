import fs from 'node:fs';
import path from 'node:path';
import {
  assertCleanBrowserSession,
  assertNoHorizontalOverflow,
  assertThirdPartyNoticesLicenses,
  authenticateWss,
  connectAgentTcp,
  createTempDir,
  dispatchTwoFingerScroll,
  dispatchTwoFingerTap,
  getAsyncKeyStates,
  getChildFfmpegPids,
  getDesktopInfo,
  getPhysicalNicsLocal,
  invokeSuperScreenAction,
  listPackagingScripts,
  openDesktopClientClean,
  requireTargets,
  runWrappedScript,
  scanExternalProbeViolations,
  setupDaemonClipboardRestore,
  sleep,
  snapshotOem165State,
  startHostDaemon,
  startWinClientBridge,
  waitForCondition,
  walkFilesFiltered,
} from './_t3_t4_helpers.mjs';
import { directFetch } from '../../../network/proxy_guard.js';

export const tests = [
  {
    id: 'T3-PAIR-14',
    tier: 3,
    features: ['F1.9', 'F1.10'],
    title: 'Desktop Client Ctrl+Alt+Shift+Q escape hatch & abrupt WS disconnect key release',
    description:
      'Connects Desktop Client via win_client.js bridge, holds ShiftLeft on canvas, triggers Ctrl+Alt+Shift+Q escape hatch verifying toast + hotkeyCaptureEnabled=false + pressedCodes=[], then tests abrupt disconnect cleanup.',
    timeoutMs: 40000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
      });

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

      await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusWinApp?.getState?.());
          return st && st.authenticated && st.metrics?.framesRendered >= 3 ? st : null;
        },
        { timeoutMs: 12000, label: 'Win client WebCodecs render' }
      );

      await page.locator('#remote-canvas').click();
      await page.keyboard.down('ShiftLeft');
      const heldState = await page.evaluate(() => window.__campusWinApp.getState());
      ctx.assert.ok(heldState.pressedCodes.includes('ShiftLeft'), 'ShiftLeft should be tracked while held');

      // Trigger escape hatch Ctrl+Alt+Shift+Q
      await page.keyboard.down('ControlLeft');
      await page.keyboard.down('AltLeft');
      await page.keyboard.press('KeyQ');
      await page.keyboard.up('AltLeft');
      await page.keyboard.up('ControlLeft');
      await page.keyboard.up('ShiftLeft');

      const escapedState = await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusWinApp.getState());
          return st && st.hotkeyCaptureEnabled === false && st.pressedCodes.length === 0 ? st : null;
        },
        { timeoutMs: 4000, label: 'Ctrl+Alt+Shift+Q capture release' }
      );
      ctx.assert.equal(escapedState.hotkeyCaptureEnabled, false);
      const toastVisible = await page.locator('[data-testid="win-toast"]').isVisible();
      ctx.assert.equal(toastVisible, true, 'Expected escape toast to appear');

      // Re-enable capture, hold KeyA, verify pressed state, then close browser abruptly
      await page.locator('[data-testid="btn-capture"]').click();
      await page.locator('#remote-canvas').click();
      await page.keyboard.down('KeyA');

      await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusWinApp?.getState?.());
          return st && st.hotkeyCaptureEnabled === true && st.pressedCodes.includes('KeyA') ? st : null;
        },
        { timeoutMs: 3000, label: 'KeyA held before abrupt browser close' }
      );
      if (desk.isInteractiveDefaultDesktop) {
        await waitForCondition(
          async () => ((await getAsyncKeyStates(ctx, [0x41]))['65']?.isDown === true ? true : null),
          { timeoutMs: 3000, label: 'Host KeyA down before abrupt close' }
        );
      } else {
        await sleep(50);
      }

      await session.close();
      assertCleanBrowserSession(ctx, session, 'T3-PAIR-14 Desktop');

      // Phase 1: win_client bridge stays alive (--keep-alive) after local browser close & releases KeyA
      const bridgeSt = await waitForCondition(
        async () => {
          const res = await ctx.env.fetchHttps(`${bridge.baseUrl}/api/client-status`);
          return res.statusCode === 200 && res.bodyJson?.ok ? res.bodyJson : null;
        },
        { timeoutMs: 4000, label: 'win_client bridge status after browser close' }
      );
      ctx.assert.equal(bridgeSt.connected, true);
      ctx.assert.equal(bridgeSt.error, null);

      if (desk.isInteractiveDefaultDesktop) {
        await waitForCondition(
          async () => ((await getAsyncKeyStates(ctx, [0x41]))['65']?.isDown === false ? true : null),
          { timeoutMs: 4000, label: 'Host KeyA released on abrupt browser close' }
        );
      }

      // Phase 2: Stop win_client bridge -> host_daemon cleans up session & stops stream
      await bridge.handle.stop(1500);
      const daemonAfter = await waitForCondition(
        async () => {
          const res = await directFetch(`${daemon.httpsUrl}/api/status`, {
            caPem: daemon.caCertPem,
            certSha256: daemon.certSha256,
            allowLoopback: true,
          });
          if (!res.ok) return null;
          const st = await res.json();
          return st?.transport?.activeClients === 0 && st?.transport?.streaming === false ? st : null;
        },
        { timeoutMs: 5000, label: 'daemon cleanup after abrupt bridge disconnect' }
      );
      await waitForCondition(
        async () => ((await getChildFfmpegPids(ctx, daemon.agentPid)).length === 0 ? true : false),
        { timeoutMs: 3000, intervalMs: 100, label: 'ffmpeg teardown after bridge stop' }
      );
      if (desk.isInteractiveDefaultDesktop) {
        const keysAfter = await getAsyncKeyStates(ctx, [0x41]);
        ctx.assert.equal(keysAfter['65'].isDown, false, 'KeyA remained stuck after abrupt bridge disconnect');
      }

      return {
        metrics: {
          escapedHotkeyCapture: escapedState.hotkeyCaptureEnabled,
          toastVisible,
          daemonActiveClientsAfterStop: daemonAfter.transport.activeClients,
          daemonStreamingAfterStop: daemonAfter.transport.streaming,
        },
      };
    },
  },
  {
    id: 'T3-PAIR-15',
    tier: 3,
    features: ['F1.8', 'F1.10'],
    title: 'Mobile PWA Direct Touch vs Virtual Trackpad toggle, 2-finger gestures & pinch zoom',
    description:
      'Opens Mobile PWA at 390x844 touch viewport, pairs via PIN, verifies touch-action:none, toggles Direct <-> Trackpad mode, dispatches 2-finger scroll/tap and pinch zoom, and resets zoom to 1.0x.',
    timeoutMs: 40000,
    async run(ctx) {
      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
      });

      const session = await ctx.browser.openMobilePwa(`${daemon.httpsUrl}/mobile/`, {
        headless: true,
        viewport: { width: 390, height: 844 },
      });
      const { page } = session;

      await page.locator('[data-testid="pairing-input"]').fill(daemon.pin);
      await page.locator('[data-testid="btn-pair-connect"]').click();

      await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusMobileApp?.getState?.());
          return st && st.authenticated && st.metrics?.framesRendered >= 3 ? st : null;
        },
        { timeoutMs: 12000, label: 'Mobile PWA auth & render' }
      );

      const touchAction = await page
        .locator('[data-testid="viewport-stage"]')
        .evaluate((el) => getComputedStyle(el).touchAction);
      ctx.assert.equal(touchAction, 'none', 'viewport-stage must enforce touch-action: none');

      await page.locator('[data-testid="tb-touch-mode"]').click();
      const modeAfterToggle = await page.evaluate(() => window.__campusMobileApp.getState().touchMode);
      ctx.assert.equal(modeAfterToggle, 'trackpad');

      await ctx.browser.touchSwipe(session, 160, 320, 240, 380, 8);
      const cursorHidden = await page.locator('[data-testid="virtual-cursor"]').evaluate((el) => el.hidden);
      ctx.assert.equal(cursorHidden, false, 'Virtual cursor must appear in Trackpad mode');

      await dispatchTwoFingerScroll(session, 195, 360, -80, 6);
      await dispatchTwoFingerTap(session, 195, 360);

      await ctx.browser.pinchZoom(session, 195, 360, 80, 200, 8);
      const zoomAfterPinch = await page.evaluate(() => window.__campusMobileApp.getState().zoomScale);
      ctx.assert.ok(zoomAfterPinch > 1.05, `Expected pinch zoom > 1.05, got ${zoomAfterPinch}`);

      await page.locator('[data-testid="tb-zoom-reset"]').click();
      const zoomAfterReset = await page.evaluate(() => window.__campusMobileApp.getState().zoomScale);
      ctx.assert.equal(zoomAfterReset, 1);

      await assertNoHorizontalOverflow(ctx, page, 'mobile 390x844');
      assertCleanBrowserSession(ctx, session, 'T3-PAIR-15 Mobile', {
        allowedConsoleErrorPatterns: [/SSL certificate error occurred when fetching the script/i],
      });

      return { metrics: { touchAction, modeAfterToggle, zoomAfterPinch, zoomAfterReset } };
    },
  },
  {
    id: 'T3-PAIR-16',
    tier: 3,
    features: ['F1.11a', 'F1.11b'],
    title: 'Host Win32 Clipboard API (1 MiB cap) + Desktop HUD bidirectional clipboard drawer UI',
    description:
      'Verifies real Win32 clipboard roundtrip through Desktop Client clipboard drawer (push -> host clipboard_get; host clipboard_set -> pull) plus 1 MiB overflow rejection, restoring original clipboard.',
    timeoutMs: 40000,
    async run(ctx) {
      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
      });

      const { conn: diagConn } = await authenticateWss(ctx, daemon.wssUrl, {
        pin: daemon.pin,
        mediaTransport: 'wss',
        ca: daemon.caCertPem,
        rejectUnauthorized: true,
      });
      await setupDaemonClipboardRestore(ctx, diagConn);

      // Verify host 1 MiB cap enforcement
      const oversized = 'A'.repeat(1_048_577);
      ctx.proto.sendJson(diagConn, { type: 'clipboard_set', id: 'clip-big', text: oversized });
      const bigResp = await ctx.proto.recvJson(diagConn, {
        predicate: (m) => m?.id === 'clip-big',
        timeoutMs: 4000,
      });
      ctx.assert.ok(bigResp.type === 'error' || bigResp.ok === false, 'Host must reject >1 MiB clipboard payload');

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

      await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusWinApp?.getState?.());
          return st && st.authenticated ? st : null;
        },
        { timeoutMs: 10000, label: 'Desktop Client auth' }
      );

      await page.locator('[data-testid="btn-clipboard-toggle"]').click();
      await page.locator('[data-testid="clipboard-text"]').fill('T3_Clip_双向_123');
      await page.locator('[data-testid="btn-clip-push"]').click();

      await waitForCondition(
        async () => {
          const msg = await page.locator('[data-testid="clipboard-msg"]').textContent();
          return msg && /Pushed/i.test(msg) ? msg : null;
        },
        { timeoutMs: 5000, label: 'clipboard push status' }
      );

      ctx.proto.sendJson(diagConn, { type: 'clipboard_get', id: 'clip-verify-push' });
      const pulledOnHost = await ctx.proto.recvJson(diagConn, {
        type: 'clipboard_data',
        predicate: (m) => m?.id === 'clip-verify-push',
        timeoutMs: 4000,
      });
      ctx.assert.equal(pulledOnHost.text, 'T3_Clip_双向_123');

      // Mutate host clipboard and pull into Desktop Client UI
      ctx.proto.sendJson(diagConn, { type: 'clipboard_set', id: 'clip-host-set', text: 'Host_Win32_456' });
      const setAck = await ctx.proto.recvJson(diagConn, {
        type: 'clipboard_ack',
        predicate: (m) => m?.id === 'clip-host-set',
        timeoutMs: 4000,
      });
      ctx.assert.equal(setAck.ok, true);

      await page.locator('[data-testid="btn-clip-pull"]').click();
      await waitForCondition(
        async () => {
          const val = await page.locator('[data-testid="clipboard-text"]').inputValue();
          return val === 'Host_Win32_456' ? val : null;
        },
        { timeoutMs: 5000, label: 'clipboard pull value in UI' }
      );

      assertCleanBrowserSession(ctx, session, 'T3-PAIR-16 Clipboard');
      return { metrics: { pushOk: true, pullOk: true } };
    },
  },
  {
    id: 'T3-PAIR-17',
    tier: 3,
    features: ['F1.10', 'F1.11b'],
    title: 'Desktop Client WebCodecs rendering + StatsHud telemetry_report loop',
    description:
      'Connects Desktop Client via win_client.js, verifies OffscreenCanvas WebCodecs framesRendered >= 5 with 0 decodeErrors, live StatsHud counters, and host /api/telemetry stage updates.',
    timeoutMs: 40000,
    async run(ctx) {
      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        audioSource: 'off',
        preset: 'smooth',
      });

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
          if (st.metrics.framesRendered >= 6 && st.metrics.fps > 0) return st;
          return null;
        },
        { timeoutMs: 14000, label: 'WebCodecs rendered >= 6 frames' }
      );

      ctx.assert.equal(state.metrics.decodeErrors, 0);
      ctx.assert.ok(
        ['annexb', 'avcc', 'webcodecs'].includes(state.metrics.decoderMode),
        `Expected WebCodecs decoderMode (annexb/avcc), got ${state.metrics.decoderMode}`
      );

      const hudFps = await page.locator('[data-testid="hud-fps"]').textContent();
      const hudStages = await page.locator('[data-testid="hud-stages"]').textContent();
      ctx.assert.ok(parseFloat(hudFps) > 0, `Expected numeric hud-fps > 0, got ${hudFps}`);
      ctx.assert.match(hudStages, /S1/i);

      const tele = await waitForCondition(
        async () => {
          const r = await directFetch(`${daemon.httpsUrl}/api/telemetry`, {
            caPem: daemon.caCertPem,
            certSha256: daemon.certSha256,
          });
          const j = await r.json();
          return j.stages && j.stages.s1CaptureMs !== null && j.stages.s4DecodeMs !== null ? j : null;
        },
        { timeoutMs: 8000, label: 'daemon /api/telemetry S1+S4 update' }
      );

      assertCleanBrowserSession(ctx, session, 'T3-PAIR-17 HUD');
      return {
        metrics: {
          framesRendered: state.metrics.framesRendered,
          decoderMode: state.metrics.decoderMode,
          s1Ms: tele.stages.s1CaptureMs,
          s4Ms: tele.stages.s4DecodeMs,
        },
      };
    },
  },
  {
    id: 'T3-PAIR-18',
    tier: 3,
    features: ['F1.4', 'F1.10'],
    title: 'Encoded H.264 stream -> WebCodecs Worker vs non-WebCodecs video_fallback viewer',
    description:
      'Verifies real H.264 stream from host_daemon decodes in WebCodecs Worker when available, and gracefully switches to video_fallback.js with WEBCODECS_FALLBACK banner when VideoDecoder is unavailable.',
    timeoutMs: 40000,
    async run(ctx) {
      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        encoderMode: 'auto',
        audioSource: 'off',
        preset: 'smooth',
      });

      // 1. Real WebCodecs browser
      const wcSession = await ctx.browser.openMobilePwa(`${daemon.httpsUrl}/mobile/`, {
        headless: true,
        viewport: { width: 390, height: 844 },
      });
      await wcSession.page.locator('[data-testid="pairing-input"]').fill(daemon.pin);
      await wcSession.page.locator('[data-testid="btn-pair-connect"]').click();
      const wcState = await waitForCondition(
        async () => {
          const st = await wcSession.page.evaluate(() => window.__campusMobileApp?.getState?.());
          return st && st.metrics?.framesRendered >= 4 ? st : null;
        },
        { timeoutMs: 12000, label: 'WebCodecs mobile decode' }
      );
      ctx.assert.ok(
        ['annexb', 'avcc', 'webcodecs'].includes(wcState.metrics.decoderMode),
        `Expected WebCodecs decoderMode, got ${wcState.metrics.decoderMode}`
      );
      ctx.assert.equal(wcState.metrics.decodeErrors, 0);
      await wcSession.close();
      assertCleanBrowserSession(ctx, wcSession, 'T3-PAIR-18 WebCodecs', {
        allowedConsoleErrorPatterns: [/SSL certificate error occurred when fetching the script/i],
      });

      // 2. Non-WebCodecs fallback browser (VideoDecoder removed via addInitScript before navigation)
      const fbSession = await ctx.browser.launchEdgeOrChrome({
        headless: true,
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        ignoreHTTPSErrors: true,
      });
      await fbSession.page.addInitScript(() => {
        try {
          delete window.VideoDecoder;
        } catch {
          Object.defineProperty(window, 'VideoDecoder', { value: undefined, configurable: true });
        }
      });
      await fbSession.page.goto(`${daemon.httpsUrl}/mobile/`, { waitUntil: 'domcontentloaded', timeout: 10000 });
      await fbSession.page.locator('[data-testid="pairing-input"]').fill(daemon.pin);
      await fbSession.page.locator('[data-testid="btn-pair-connect"]').click();

      const fbState = await waitForCondition(
        async () => {
          const st = await fbSession.page.evaluate(() => window.__campusMobileApp?.getState?.());
          return st && st.authenticated && st.metrics?.decoderMode === 'fallback' ? st : null;
        },
        { timeoutMs: 10000, label: 'WebCodecs fallback mode activation' }
      );
      ctx.assert.equal(fbState.metrics.decoderMode, 'fallback');

      await fbSession.page.locator('[data-testid="tb-hud"]').click();
      const bannerText = await fbSession.page.locator('[data-testid="hud-status-banner"]').textContent();
      ctx.assert.match(bannerText, /WEBCODECS_FALLBACK/i);
      assertCleanBrowserSession(ctx, fbSession, 'T3-PAIR-18 Fallback', {
        allowedConsoleErrorPatterns: [/SSL certificate error occurred when fetching the script/i],
      });

      return {
        metrics: {
          webcodecsFrames: wcState.metrics.framesRendered,
          fallbackMode: fbState.metrics.decoderMode,
        },
      };
    },
  },
  {
    id: 'T3-PAIR-19',
    tier: 3,
    features: ['F1.7', 'F1.10'],
    title: 'Live 40B CR 0x02 audio stream + browser AudioContext first-click unlock & mute toggle',
    description:
      'Streams synthetic 48kHz audio from host_daemon via win_client.js to Desktop Client, verifies audioFramesReceived >= 5, unlocks AudioContext via btn-audio (muted=false), and toggles mute.',
    timeoutMs: 40000,
    async run(ctx) {
      const daemon = await startHostDaemon(ctx, {
        nic: '127.0.0.1',
        allowLoopback: true,
        source: 'testpattern',
        audioSource: 'synthetic',
        preset: 'smooth',
      });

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

      const preUnlock = await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusWinApp?.getState?.());
          return st && st.authenticated && st.metrics?.audioFramesReceived >= 5 ? st : null;
        },
        { timeoutMs: 12000, label: 'Desktop Client CR 0x02 audio arrival' }
      );
      const initialMuted = Boolean(preUnlock.metrics.audio.muted);

      await page.locator('[data-testid="btn-audio"]').click();
      const afterFirstClick = await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusWinApp?.getState?.());
          if (!st || st.metrics?.audio?.state !== 'running') return null;
          if (initialMuted && st.metrics.audio.muted === false) return st;
          if (!initialMuted && st.metrics.audio.muted === true) return st;
          return null;
        },
        { timeoutMs: 4000, label: 'AudioContext unlock / first mute toggle' }
      );

      await page.locator('[data-testid="btn-audio"]').click();
      const afterSecondClick = await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusWinApp?.getState?.());
          return st && st.metrics?.audio?.muted === !afterFirstClick.metrics.audio.muted ? st : null;
        },
        { timeoutMs: 4000, label: 'AudioContext second mute toggle' }
      );
      const btnText = await page.locator('[data-testid="btn-audio"]').textContent();
      ctx.assert.match(btnText, afterSecondClick.metrics.audio.muted ? /Muted/i : /ON/i);

      assertCleanBrowserSession(ctx, session, 'T3-PAIR-19 Audio');
      return {
        metrics: {
          audioFramesReceived: afterSecondClick.metrics.audioFramesReceived,
          audioState: afterSecondClick.metrics.audio.state,
          toggledMuted: afterFirstClick.metrics.audio.muted,
          restoredMuted: afterSecondClick.metrics.audio.muted,
        },
      };
    },
  },
  {
    id: 'T3-PAIR-20',
    tier: 3,
    features: ['F1.1', 'F3.1'],
    title: 'Host display topology + M5 super-screen attach/set-active & oem165.inf safety',
    description:
      'Gated on M5 super-screen/; compares super-screen list-displays against host-agent displays, tests attach-virtual/detach-virtual Go/Defer contract + set-active, and asserts oem165.inf remains untouched.',
    timeoutMs: 25000,
    async run(ctx) {
      requireTargets(ctx, ['super-screen']);
      const before = snapshotOem165State();

      let attachedId = null;
      ctx.onCleanup(async () => {
        if (attachedId) {
          await invokeSuperScreenAction(ctx, 'detach-virtual', { id: attachedId }).catch(() => {});
        }
      });

      const listRes = await invokeSuperScreenAction(ctx, 'list-displays');
      ctx.assert.equal(listRes.exitCode, 0, `list-displays failed: ${listRes.stderr}`);
      const displays = Array.isArray(listRes.json) ? listRes.json : listRes.json?.displays;
      ctx.assert.ok(Array.isArray(displays) && displays.length >= 1, 'Expected >= 1 display');

      const agent = await connectAgentTcp(ctx);
      let agentDisplays = [];
      try {
        const agentListRes = await agent.rpcOk('list_displays');
        agentDisplays = agentListRes.displays || [];
        ctx.assert.ok(agentDisplays.length >= 1, 'Expected >= 1 display from agent.py CRPC list_displays');
        const agentIdSet = new Set(agentDisplays.map((d) => String(d.id).toUpperCase()));
        for (const d of displays) {
          if (d.attached !== false && d.isAttached !== false) {
            ctx.assert.ok(
              agentIdSet.has(String(d.id).toUpperCase()),
              `super-screen display ${d.id} missing from agent.py CRPC list_displays`
            );
          }
        }
        const ssPrimary = displays.find((d) => d.isPrimary);
        const agPrimary = agentDisplays.find((d) => d.isPrimary);
        if (ssPrimary && agPrimary) {
          ctx.assert.equal(String(ssPrimary.id).toUpperCase(), String(agPrimary.id).toUpperCase());
        }
      } finally {
        await agent.close();
      }

      const attachRes = await invokeSuperScreenAction(ctx, 'attach-virtual', { width: 1920, height: 1080, hz: 60 });
      ctx.assert.ok(attachRes.json && typeof attachRes.json === 'object');
      if (attachRes.json.supported === true) {
        ctx.assert.equal(attachRes.json.ok, true);
        attachedId = attachRes.json.display?.id || null;
        if (attachedId) {
          const detachRes = await invokeSuperScreenAction(ctx, 'detach-virtual', { id: attachedId });
          ctx.assert.equal(detachRes.json?.ok, true);
          attachedId = null;
        }
      } else {
        ctx.assert.equal(attachRes.json.supported, false);
        ctx.assert.ok(typeof attachRes.json.reason === 'string' && attachRes.json.reason.length > 0);
        ctx.assert.ok(attachRes.json.metrics && typeof attachRes.json.metrics === 'object');
      }

      const activeRes = await invokeSuperScreenAction(ctx, 'set-active', { id: '\\\\.\\DISPLAY1' });
      ctx.assert.equal(activeRes.exitCode, 0, `set-active exit=${activeRes.exitCode} stderr=${activeRes.stderr}`);
      ctx.assert.equal(activeRes.json?.ok, true, `set-active failed: ${JSON.stringify(activeRes.json)} stdout=${activeRes.stdout}`);
      ctx.assert.equal(activeRes.json?.displayId?.toUpperCase(), '\\\\.\\DISPLAY1');

      const after = snapshotOem165State();
      ctx.assert.equal(before.sha256, after.sha256, 'oem165.inf SHA-256 changed');
      ctx.assert.equal(before.hasOem165, after.hasOem165, 'oem165.inf driver registration changed');

      return {
        metrics: {
          displayCount: displays.length,
          agentDisplayCount: agentDisplays.length,
          virtualSupported: Boolean(attachRes.json.supported),
        },
      };
    },
  },
  {
    id: 'T3-PAIR-21',
    tier: 3,
    features: ['F2.1', 'F1.13'],
    title: 'Local-only NIC policy + M5 scripts/docs zero curl/WAN-probe & npm.cmd enforcement',
    description:
      'Gated on M5 scripts/docs/README.md; verifies zero curl/public-IP/WAN-latency probes across scripts, code, and docs, valid PowerShell AST + npm.cmd usage, and parent workspace baseline.',
    timeoutMs: 25000,
    async run(ctx) {
      requireTargets(ctx, ['scripts', 'docs', 'README.md']);
      const { validNics } = getPhysicalNicsLocal(ctx);
      ctx.assert.ok(validNics.length >= 1);

      const baseline = ctx.env.checkWorkspaceBaseline(ctx.parentWorkspaceRoot);
      ctx.assert.equal(baseline.ok, true, `Workspace baseline violated: ${JSON.stringify(baseline)}`);

      const scanDirs = ['scripts', 'network', 'host-agent', 'transport', 'benchmarks', 'client-shared', 'client-win', 'client-mobile', 'super-screen'];
      const scanFiles = [];
      for (const dirRel of scanDirs) {
        const dirAbs = path.join(ctx.workspaceRoot, dirRel);
        if (!fs.existsSync(dirAbs)) continue;
        scanFiles.push(...walkFilesFiltered(dirAbs, { extensions: ['.ps1', '.cmd', '.bat', '.js', '.mjs', '.py'] }));
      }
      const violations = scanExternalProbeViolations(ctx.workspaceRoot, scanFiles);
      ctx.assert.equal(violations.length, 0, `External probe violations: ${JSON.stringify(violations)}`);

      const scripts = listPackagingScripts(ctx);
      for (const sp of scripts) {
        if (path.extname(sp).toLowerCase() === '.ps1') {
          const psAst = await ctx.proc.runCli(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', "$e=$null;$t=$null;[System.Management.Automation.Language.Parser]::ParseFile($env:F,[ref]$t,[ref]$e)|Out-Null;if($e.Count -gt 0){exit 1}"],
            { cwd: ctx.workspaceRoot, env: { F: sp }, timeoutMs: 10000 }
          );
          ctx.assert.equal(psAst.exitCode, 0, `PS AST parse failed for ${path.basename(sp)}`);
          const txt = fs.readFileSync(sp, 'utf8');
          ctx.assert.equal(/(?:^|\s)npm(?!\.cmd)\s+/m.test(txt), false, `${path.basename(sp)} must use npm.cmd, not bare npm`);
        }
      }

      return { metrics: { scannedDirs: scanDirs.length, scriptsChecked: scripts.length, violations: 0 } };
    },
  },
  {
    id: 'T3-PAIR-22',
    tier: 3,
    features: ['F2.3', 'F1.13'],
    title: 'Cross-subnet pairing workflow alignment with M5 docs, OSS notices & launcher scripts',
    description:
      'Gated on M5 docs/scripts/README/THIRD_PARTY_NOTICES; verifies campusrdp://v1/, 10.21.x.x, TUN exclusion, /ca.crt documentation, OSS licenses, and --help/--dry-run launcher exits.',
    timeoutMs: 30000,
    async run(ctx) {
      const targets = requireTargets(ctx, ['scripts', 'docs/CAMPUS_NETWORK.md', 'README.md', 'THIRD_PARTY_NOTICES.md']);
      const readme = fs.readFileSync(targets['README.md'], 'utf8');
      const netDoc = fs.readFileSync(targets['docs/CAMPUS_NETWORK.md'], 'utf8');
      const notices = fs.readFileSync(targets['THIRD_PARTY_NOTICES.md'], 'utf8');

      ctx.assert.match(readme, /campusrdp:\/\/|QR|PIN/i);
      ctx.assert.match(readme, /npm\.cmd/i);
      ctx.assert.match(netDoc, /10\.21\./);
      ctx.assert.match(netDoc, /198\.18\.0\.0\/15/);
      ctx.assert.match(netDoc, /IP_UNICAST_IF/i);

      assertThirdPartyNoticesLicenses(ctx, notices, ['FFmpeg', 'ws', 'node-forge', 'qrcode', 'PyAudioWPatch', 'av']);

      const scripts = listPackagingScripts(ctx);
      for (const sp of scripts) {
        const helpRes = await runWrappedScript(ctx, sp, ['--help'], { timeoutMs: 10000 });
        ctx.assert.equal(helpRes.exitCode, 0, `${path.basename(sp)} --help failed`);
        const dryRes = await runWrappedScript(ctx, sp, ['--dry-run'], { timeoutMs: 10000 });
        ctx.assert.equal(dryRes.exitCode, 0, `${path.basename(sp)} --dry-run failed`);
      }

      return { metrics: { scriptsChecked: scripts.length } };
    },
  },
];
