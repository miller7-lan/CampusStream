import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {
  assertCleanBrowserSession,
  assertThirdPartyNoticesLicenses,
  authenticateWss,
  createUdpCrReceiver,
  fetchDaemonPairing,
  findScopedFfmpegPids,
  getDesktopInfo,
  getPhysicalNicsLocal,
  listPackagingScripts,
  openDesktopClientClean,
  parseAnnexBNals,
  requireTargets,
  runWrappedScript,
  scanExternalProbeViolations,
  sleep,
  snapshotChildFfmpegProcesses,
  startHostDaemon,
  startRendezvousDaemon,
  startWinClientBridge,
  waitForCondition,
  walkFilesFiltered,
} from '../tier3_pairwise/_t3_t4_helpers.mjs';
import { ipInCidr } from '../../../network/nic_classifier.js';
import { verifyCrossSubnetEgress } from '../../../network/unicast_pin.js';
import { parseBundleInput } from '../../../network/bundle.js';
import { resolveHost } from '../../../network/rendezvous.js';
import { checkRouteSafety, directFetch } from '../../../network/proxy_guard.js';

function startLocalTrapProxy(ctx) {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(418);
    res.end('TRAP');
  });
  server.on('connect', (_req, sock) => {
    hits += 1;
    sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      ctx.onCleanup(
        () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          })
      );
      resolve({ url: `http://127.0.0.1:${port}`, getHits: () => hits });
    });
  });
}

