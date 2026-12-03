import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { promisify } from 'node:util';
import net from 'node:net';
import tls from 'node:tls';
import { listValidCampusNics, ipInCidr } from '../../network/nic_classifier.js';
import { generateLanLeafCert, generateRootCa } from '../../network/tls_ca.js';
import {
  IP_UNICAST_IF,
  connectPinnedTcp,
  createPinnedUdpSocket,
  diagnosePublicFirewall,
  getBestRoute,
  pinSocketToInterface,
  verifyCrossSubnetEgress,
} from '../../network/unicast_pin.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);
const UNICAST_PIN_URL = pathToFileURL(path.resolve(__dirname, '../../network/unicast_pin.js')).href;
const require = createRequire(import.meta.url);
const native = process.platform === 'win32' ? require(path.resolve(__dirname, '../../network/native/win_net_native.node')) : null;

describe('unicast_pin (Node.js native Winsock IP_UNICAST_IF)', {
  skip: process.platform !== 'win32' && 'Requires Winsock, GetBestRoute2 and Windows Firewall',
}, () => {
  it('IP_UNICAST_IF constant is 31 and native addon exports 31', () => {
    assert.equal(IP_UNICAST_IF, 31);
    assert.equal(native.IP_UNICAST_IF, 31);
  });

  it('createPinnedUdpSocket pins to loopback (ifIndex=1) and completes datagram roundtrip', async () => {
    const rx = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: 0 });
    const tx = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: 0 });
    try {
      assert.equal(rx.getPinnedIfIndex(), 1);
      assert.equal(tx.getPinnedIfIndex(), 1);

      const repin = pinSocketToInterface(tx, 1, '127.0.0.1');
      assert.equal(repin.ok, true);
      assert.equal(repin.verifiedIfIndex, 1);

      const payload = Buffer.from('CAMPUS_PINNED_UDP_OK');
      const received = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('UDP loopback timeout')), 2000);
        rx.once('message', (msg, rinfo) => {
          clearTimeout(timer);
          resolve({ msg, rinfo });
        });
        tx.send(payload, rx.address().port, '127.0.0.1');
      });

      assert.equal(received.msg.toString('utf8'), 'CAMPUS_PINNED_UDP_OK');
      assert.equal(received.rinfo.address, '127.0.0.1');
      assert.equal(received.rinfo.port, tx.address().port);
    } finally {
      rx.close();
      tx.close();
    }
  });

  it('connectPinnedTcp pins to loopback (ifIndex=1) and streams Duplex data cleanly', async () => {
    const server = net.createServer((sock) => {
      sock.on('data', (chunk) => sock.write(Buffer.concat([Buffer.from('ECHO:'), chunk])));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    let stream = null;
    try {
      stream = await connectPinnedTcp({
        ifIndex: 1,
        localIpv4: '127.0.0.1',
        host: '127.0.0.1',
        port,
        timeoutMs: 2000,
      });
      assert.equal(stream.verifiedIfIndex, 1);
      assert.equal(stream.localAddress, '127.0.0.1');

      const reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('TCP echo timeout')), 2000);
        stream.once('data', (chunk) => {
          clearTimeout(timer);
          resolve(chunk.toString('utf8'));
        });
        stream.write('hello-pin');
      });
      assert.equal(reply, 'ECHO:hello-pin');
    } finally {
      if (stream) stream.destroy();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('verifyCrossSubnetEgress proves IP_UNICAST_IF bypasses Meta TUN on physical NICs', () => {
    const validNics = listValidCampusNics();
    if (validNics.length === 0) return;

    for (const nic of validNics) {
      const egress = verifyCrossSubnetEgress({
        ifIndex: nic.ifIndex,
        localIpv4: nic.ipv4,
        destIpv4: '10.21.40.10',
      });
      assert.equal(egress.pinned.status, 0);
      assert.equal(egress.pinned.ifIndex, nic.ifIndex);
      assert.equal(egress.pinned.srcIp, nic.ipv4);
      assert.equal(ipInCidr(egress.pinned.srcIp, '198.18.0.0/15'), false);
      assert.equal(ipInCidr(egress.pinned.nextHop, '198.18.0.0/15'), false);
      assert.equal(egress.pinnedBypassesMeta, true);
    }

    const loopbackRoute = getBestRoute('127.0.0.1', 1);
    assert.equal(loopbackRoute.status, 0);
    assert.equal(loopbackRoute.ifIndex, 1);
  });

  it('diagnosePublicFirewall returns structured Public profile report without elevation', () => {
    const fw = diagnosePublicFirewall({ ports: [48443, 48444], exePaths: [process.execPath] });
    assert.equal(fw.supported, true);
    assert.equal(typeof fw.publicProfileActive, 'boolean');
    assert.equal(typeof fw.firewallEnabled, 'boolean');
    assert.ok(['allow', 'block'].includes(fw.defaultInboundAction));
    assert.ok(Array.isArray(fw.missingPorts));
    assert.ok(Array.isArray(fw.missingExePaths));
  });

  it('PinnedTcpStream completes TLS end(), peer destroy(), plain half-close FIN, and 20x close stress without hangs or ECONNRESET', async () => {
    const ca = generateRootCa();
    const leaf = generateLanLeafCert({ caKeyPem: ca.caKeyPem, caCertPem: ca.caCertPem, ips: ['127.0.0.1'] });

    let lastSrvSock = null;
    const tlsSrv = tls.createServer({ key: leaf.keyPem, cert: leaf.certPem }, (sock) => {
      lastSrvSock = sock;
      sock.on('data', (d) => sock.write(d));
    });
    await new Promise((r) => tlsSrv.listen(0, '127.0.0.1', r));
    const tlsPort = tlsSrv.address().port;

    let netErr = null;
    let netReceived = '';
    const netSrv = net.createServer((sock) => {
      sock.on('data', (d) => {
        netReceived += d.toString('utf8');
      });
      sock.on('error', (e) => {
        netErr = e;
      });
      sock.on('end', () => sock.end());
    });
    await new Promise((r) => netSrv.listen(0, '127.0.0.1', r));
    const netPort = netSrv.address().port;

    try {
      // 1. Client-initiated tlsClient.end() emits 'close' on both tlsClient and PinnedTcpStream
      const rawA = await connectPinnedTcp({ ifIndex: 1, localIpv4: '127.0.0.1', host: '127.0.0.1', port: tlsPort });
      const tlsA = tls.connect({ socket: rawA, ca: ca.caCertPem, servername: 'localhost' });
      await once(tlsA, 'secureConnect');
      const echoPayload = Buffer.alloc(16384, 0x42);
      let echoBytes = 0;
      tlsA.on('data', (d) => {
        echoBytes += d.length;
      });
      tlsA.write(echoPayload);
      while (echoBytes < echoPayload.length) {
        await new Promise((r) => setTimeout(r, 5));
      }
      tlsA.end();
      await Promise.race([
        Promise.all([once(tlsA, 'close'), once(rawA, 'close')]),
        new Promise((_, rej) => setTimeout(() => rej(new Error('tlsClient.end() close timeout')), 1500)),
      ]);
      assert.equal(rawA.destroyed, true);
      assert.equal(tlsA.destroyed, true);

      // 2. Server-initiated srvSock.destroy() emits 'close' cleanly without errors
      lastSrvSock = null;
      const srvConn = once(tlsSrv, 'secureConnection');
      const rawC = await connectPinnedTcp({ ifIndex: 1, localIpv4: '127.0.0.1', host: '127.0.0.1', port: tlsPort });
      const tlsC = tls.connect({ socket: rawC, ca: ca.caCertPem, servername: 'localhost' });
      let tlsCErr = null;
      tlsC.on('error', (e) => {
        tlsCErr = e;
      });
      await Promise.all([once(tlsC, 'secureConnect'), srvConn]);
      tlsC.resume();
      lastSrvSock.destroy(new Error('forced close'));
      await Promise.race([
        Promise.all([once(tlsC, 'close'), once(rawC, 'close')]),
        new Promise((_, rej) => setTimeout(() => rej(new Error('server destroy close timeout')), 1500)),
      ]);
      assert.equal(tlsCErr, null);
      assert.equal(rawC.destroyed, true);
      assert.equal(tlsC.destroyed, true);

      // 3. Plain PinnedTcpStream.end() sends clean FIN (no peer ECONNRESET)
      const rawD = await connectPinnedTcp({ ifIndex: 1, localIpv4: '127.0.0.1', host: '127.0.0.1', port: netPort });
      rawD.resume();
      rawD.end('bye');
      await once(rawD, 'close');
      assert.equal(netErr, null);
      assert.equal(netReceived, 'bye');

      // 4. 20x rapid create/echo/close stress loop for UDP & TCP (rxThread.join before closesocket)
      for (let i = 0; i < 20; i += 1) {
        const u1 = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: 0 });
        const u2 = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: 0 });
        u1.send(Buffer.from('x'), u2.address().port, '127.0.0.1');
        u1.close();
        u2.close();

        const tcp = await connectPinnedTcp({ ifIndex: 1, localIpv4: '127.0.0.1', host: '127.0.0.1', port: netPort });
        tcp.destroy();
      }
    } finally {
      tlsSrv.closeAllConnections?.();
      netSrv.closeAllConnections?.();
      await Promise.all([
        new Promise((r) => tlsSrv.close(r)),
        new Promise((r) => netSrv.close(r)),
      ]);
    }
  });

  it('PinnedTcpStream.unref() allows natural Node exit without 0xC0000005 crash across 10+ consecutive runs', async () => {
    const childScript = `
      import net from 'node:net';
      import { connectPinnedTcp } from ${JSON.stringify(UNICAST_PIN_URL)};
      const mode = process.argv[1];
      const srv = net.createServer((s) => {
        s.on('data', (d) => s.write(d));
        s.unref();
      });
      srv.listen(0, '127.0.0.1', async () => {
        const stream = await connectPinnedTcp({
          ifIndex: 1,
          localIpv4: '127.0.0.1',
          host: '127.0.0.1',
          port: srv.address().port,
        });
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('echo timeout')), 1500);
          stream.once('data', (chunk) => {
            clearTimeout(t);
            if (chunk.toString('utf8') !== 'ping') {
              reject(new Error('unexpected echo'));
              return;
            }
            resolve();
          });
          stream.write('ping');
        });
        if (mode === 'single') {
          stream.unref();
        } else if (mode === 'double') {
          stream.unref();
          stream.unref();
        } else if (mode === 'toggle') {
          stream.unref();
          stream.ref();
          stream.unref();
        }
        srv.unref();
        console.log('UNREF_EXIT_OK:' + mode);
      });
    `;

    const runs = [
      ...Array.from({ length: 10 }, () => 'single'),
      'double',
      'double',
      'toggle',
      'toggle',
    ];
    for (let i = 0; i < runs.length; i += 1) {
      const mode = runs[i];
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--input-type=module', '-e', childScript, mode],
        { timeout: 5000 }
      );
      assert.equal(stdout.trim(), `UNREF_EXIT_OK:${mode}`, `Run #${i + 1} (${mode}) failed`);
    }
  });
});
