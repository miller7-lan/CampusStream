import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { listValidCampusNics } from '../../../network/nic_classifier.js';
import {
  IP_UNICAST_IF,
  connectPinnedTcp,
  createPinnedUdpSocket,
  pinSocketToInterface,
  verifyCrossSubnetEgress,
} from '../../../network/unicast_pin.js';

const require = createRequire(import.meta.url);

export const tests = [
  {
    id: 'T1-F2.2-01',
    tier: 1,
    features: ['F2.2'],
    title: 'IP_UNICAST_IF === 31 across JS, native addon, and Python unicast_pin.py',
    description:
      'Verifies Winsock IPv4 IP_UNICAST_IF constant is 31 across network/unicast_pin.js, win_net_native.node, and network/unicast_pin.py.',
    timeoutMs: 15000,
    async run(ctx) {
      const nativePath = path.join(ctx.workspaceRoot, 'network', 'native', 'win_net_native.node');
      const pyModulePath = path.join(ctx.workspaceRoot, 'network', 'unicast_pin.py');
      ctx.assert.assertTargetExists(nativePath);
      ctx.assert.assertTargetExists(pyModulePath);

      const nativeAddon = require(nativePath);
      ctx.assert.equal(IP_UNICAST_IF, 31);
      ctx.assert.equal(nativeAddon.IP_UNICAST_IF, 31);

      const pythonCmd = ctx.proc.resolvePythonCmd(ctx.workspaceRoot);
      const pyRes = await ctx.proc.runCli(
        pythonCmd,
        [
          '-c',
          'import json, sys; sys.path.insert(0, "network"); import unicast_pin; print(json.dumps({"ip_unicast_if": unicast_pin.IP_UNICAST_IF, "ipproto_ip": unicast_pin.IPPROTO_IP}))',
        ],
        {
          cwd: ctx.workspaceRoot,
          checkExistsPath: pyModulePath,
          parseJson: true,
        }
      );

      ctx.assert.equal(pyRes.exitCode, 0, `Python unicast_pin check failed: ${pyRes.stderr}`);
      ctx.assert.equal(pyRes.json.ip_unicast_if, 31);
      ctx.assert.equal(pyRes.json.ipproto_ip, 0);
    },
  },

  {
    id: 'T1-F2.2-02',
    tier: 1,
    features: ['F2.2'],
    title: 'Pinned UDP socket roundtrip and pinSocketToInterface re-pin verification',
    description:
      'Creates two loopback UDP sockets pinned to ifIndex=1 via createPinnedUdpSocket, exchanges datagrams, and verifies getsockopt IP_UNICAST_IF === 1.',
    timeoutMs: 15000,
    async run(ctx) {
      const sockA = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: 0 });
      ctx.onCleanup(() => sockA.close());
      const sockB = createPinnedUdpSocket({ ifIndex: 1, localIpv4: '127.0.0.1', port: 0 });
      ctx.onCleanup(() => sockB.close());

      ctx.assert.equal(sockA.getPinnedIfIndex(), 1);
      ctx.assert.equal(sockB.getPinnedIfIndex(), 1);

      const repin = pinSocketToInterface(sockA, 1, '127.0.0.1');
      ctx.assert.equal(repin.ok, true);
      ctx.assert.equal(repin.ipUnicastIf, 31);
      ctx.assert.equal(repin.verifiedIfIndex, 1);

      const received = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('UDP loopback roundtrip timed out')), 3000);
        sockB.once('message', (buf, rinfo) => {
          clearTimeout(timer);
          resolve({ text: buf.toString('utf8'), rinfo });
        });
        sockA.send(Buffer.from('CAMPUS_PIN_UDP_OK'), sockB.address().port, '127.0.0.1');
      });

      ctx.assert.equal(received.text, 'CAMPUS_PIN_UDP_OK');
      ctx.assert.equal(received.rinfo.address, '127.0.0.1');
      ctx.assert.equal(received.rinfo.port, sockA.address().port);
    },
  },

  {
    id: 'T1-F2.2-03',
    tier: 1,
    features: ['F2.2'],
    title: 'connectPinnedTcp bidirectional stream with verifiedIfIndex',
    description:
      'Connects via connectPinnedTcp to a local TCP echo server on 127.0.0.1 and verifies verifiedIfIndex === 1, localAddress, and full duplex echo.',
    timeoutMs: 15000,
    async run(ctx) {
      const server = net.createServer((socket) => {
        socket.on('data', (chunk) => socket.write(chunk));
      });
      ctx.onCleanup(
        () =>
          new Promise((resolve) => {
            server.close(() => resolve());
          })
      );

      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });

      const { port } = server.address();
      const stream = await connectPinnedTcp({
        ifIndex: 1,
        localIpv4: '127.0.0.1',
        host: '127.0.0.1',
        port,
        timeoutMs: 3000,
      });
      ctx.onCleanup(() => stream.destroy());

      ctx.assert.equal(stream.verifiedIfIndex, 1);
      ctx.assert.equal(stream.localAddress, '127.0.0.1');
      ctx.assert.equal(stream.remoteAddress, '127.0.0.1');
      ctx.assert.equal(stream.remotePort, port);

      const echoed = await new Promise((resolve, reject) => {
        const chunks = [];
        const timer = setTimeout(() => reject(new Error('TCP echo timed out')), 3000);
        stream.on('data', (d) => {
          chunks.push(d);
          const joined = Buffer.concat(chunks).toString('utf8');
          if (joined === 'PINNED_TCP_ECHO_PAYLOAD') {
            clearTimeout(timer);
            resolve(joined);
          }
        });
        stream.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        stream.write('PINNED_TCP_ECHO_PAYLOAD');
      });

      ctx.assert.equal(echoed, 'PINNED_TCP_ECHO_PAYLOAD');
    },
  },

  {
    id: 'T1-F2.2-04',
    tier: 1,
    features: ['F2.2'],
    title: 'Real campus physical NICs bypass Meta TUN default route via IP_UNICAST_IF',
    description:
      'Calls verifyCrossSubnetEgress for every valid physical campus NIC toward cross-subnet target 10.21.40.10 and confirms pinned route uses physical ifIndex and srcIp.',
    timeoutMs: 15000,
    async run(ctx) {
      const validNics = listValidCampusNics();
      ctx.assert.ok(validNics.length >= 1, 'Expected at least 1 valid campus NIC');

      const defaultRoutes = await ctx.env.getDefaultIpv4Routes();
      const hasMetaDefault = defaultRoutes.some((r) => ctx.env.isIpv4InCidr(r.nextHop, '198.18.0.0', 15));

      const results = [];
      for (const nic of validNics) {
        const egress = verifyCrossSubnetEgress({
          ifIndex: nic.ifIndex,
          localIpv4: nic.ipv4,
          destIpv4: '10.21.40.10',
        });
        ctx.assert.equal(egress.pinned.status, 0, `GetBestRoute2 failed for ${nic.name}`);
        ctx.assert.equal(egress.pinned.ifIndex, nic.ifIndex);
        ctx.assert.equal(egress.pinned.srcIp, nic.ipv4);
        ctx.assert.equal(egress.pinnedBypassesMeta, true);
        if (hasMetaDefault && defaultRoutes[0]?.routeMetric === 0) {
          ctx.assert.equal(
            egress.unpinnedHijackedByMeta,
            true,
            'With metric-0 Meta TUN default route active, unpinned cross-subnet lookup should hit 198.18.0.0/15'
          );
        }
        results.push({
          ifIndex: nic.ifIndex,
          ipv4: nic.ipv4,
          unpinnedSrcIp: egress.unpinned.srcIp,
          pinnedSrcIp: egress.pinned.srcIp,
        });
      }

      return { metrics: { testedNics: results.length, hasMetaDefault } };
    },
  },

  {
    id: 'T1-F2.2-05',
    tier: 1,
    features: ['F2.2'],
    title: 'Python unicast_pin.py UDP/TCP pinning and GetBestRoute2 bypass check',
    description:
      'Executes Python network/unicast_pin.py via venv Python to test create_pinned_udp_socket, create_pinned_tcp_socket, and get_best_route_ipv4 on physical NICs.',
    timeoutMs: 15000,
    async run(ctx) {
      const pyPath = path.join(ctx.workspaceRoot, 'network', 'unicast_pin.py');
      const pythonCmd = ctx.proc.resolvePythonCmd(ctx.workspaceRoot);
      const validNics = listValidCampusNics();
      ctx.assert.ok(validNics.length >= 1);
      const firstNic = validNics[0];

      const pyScript = [
        'import json, socket, sys',
        'sys.path.insert(0, "network")',
        'import unicast_pin',
        'u_recv, u_recv_info = unicast_pin.create_pinned_udp_socket(1, "127.0.0.1")',
        'u_send, u_send_info = unicast_pin.create_pinned_udp_socket(1, "127.0.0.1")',
        'try:',
        '    u_send.sendto(b"PY_PIN_OK", ("127.0.0.1", u_recv_info["local_port"]))',
        '    u_recv.settimeout(2.0)',
        '    data, _ = u_recv.recvfrom(1024)',
        'finally:',
        '    u_recv.close()',
        '    u_send.close()',
        't_sock, t_info = unicast_pin.create_pinned_tcp_socket(1, "127.0.0.1")',
        't_sock.close()',
        `route = unicast_pin.get_best_route_ipv4("10.21.40.10", ${firstNic.ifIndex})`,
        'print(json.dumps({',
        '    "udp_payload": data.decode("utf-8"),',
        '    "udp_if": u_send_info["verified_if_index"],',
        '    "tcp_if": t_info["verified_if_index"],',
        '    "route": route,',
        '}))',
      ].join('\n');

      const res = await ctx.proc.runCli(pythonCmd, ['-c', pyScript], {
        cwd: ctx.workspaceRoot,
        checkExistsPath: pyPath,
        parseJson: true,
      });

      ctx.assert.equal(res.exitCode, 0, `Python test failed: ${res.stderr}`);
      ctx.assert.equal(res.json.udp_payload, 'PY_PIN_OK');
      ctx.assert.equal(res.json.udp_if, 1);
      ctx.assert.equal(res.json.tcp_if, 1);
      ctx.assert.equal(res.json.route.status, 0);
      ctx.assert.equal(res.json.route.if_index, firstNic.ifIndex);
      ctx.assert.equal(res.json.route.src_ip, firstNic.ipv4);
    },
  },
];
