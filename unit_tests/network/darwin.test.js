import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { darwinAdapters } from '../../network/darwin.js';
import { classifyNics, isVirtualAdapterMetadata } from '../../network/nic_classifier.js';
import {
  IP_BOUND_IF,
  IP_UNICAST_IF,
  connectPinnedTcp,
  createPinnedUdpSocket,
  getBestRoute,
  pinSocketToInterface,
} from '../../network/unicast_pin.js';

test('Darwin hardware ports and CIDRs filter tunnel, link-local and fake-IP addresses', () => {
  const entry = (address, prefix = 24) => ({ address, family: 'IPv4', cidr: `${address}/${prefix}` });
  const interfaces = {
    en0: [entry('10.1.2.3', 21), entry('169.254.20.1'), entry('198.19.255.254')],
    en2: [entry('192.168.8.4')], en7: [entry('10.7.0.1')],
    utun4: [entry('10.8.0.1'), entry('198.18.0.1')], bridge0: [entry('10.9.0.1')],
    lo0: [entry('127.0.0.1', 8)],
  };
  const ports = 'Hardware Port: Wi-Fi\nDevice: en0\n\nHardware Port: USB Ethernet\nDevice: en2\n';
  const adapters = darwinAdapters(interfaces, ports, (name) => 1 + Object.keys(interfaces).indexOf(name));
  const { valid, rejected, diagnostics } = classifyNics({ adapters });
  assert.deepEqual(valid.map((v) => [v.name, v.kind, v.subnet]), [
    ['en2', 'ethernet', '192.168.8.0/24'], ['en0', 'wifi', '10.1.0.0/21'],
  ]);
  assert.equal(rejected.filter((n) => n.reason === 'META_TUN_CIDR').length, 2);
  assert.equal(rejected.filter((n) => n.reason === 'APIPA_CIDR').length, 1);
  assert.equal(rejected.filter((n) => n.reason === 'VIRTUAL_ADAPTER').length, 3);
  assert.equal(diagnostics.hasMetaTun, true);
  assert.ok(classifyNics({ adapters, allowLoopback: true }).valid.some((n) => n.name === 'lo0'));
  assert.equal(isVirtualAdapterMetadata({ name: 'utun3', description: 'utun3' }), true);
  assert.equal(IP_BOUND_IF, 25);
  assert.equal(IP_UNICAST_IF, 31);
});

const nativeOptions = {
  skip: process.platform !== 'darwin' && 'Requires macOS hardware-port inventory and IP_BOUND_IF',
  timeout: 5000,
};

test('Darwin UDP verifies IP_BOUND_IF and exchanges a datagram on lo0', nativeOptions, async () => {
  const lo = classifyNics({ allowLoopback: true }).valid.find((n) => n.ipv4 === '127.0.0.1');
  assert.ok(lo, 'macOS lo0 must be active');
  const socket = createPinnedUdpSocket({ ifIndex: lo.ifIndex, localIpv4: lo.ipv4 });
  try {
    assert.equal(socket.getPinnedIfIndex(), lo.ifIndex);
    assert.equal(pinSocketToInterface(socket, lo.ifIndex).verifiedIfIndex, lo.ifIndex);
    const received = once(socket, 'message');
    assert.equal(socket.send(Buffer.from('udp'), socket.localPort, lo.ipv4), 3);
    assert.equal((await received)[0].toString(), 'udp');
    assert.throws(() => pinSocketToInterface(socket, 0xffffffff));
  } finally {
    socket.close();
  }
});

test('Darwin scoped route and TCP echo use the selected local interface', nativeOptions, async () => {
  const lo = classifyNics({ allowLoopback: true }).valid.find((n) => n.ipv4 === '127.0.0.1');
  assert.ok(lo, 'macOS lo0 must be active');
  assert.equal(getBestRoute(lo.ipv4, lo.ifIndex).srcIp, lo.ipv4);
  const server = net.createServer((socket) => socket.pipe(socket));
  server.listen(0, lo.ipv4);
  await once(server, 'listening');
  let stream;
  try {
    stream = await connectPinnedTcp({ ifIndex: lo.ifIndex, localIpv4: lo.ipv4,
      host: lo.ipv4, port: server.address().port });
    assert.equal(stream.localAddress, lo.ipv4);
    assert.equal(stream.verifiedIfIndex, lo.ifIndex);
    const received = once(stream, 'data');
    stream.write('tcp');
    assert.equal((await received)[0].toString(), 'tcp');
  } finally {
    stream?.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});