export const tests = [
  {
    id: 'T4-SCEN-01',
    tier: 4,
    features: ['F2.1', 'F2.2', 'F2.3', 'F2.4', 'F1.10'],
    title: 'Cold-start Host Daemon + QR/PIN cross-subnet discovery & Windows Client session',
    description:
      'Boots rendezvous + host_daemon on physical campus NIC(s), validates /api/pairing campusrdp://v1/ URI, QR & /ca.crt Root CA, launches win_client.js pinned bridge, and renders live video in Desktop Client UI.',
    timeoutMs: 60000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const { validNics } = getPhysicalNicsLocal(ctx);
      ctx.assert.ok(validNics.length >= 1, 'Expected >= 1 physical campus NIC');
      const primaryNic = validNics[0];

      const rv = await startRendezvousDaemon(ctx, { host: primaryNic.ipv4 });
      const roomCode = `SC1${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

      const daemon = await startHostDaemon(ctx, {
        nic: 'auto',
        allowLoopback: false,
        source: desk.isInteractiveDefaultDesktop ? 'ddagrab' : 'testpattern',
        audioSource: 'synthetic',
        preset: 'smooth',
        rendezvousUrl: rv.baseUrl,
        roomCode,
      });

      for (const ep of daemon.endpoints) {
        ctx.assert.equal(ipInCidr(ep.ip, '198.18.0.0/15'), false);
        ctx.assert.equal(ipInCidr(ep.ip, '169.254.0.0/16'), false);
      }

      const pairing = await fetchDaemonPairing(ctx, daemon, {
        ifIndex: primaryNic.ifIndex,
        localIpv4: primaryNic.ipv4,
      });
      ctx.assert.equal(pairing.redacted, false);
      ctx.assert.ok(pairing.qr?.svg || pairing.qr?.terminal, 'Expected QR payload in /api/pairing');

      const parsedBundle = parseBundleInput(pairing.uri);
      ctx.assert.equal(parsedBundle.certSha256, daemon.certSha256);
      ctx.assert.equal(parsedBundle.pin, daemon.pin);

      const caRes = await directFetch(`${daemon.httpsUrl}/ca.crt`, {
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
      });
      const caText = await caRes.text();
      ctx.assert.equal(new crypto.X509Certificate(caText).ca, true);

      const resolved = await resolveHost(rv.baseUrl, roomCode);
      ctx.assert.ok(resolved);
      ctx.assert.equal(resolved.pin, undefined);

      const bridge = await startWinClientBridge(ctx, {
        uri: pairing.uri,
        caFile: daemon.caCertPath,
        nic: String(primaryNic.ifIndex),
        transport: 'udp',
        allowLoopback: false,
      });

      const statusRes = await ctx.env.fetchHttps(`${bridge.baseUrl}/api/client-status`);
      ctx.assert.equal(statusRes.bodyJson.connected, true);
      ctx.assert.equal(statusRes.bodyJson.selectedLocalNic?.ifIndex, primaryNic.ifIndex);

      const session = await openDesktopClientClean(ctx, bridge.localUrl, { headless: true });
      const { page } = session;

      const winState = await waitForCondition(
        async () => {
          const st = await page.evaluate(() => window.__campusWinApp?.getState?.());
          return st && st.authenticated && st.metrics?.framesRendered >= 5 ? st : null;
        },
        { timeoutMs: 15000, label: 'T4-SCEN-01 Desktop Client WebCodecs render' }
      );
      ctx.assert.equal(winState.metrics.decodeErrors, 0);

      const pillText = await page.locator('[data-testid="transport-pill"]').textContent();
      ctx.assert.match(pillText, /UDP|WSS/i);
      const canvasSize = await page
        .locator('[data-testid="remote-canvas"]')
        .evaluate((c) => ({ width: c.width, height: c.height }));
      ctx.assert.ok(canvasSize.width > 0 && canvasSize.height > 0);

      assertCleanBrowserSession(ctx, session, 'T4-SCEN-01');
      return {
        metrics: {
          endpointCount: daemon.endpoints.length,
          activeTransport: statusRes.bodyJson.activeTransport,
          framesRendered: winState.metrics.framesRendered,
        },
      };
    },
  },
  {
    id: 'T4-SCEN-02',
    tier: 4,
    features: ['F2.1', 'F2.2', 'F2.4', 'F1.2', 'F1.4'],
    title: 'Live streaming under campus dual-NIC + Meta TUN active (zero TUN egress leakage)',
    description:
      'Verifies real Meta TUN default route presence, confirms IP_UNICAST_IF=31 pins cross-subnet egress onto physical NICs, poisons proxy env with a local trap, and streams 20+ live H.264 frames over pinned UDP.',
    timeoutMs: 60000,
    async run(ctx) {
      const desk = await getDesktopInfo(ctx);
      const { validNics, hasMetaTun } = getPhysicalNicsLocal(ctx);
      ctx.assert.ok(validNics.length >= 1, 'Expected >= 1 physical campus NIC');
      const defaultRoutes = ctx.env.getDefaultIpv4Routes();
      ctx.assert.ok(defaultRoutes.length >= 1);

      for (const n of validNics) {
        const egress = verifyCrossSubnetEgress({
          ifIndex: n.ifIndex,
          localIpv4: n.ipv4,
          destIpv4: '10.21.40.10',
        });
        ctx.assert.equal(egress.pinnedBypassesMeta, true);
        const safety = checkRouteSafety(n.ipv4, { validNics });
        ctx.assert.equal(safety.blocked, false);
        ctx.assert.equal(safety.safe, true);
      }

      const primaryNic = validNics[0];
      const trap = await startLocalTrapProxy(ctx);
      const poisonedEnv = {
        ...process.env,
        HTTP_PROXY: trap.url,
        HTTPS_PROXY: trap.url,
        ALL_PROXY: trap.url,
        NODE_USE_ENV_PROXY: '1',
      };

      const daemon = await startHostDaemon(ctx, {
        nic: primaryNic.ipv4,
        allowLoopback: false,
        source: desk.isInteractiveDefaultDesktop ? 'ddagrab' : 'testpattern',
        encoderMode: 'auto',
        audioSource: 'off',
        preset: 'balanced',
        env: poisonedEnv,
      });

      const statusRes = await directFetch(`${daemon.httpsUrl}/api/status`, {
        ifIndex: primaryNic.ifIndex,
        localIpv4: primaryNic.ipv4,
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
      });
      const statusJson = await statusRes.json();
      for (const n of statusJson.network.validNics) {
        ctx.assert.equal(ipInCidr(n.ipv4, '198.18.0.0/15'), false);
      }

      const { conn, authOk } = await authenticateWss(ctx, daemon.wssUrl, {
        pin: daemon.pin,
        mediaTransport: 'udp',
        ca: daemon.caCertPem,
        rejectUnauthorized: true,
      });

      const udpRx = await createUdpCrReceiver(ctx, {
        ifIndex: primaryNic.ifIndex,
        localIpv4: primaryNic.ipv4,
        hostIp: primaryNic.ipv4,
        hostUdpPort: daemon.udpPort,
        sessionToken: authOk.sessionToken,
      });
      ctx.assert.equal(udpRx.ack.hostIfIndex, primaryNic.ifIndex);

      const frames = await udpRx.waitForVideoFrames(20, 12000);
      ctx.assert.ok(frames.length >= 20);
      const kf = frames.find((f) => f.isKeyframe) || frames[0];
      const nals = parseAnnexBNals(kf.payload, kf.codec);
      ctx.assert.ok(nals.startCode4Count >= 1 || nals.startCode3Count >= 1);
      ctx.assert.equal(trap.getHits(), 0, 'Streaming traffic leaked to HTTP/HTTPS proxy!');

      await udpRx.close();
      await conn.close();

      return {
        metrics: {
          hasMetaTun,
          primaryIfIndex: primaryNic.ifIndex,
          framesReceived: frames.length,
          proxyHits: trap.getHits(),
        },
      };
    },
  },
  {
    id: 'T4-SCEN-09',
    tier: 4,
    features: ['F1.13', 'F2.3', 'F2.4'],
    title: 'One-click script onboarding + OSS notices & campus docs verification',
    description:
      'Gated on M5 deliverables; verifies PowerShell AST, --help/--dry-run, zero curl/external probes, npm.cmd enforcement, THIRD_PARTY_NOTICES.md licenses, and campus network/CA docs alignment.',
    timeoutMs: 35000,
    async run(ctx) {
      const targets = requireTargets(ctx, [
        'scripts',
        'docs/OSS_EVALUATION.md',
        'docs/CAMPUS_NETWORK.md',
        'README.md',
        'THIRD_PARTY_NOTICES.md',
      ]);

      const readme = fs.readFileSync(targets['README.md'], 'utf8');
      const netDoc = fs.readFileSync(targets['docs/CAMPUS_NETWORK.md'], 'utf8');
      const ossDoc = fs.readFileSync(targets['docs/OSS_EVALUATION.md'], 'utf8');
      const notices = fs.readFileSync(targets['THIRD_PARTY_NOTICES.md'], 'utf8');

      ctx.assert.match(readme, /campusrdp:\/\/|QR|PIN/i);
      ctx.assert.match(readme, /npm\.cmd/i);
      ctx.assert.match(netDoc, /10\.21\./);
      ctx.assert.match(netDoc, /198\.18\.0\.0\/15/);
      ctx.assert.match(netDoc, /169\.254\.0\.0\/16/);
      ctx.assert.match(netDoc, /IP_UNICAST_IF/i);
      ctx.assert.match(ossDoc, /Sunshine|Apollo|Moonlight|RustDesk|WebRTC/i);

      assertThirdPartyNoticesLicenses(ctx, notices, ['FFmpeg', 'ws', 'node-forge', 'qrcode', 'PyAudioWPatch', 'av']);

      const scripts = listPackagingScripts(ctx);
      for (const sp of scripts) {
        if (path.extname(sp).toLowerCase() === '.ps1') {
          const psAst = await ctx.proc.runCli(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', "$e=$null;$t=$null;[System.Management.Automation.Language.Parser]::ParseFile($env:F,[ref]$t,[ref]$e)|Out-Null;if($e.Count -gt 0){exit 1}"],
            { cwd: ctx.workspaceRoot, env: { F: sp }, timeoutMs: 10000 }
          );
          ctx.assert.equal(psAst.exitCode, 0, `PS AST parse error in ${path.basename(sp)}`);
          const psText = fs.readFileSync(sp, 'utf8');
          ctx.assert.equal(/(?:^|\s)npm(?!\.cmd)\s+/m.test(psText), false);
        }
        const hRes = await runWrappedScript(ctx, sp, ['--help'], { timeoutMs: 10000 });
        ctx.assert.equal(hRes.exitCode, 0);
        const dRes = await runWrappedScript(ctx, sp, ['--dry-run'], { timeoutMs: 10000 });
        ctx.assert.equal(dRes.exitCode, 0);
      }

      const scanFiles = [
        ...walkFilesFiltered(path.join(ctx.workspaceRoot, 'scripts'), { extensions: ['.ps1', '.cmd', '.bat', '.js', '.mjs'] }),
        targets['README.md'],
        targets['docs/CAMPUS_NETWORK.md'],
      ];
      const violations = scanExternalProbeViolations(ctx.workspaceRoot, scanFiles);
      ctx.assert.equal(violations.length, 0, `External probe violations: ${JSON.stringify(violations)}`);

      return { metrics: { scriptsChecked: scripts.length } };
    },
  },
  {
    id: 'T4-SCEN-10',
    tier: 4,
    features: ['F1.13', 'F2.2', 'F1.2', 'F1.7'],
    title: 'Pre/post full-session workspace integrity & clean process/socket teardown',
    description:
      'Snapshots workspace baseline and ffmpeg PIDs, executes a full pinned UDP+WSS video+audio session, shuts down daemon cleanly, and verifies 0 leaked PIDs, freed ports, and intact 18-entry parent baseline.',
    timeoutMs: 60000,
    async run(ctx) {
      const preBaseline = ctx.env.checkWorkspaceBaseline(ctx.parentWorkspaceRoot);
      ctx.assert.equal(preBaseline.ok, true, `Pre-session workspace baseline invalid: ${JSON.stringify(preBaseline)}`);

      const { validNics } = getPhysicalNicsLocal(ctx);
      const nic = validNics[0];
      ctx.assert.ok(nic, 'Expected >= 1 physical campus NIC');

      const daemon = await startHostDaemon(ctx, {
        nic: nic.ipv4,
        allowLoopback: false,
        source: 'testpattern',
        audioSource: 'synthetic',
        preset: 'smooth',
      });

      const { conn, authOk } = await authenticateWss(ctx, daemon.wssUrl, {
        pin: daemon.pin,
        mediaTransport: 'udp',
        ca: daemon.caCertPem,
        rejectUnauthorized: true,
      });

      const udpRx = await createUdpCrReceiver(ctx, {
        ifIndex: nic.ifIndex,
        localIpv4: nic.ipv4,
        hostIp: nic.ipv4,
        hostUdpPort: daemon.udpPort,
        sessionToken: authOk.sessionToken,
      });

      const vFrames = await udpRx.waitForVideoFrames(5, 8000);
      const aFrames = await udpRx.waitForAudioFrames(5, 8000);
      ctx.assert.ok(vFrames.length >= 5);
      ctx.assert.ok(aFrames.length >= 5);

      const teleRes = await directFetch(`${daemon.httpsUrl}/api/telemetry`, {
        caPem: daemon.caCertPem,
        certSha256: daemon.certSha256,
        headers: { Authorization: `Bearer ${authOk.sessionToken}` },
      });
      const tele = await teleRes.json();
      ctx.assert.ok(tele.video.framesSent >= 5 && tele.audio.framesSent >= 5);

      const trackedFfmpegs = await snapshotChildFfmpegProcesses(ctx, [daemon.pid, daemon.agentPid]);
      ctx.assert.ok(trackedFfmpegs.length >= 1, 'Expected >= 1 active child ffmpeg.exe while streaming');

      const boundHttpsPort = daemon.httpsPort;
      const boundUdpPort = daemon.udpPort;
      const daemonPid = daemon.pid;
      const agentPid = daemon.agentPid;

      await udpRx.close();
      await conn.close();
      daemon.handle.sendStdin('{"cmd":"shutdown"}\n');
      await daemon.handle._waitExit(4500);
      await daemon.handle.stop(1500);

      await waitForCondition(
        () => (!ctx.proc.isPidAlive(daemonPid) && (!agentPid || !ctx.proc.isPidAlive(agentPid)) ? true : false),
        { timeoutMs: 4000, label: 'daemon & agent exit' }
      );

      await waitForCondition(
        async () => {
          const leaked = await findScopedFfmpegPids(ctx, [daemonPid, agentPid], trackedFfmpegs);
          return leaked.length === 0 ? true : false;
        },
        { timeoutMs: 3000, intervalMs: 100, label: 'scoped child ffmpeg.exe teardown' }
      );

      // Verify HTTPS & UDP ports are released
      await new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(boundHttpsPort, nic.ipv4, () => srv.close(resolve));
      });
      await new Promise((resolve, reject) => {
        const sock = dgram.createSocket('udp4');
        sock.once('error', reject);
        sock.bind(boundUdpPort, nic.ipv4, () => sock.close(resolve));
      });

      const postBaseline = ctx.env.checkWorkspaceBaseline(ctx.parentWorkspaceRoot);
      ctx.assert.equal(postBaseline.ok, true, `Post-session workspace baseline mutated: ${JSON.stringify(postBaseline)}`);
      ctx.assert.equal(postBaseline.baselineCount, 18);

      return {
        metrics: {
          videoFrames: vFrames.length,
          audioFrames: aFrames.length,
          leakedFfmpegCount: 0,
          baselineOk: postBaseline.ok,
        },
      };
    },
  },
];
