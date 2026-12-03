import fs from 'node:fs';
import path from 'node:path';
import {
  invokeSuperScreenAction,
  requireTargets,
  snapshotOem165State,
  walkFilesFiltered,
} from './ux_client_helpers.mjs';

export const tests = [
  {
    id: 'T1-F3.1-01',
    tier: 1,
    features: ['F3.1'],
    title: 'docs/SUPER_SCREEN_EVALUATION.md completeness & Go/Defer decision',
    description:
      'Verifies docs/SUPER_SCREEN_EVALUATION.md exists, is substantive (>=500 chars), evaluates IddCx/VDD vs Win32 multi-monitor resource/privilege factors, and states a clear Go or Defer decision.',
    timeoutMs: 15000,
    async run(ctx) {
      const docPath = path.join(ctx.workspaceRoot, 'docs', 'SUPER_SCREEN_EVALUATION.md');
      ctx.assert.assertTargetExists(docPath, 'Missing docs/SUPER_SCREEN_EVALUATION.md (M5)');
      const content = fs.readFileSync(docPath, 'utf8');
      ctx.assert.ok(content.trim().length >= 500, `SUPER_SCREEN_EVALUATION.md too short (${content.length} chars)`);

      ctx.assert.match(
        content,
        /IddCx|Virtual[- ]Display[- ]Driver|SudoVDA/i,
        'Evaluation doc must address virtual display driver architecture (IddCx / Virtual-Display-Driver / SudoVDA)'
      );
      ctx.assert.match(
        content,
        /SetDisplayConfig|EnumDisplayDevices|DisplayConfig/i,
        'Evaluation doc must address Win32 multi-monitor control APIs'
      );
      ctx.assert.match(
        content,
        /RAM|VRAM|CPU|NVENC|Admin|privilege|signing|权限|签名/i,
        'Evaluation doc must evaluate RAM/VRAM/CPU/privilege/signing load factors'
      );
      ctx.assert.match(
        content,
        /\b(Go|No-Go|Defer|Deferred|Proceed|Abandon)\b|决定|结论|放弃|延后|通过/i,
        'Evaluation doc must state an explicit Go or Defer/No-Go decision'
      );
      return { metrics: { bytes: Buffer.byteLength(content, 'utf8') } };
    },
  },
  {
    id: 'T1-F3.1-02',
    tier: 1,
    features: ['F3.1'],
    title: 'super-screen/ listDisplays() matches active Windows primary display',
    description:
      'Invokes super-screen listDisplays() and verifies \\\\.\\DISPLAY1 is reported as primary and attached with valid resolution and refresh rate.',
    timeoutMs: 20000,
    async run(ctx) {
      requireTargets(ctx, ['super-screen']);
      const res = await invokeSuperScreenAction(ctx, 'list-displays');
      ctx.assert.equal(res.exitCode, 0, `list-displays failed (exit=${res.exitCode}): ${res.stderr}`);
      ctx.assert.ok(res.json, `list-displays must output JSON, got:\n${res.stdout}`);

      const displays = Array.isArray(res.json) ? res.json : res.json.displays;
      ctx.assert.ok(Array.isArray(displays) && displays.length >= 1, 'listDisplays() must return >= 1 display');

      const primary = displays.find((d) =>
        String(d.id || d.deviceName || '').toUpperCase().includes('DISPLAY1')
      );
      ctx.assert.ok(primary, `Expected \\\\.\\DISPLAY1 in listDisplays() output: ${JSON.stringify(displays)}`);
      ctx.assert.equal(Boolean(primary.isPrimary ?? primary.primary), true, '\\\\.\\DISPLAY1 must be primary');
      ctx.assert.equal(Boolean(primary.attached ?? true), true, '\\\\.\\DISPLAY1 must be attached');
      ctx.assert.ok(Number(primary.width) >= 640 && Number(primary.height) >= 480, 'Invalid display geometry');
      ctx.assert.ok(Number(primary.hz) > 0, 'Refresh rate hz must be > 0');
      return { metrics: { displayCount: displays.length, primary } };
    },
  },
  {
    id: 'T1-F3.1-03',
    tier: 1,
    features: ['F3.1'],
    title: 'attachVirtualDisplay(1920, 1080, 60) honors Go or structured Defer contract',
    description:
      'Invokes attachVirtualDisplay(1920, 1080, 60) with cleanup detach safeguard and verifies either non-GameViewer Go attachment or structured Defer response with metrics.',
    timeoutMs: 20000,
    async run(ctx) {
      requireTargets(ctx, ['super-screen']);
      let attachedId = null;
      ctx.onCleanup(async () => {
        if (attachedId) {
          await invokeSuperScreenAction(ctx, 'detach-virtual', { id: attachedId }).catch(() => {});
        }
      });

      const res = await invokeSuperScreenAction(ctx, 'attach-virtual', {
        width: 1920,
        height: 1080,
        hz: 60,
      });
      ctx.assert.ok(res.json && typeof res.json === 'object', `Expected JSON response, got:\n${res.stdout}`);

      if (res.json.supported === true) {
        ctx.assert.equal(res.exitCode, 0, 'Supported attach-virtual must exit 0');
        ctx.assert.equal(res.json.ok, true, 'Supported attach-virtual must return ok: true');
        const disp = res.json.display;
        ctx.assert.ok(disp && disp.id, 'Go response must include display.id');
        ctx.assert.ok(!/gameviewer/i.test(String(disp.id) + String(disp.adapterName || '')), 'Must not hijack GameViewer');
        ctx.assert.equal(Number(disp.width), 1920);
        ctx.assert.equal(Number(disp.height), 1080);
        ctx.assert.equal(Number(disp.hz), 60);
        attachedId = disp.id;
      } else {
        ctx.assert.equal(res.json.supported, false, 'Deferred response must set supported: false');
        ctx.assert.ok(
          typeof res.json.reason === 'string' && res.json.reason.trim().length > 0,
          'Deferred response must provide non-empty reason'
        );
        ctx.assert.ok(
          res.json.metrics && typeof res.json.metrics === 'object',
          'Deferred response must include structured metrics object'
        );
      }

      return { metrics: res.json };
    },
  },
  {
    id: 'T1-F3.1-04',
    tier: 1,
    features: ['F3.1'],
    title: 'detachVirtualDisplay(id) cleanly restores topology (or reports deferred state)',
    description:
      'Attaches or probes virtual display then calls detachVirtualDisplay, confirming \\\\.\\DISPLAY1 remains primary/attached and no crash occurs.',
    timeoutMs: 20000,
    async run(ctx) {
      requireTargets(ctx, ['super-screen']);
      const attachRes = await invokeSuperScreenAction(ctx, 'attach-virtual', {
        width: 1920,
        height: 1080,
        hz: 60,
      });
      ctx.assert.ok(attachRes.json && typeof attachRes.json === 'object', 'attach-virtual must return JSON');

      const targetId = attachRes.json.supported ? attachRes.json.display?.id : 'virtual-0';
      const detachRes = await invokeSuperScreenAction(ctx, 'detach-virtual', { id: targetId });
      ctx.assert.ok(detachRes.json && typeof detachRes.json === 'object', `detach-virtual must return JSON:\n${detachRes.stdout}`);

      if (attachRes.json.supported) {
        ctx.assert.equal(detachRes.exitCode, 0, 'detach-virtual after Go attach must succeed');
        ctx.assert.equal(detachRes.json.ok, true);
      } else {
        ctx.assert.ok(
          detachRes.json.supported === false || detachRes.json.ok === false,
          'Deferred detach-virtual must return structured supported:false or ok:false'
        );
        ctx.assert.ok(typeof detachRes.json.reason === 'string' && detachRes.json.reason.length > 0);
      }

      const afterList = await invokeSuperScreenAction(ctx, 'list-displays');
      ctx.assert.equal(afterList.exitCode, 0);
      const displays = Array.isArray(afterList.json) ? afterList.json : afterList.json?.displays || [];
      const primary = displays.find((d) =>
        String(d.id || d.deviceName || '').toUpperCase().includes('DISPLAY1')
      );
      ctx.assert.ok(primary && Boolean(primary.attached ?? true), '\\\\.\\DISPLAY1 must remain attached after detach');
      return { metrics: { targetId, detachRes: detachRes.json } };
    },
  },
  {
    id: 'T1-F3.1-05',
    tier: 1,
    features: ['F3.1'],
    title: 'setActiveStreamDisplay(\'\\\\\\\\.\\\\DISPLAY1\') selects & persists target display',
    description:
      'Calls setActiveStreamDisplay(\'\\\\\\\\.\\\\DISPLAY1\') and verifies structured ok: true with activeDisplayId matching \\\\.\\DISPLAY1.',
    timeoutMs: 20000,
    async run(ctx) {
      requireTargets(ctx, ['super-screen']);
      const res = await invokeSuperScreenAction(ctx, 'set-active', { id: '\\\\.\\DISPLAY1' });
      ctx.assert.equal(res.exitCode, 0, `set-active failed (exit=${res.exitCode}): ${res.stderr}`);
      ctx.assert.ok(res.json && res.json.ok === true, `Expected { ok: true }, got:\n${res.stdout}`);
      ctx.assert.match(
        String(res.json.activeDisplayId || res.json.displayId || ''),
        /DISPLAY1/i,
        'activeDisplayId must match \\\\.\\DISPLAY1'
      );
      return { metrics: res.json };
    },
  },
  {
    id: 'T1-F3.1-06',
    tier: 1,
    features: ['F3.1'],
    title: 'oem165.inf (GameViewer Virtual Display Adapter) remains untouched',
    description:
      'Gated on super-screen/ existence; snapshots oem165.inf SHA-256/size and pnputil driver state before and after super-screen calls and scans super-screen/ for zero GameViewer/oem165 tampering.',
    timeoutMs: 20000,
    async run(ctx) {
      const { 'super-screen': superScreenDir } = requireTargets(ctx, ['super-screen']);

      const sourceFiles = walkFilesFiltered(superScreenDir, {
        extensions: ['.js', '.mjs', '.cjs', '.py', '.ps1', '.cmd', '.bat', '.cpp', '.h'],
      });
      for (const file of sourceFiles) {
        const text = fs.readFileSync(file, 'utf8');
        ctx.assert.ok(
          !/pnputil[^\n]*(oem165|gamevieweridddriver)/i.test(text),
          `super-screen file ${path.basename(file)} must never invoke pnputil against oem165.inf / GameViewer`
        );
      }

      const before = snapshotOem165State(ctx);
      await invokeSuperScreenAction(ctx, 'list-displays');
      await invokeSuperScreenAction(ctx, 'set-active', { id: '\\\\.\\DISPLAY1' });
      const after = snapshotOem165State(ctx);

      ctx.assert.equal(before.exists, after.exists, 'oem165.inf existence changed');
      if (before.exists) {
        ctx.assert.equal(before.sha256, after.sha256, 'oem165.inf SHA-256 changed');
        ctx.assert.equal(before.size, after.size, 'oem165.inf file size changed');
      }
      ctx.assert.equal(before.hasOem165, after.hasOem165, 'pnputil oem165.inf registration changed');
      ctx.assert.equal(before.hasGameViewer, after.hasGameViewer, 'pnputil GameViewer registration changed');
      if (Array.isArray(after.displays)) {
        const attachedGameViewer = after.displays.filter(
          (d) => /gameviewer/i.test(String(d.adapterName || d.name || d.adapter || d.deviceString || '')) && d.attached
        );
        ctx.assert.equal(
          attachedGameViewer.length,
          0,
          `GameViewer displays must remain detached, found attached: ${JSON.stringify(attachedGameViewer)}`
        );
      }

      return { metrics: { oem165Exists: after.exists, sha256: after.sha256 } };
    },
  },
];
