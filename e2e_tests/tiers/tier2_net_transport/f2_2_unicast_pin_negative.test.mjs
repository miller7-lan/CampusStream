import path from 'node:path';
import { listValidCampusNics } from '../../../network/nic_classifier.js';
import {
  connectPinnedTcp,
  createPinnedUdpSocket,
  getBestRoute,
  pinSocketToInterface,
} from '../../../network/unicast_pin.js';

export const tests = [
  {
    id: 'T2-F2.2-01',
    tier: 2,
    features: ['F2.2'],
    title: 'Invalid ifIndex (<=0, float, string, null) rejected in JS and Python',
    description:
      'Verifies pinSocketToInterface, createPinnedUdpSocket, connectPinnedTcp, and Python pin_socket_to_interface reject non-positive or non-integer ifIndex values.',
    timeoutMs: 15000,
    async run(ctx) {
      for (const badIf of [0, -1, 1.5, '8', null]) {
        ctx.assert.throws(() => pinSocketToInterface(1, badIf), /positive integer/i);
        ctx.assert.throws(() => createPinnedUdpSocket({ ifIndex: badIf, localIpv4: '127.0.0.1' }), /positive integer/i);
        await ctx.assert.rejects(
          () => connectPinnedTcp({ ifIndex: badIf, localIpv4: '127.0.0.1', host: '127.0.0.1', port: 1 }),
          /positive integer/i
        );
      }

      const pyPath = path.join(ctx.workspaceRoot, 'network', 'unicast_pin.py');
      const pythonCmd = ctx.proc.resolvePythonCmd(ctx.workspaceRoot);
      const pyScript = [
        'import json, socket, sys',
        'sys.path.insert(0, "network")',
        'import unicast_pin',
        's = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)',
        'errs = []',
        'try:',
        '    for bad in [0, -5, "1"]:',
        '        try:',
        '            unicast_pin.pin_socket_to_interface(s, bad)',
        '        except ValueError as e:',
        '            errs.append(str(e))',
        'finally:',
        '    s.close()',
        'print(json.dumps({"count": len(errs)}))',
      ].join('\n');

      const pyRes = await ctx.proc.runCli(pythonCmd, ['-c', pyScript], {
        cwd: ctx.workspaceRoot,
        checkExistsPath: pyPath,
        parseJson: true,
      });
      ctx.assert.equal(pyRes.exitCode, 0, pyRes.stderr);
      ctx.assert.equal(pyRes.json.count, 3);
    },
  },

  {
    id: 'T2-F2.2-02',
    tier: 2,
    features: ['F2.2'],
    title: 'Mismatched or unowned localIpv4 fails with ERR_WSA_BIND without process crash',
    description:
      'Attempts createPinnedUdpSocket and connectPinnedTcp using an unowned IPv4 (10.255.255.254) and asserts ERR_WSA_BIND (WSAEADDRNOTAVAIL).',
    timeoutMs: 15000,
    async run(ctx) {
      let udpErr = null;
      try {
        const s = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '10.255.255.254', port: 0 });
        s.close();
      } catch (err) {
        udpErr = err;
      }
      ctx.assert.ok(udpErr, 'Expected createPinnedUdpSocket to fail on unowned localIpv4');
      ctx.assert.equal(udpErr.code, 'ERR_WSA_BIND');

      let tcpErr = null;
      try {
        const stream = await connectPinnedTcp({
          ifIndex: 1,
          localIpv4: '10.255.255.254',
          host: '127.0.0.1',
          port: 48443,
          timeoutMs: 1000,
        });
        stream.destroy();
      } catch (err) {
        tcpErr = err;
      }
      ctx.assert.ok(tcpErr, 'Expected connectPinnedTcp to fail on unowned localIpv4');
      ctx.assert.equal(tcpErr.code, 'ERR_WSA_BIND');
    },
  },

  {
    id: 'T2-F2.2-03',
    tier: 2,
    features: ['F2.2'],
    title: 'Closed socket handle rejected by pinSocketToInterface, send, and Python wrapper',
    description:
      'Closes a pinned UDP socket, verifies send() throws ERR_SOCKET_CLOSED, pinSocketToInterface throws ERR_IP_UNICAST_IF, and Python raises OSError on closed fd.',
    timeoutMs: 15000,
    async run(ctx) {
      const sock = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: 0 });
      const closedHandle = sock.socketHandle;
      sock.close();

      let sendErr = null;
      try {
        sock.send(Buffer.from('fail'), 48444, '127.0.0.1');
      } catch (err) {
        sendErr = err;
      }
      ctx.assert.ok(sendErr);
      ctx.assert.equal(sendErr.code, 'ERR_SOCKET_CLOSED');

      let pinErr = null;
      try {
        pinSocketToInterface(closedHandle, 1);
      } catch (err) {
        pinErr = err;
      }
      ctx.assert.ok(pinErr);
      ctx.assert.equal(pinErr.code, 'ERR_IP_UNICAST_IF');

      const pyPath = path.join(ctx.workspaceRoot, 'network', 'unicast_pin.py');
      const pythonCmd = ctx.proc.resolvePythonCmd(ctx.workspaceRoot);
      const pyScript = [
        'import json, socket, sys',
        'sys.path.insert(0, "network")',
        'import unicast_pin',
        's = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)',
        'fd = s.fileno()',
        's.close()',
        'raised = False',
        'try:',
        '    unicast_pin.pin_socket_to_interface(fd, 1)',
        'except OSError:',
        '    raised = True',
        'print(json.dumps({"raised": raised}))',
      ].join('\n');

      const pyRes = await ctx.proc.runCli(pythonCmd, ['-c', pyScript], {
        cwd: ctx.workspaceRoot,
        checkExistsPath: pyPath,
        parseJson: true,
      });
      ctx.assert.equal(pyRes.exitCode, 0, pyRes.stderr);
      ctx.assert.equal(pyRes.json.raised, true);
    },
  },

  {
    id: 'T2-F2.2-04',
    tier: 2,
    features: ['F2.2'],
    title: 'Non-existent ifIndex route lookup fails cleanly and connectPinnedTcp refuses closed port',
    description:
      'Queries GetBestRoute2 with non-existent ifIndex=999999 and asserts non-zero status; connects via connectPinnedTcp to an unused loopback port and asserts clean rejection.',
    timeoutMs: 15000,
    async run(ctx) {
      const route = getBestRoute('10.21.40.10', 999999);
      ctx.assert.notEqual(route.status, 0, 'Non-existent ifIndex 999999 must return non-zero GetBestRoute2 status');

      const sock = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: 0 });
      const unusedPort = sock.address().port;
      sock.close();

      let connErr = null;
      try {
        const stream = await connectPinnedTcp({
          ifIndex: 1,
          localIpv4: '127.0.0.1',
          host: '127.0.0.1',
          port: unusedPort,
          timeoutMs: 1500,
        });
        stream.destroy();
      } catch (err) {
        connErr = err;
      }
      ctx.assert.ok(connErr, 'connectPinnedTcp to closed port must reject');
    },
  },

  {
    id: 'T2-F2.2-05',
    tier: 2,
    features: ['F2.2'],
    title: 'Invalid socket handle/IPv4 rejection and cross-NIC pinned UDP exchange',
    description:
      'Verifies pinSocketToInterface rejects non-handle values, createPinnedUdpSocket rejects malformed IPv4, and tests cross-NIC pinned UDP datagram delivery when >=2 physical NICs exist.',
    timeoutMs: 15000,
    async run(ctx) {
      ctx.assert.throws(() => pinSocketToInterface('not-a-handle', 1), /Winsock SOCKET handle/i);
      ctx.assert.throws(
        () => createPinnedUdpSocket({ ifIndex: 1, localIpv4: 'not-an-ip' }),
        /valid IPv4/i
      );

      const validNics = listValidCampusNics();
      if (validNics.length >= 2) {
        const nicA = validNics[0];
        const nicB = validNics[1];
        const sockA = createPinnedUdpSocket({ ifIndex: nicA.ifIndex, localIpv4: nicA.ipv4, port: 0 });
        ctx.onCleanup(() => sockA.close());
        const sockB = createPinnedUdpSocket({ ifIndex: nicB.ifIndex, localIpv4: nicB.ipv4, port: 0 });
        ctx.onCleanup(() => sockB.close());

        ctx.assert.equal(sockA.getPinnedIfIndex(), nicA.ifIndex);
        ctx.assert.equal(sockB.getPinnedIfIndex(), nicB.ifIndex);

        const pkt = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Cross-NIC local UDP probe timed out')), 3000);
          sockB.once('message', (buf, rinfo) => {
            clearTimeout(timer);
            resolve({ text: buf.toString('utf8'), rinfo });
          });
          sockA.send(Buffer.from('CROSS_NIC_PIN_OK'), sockB.address().port, nicB.ipv4);
        });

        ctx.assert.equal(pkt.text, 'CROSS_NIC_PIN_OK');
        ctx.assert.equal(pkt.rinfo.address, nicA.ipv4);
      }
    },
  },
];
