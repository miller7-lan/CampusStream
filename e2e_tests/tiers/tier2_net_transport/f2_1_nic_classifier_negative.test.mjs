import {
  classifyIpv4Address,
  classifyNics,
  ipInCidr,
  requireCampusNics,
} from '../../../network/nic_classifier.js';

export const tests = [
  {
    id: 'T2-F2.1-01',
    tier: 2,
    features: ['F2.1'],
    title: 'Boundary CIDR classification around Meta TUN 198.18.0.0/15',
    description:
      'Verifies exact inclusive/exclusive boundaries of 198.18.0.0/15: 198.17.255.255 and 198.20.0.0 are NOT META_TUN_CIDR, while 198.18.0.0 and 198.19.255.255 are META_TUN_CIDR.',
    timeoutMs: 10000,
    async run(ctx) {
      const below = classifyIpv4Address('198.17.255.255');
      const start = classifyIpv4Address('198.18.0.0');
      const mid = classifyIpv4Address('198.18.0.1');
      const end = classifyIpv4Address('198.19.255.255');
      const above = classifyIpv4Address('198.20.0.0');

      ctx.assert.equal(below.allowed, false);
      ctx.assert.equal(below.reason, 'NON_PRIVATE_CIDR');
      ctx.assert.equal(ipInCidr('198.17.255.255', '198.18.0.0/15'), false);

      ctx.assert.equal(start.allowed, false);
      ctx.assert.equal(start.reason, 'META_TUN_CIDR');
      ctx.assert.equal(mid.reason, 'META_TUN_CIDR');
      ctx.assert.equal(end.allowed, false);
      ctx.assert.equal(end.reason, 'META_TUN_CIDR');

      ctx.assert.equal(above.allowed, false);
      ctx.assert.equal(above.reason, 'NON_PRIVATE_CIDR');
      ctx.assert.equal(ipInCidr('198.20.0.0', '198.18.0.0/15'), false);
    },
  },

  {
    id: 'T2-F2.1-02',
    tier: 2,
    features: ['F2.1'],
    title: 'Boundary CIDRs for APIPA, CGNAT, Loopback, Reserved, and malformed IPv4',
    description:
      'Tests boundary addresses for 169.254.0.0/16, 100.64.0.0/10, 127.0.0.0/8, 224.0.0.0/4, 240.0.0.0/4, and malformed IPv4 strings.',
    timeoutMs: 10000,
    async run(ctx) {
      ctx.assert.equal(classifyIpv4Address('169.253.255.255').reason, 'NON_PRIVATE_CIDR');
      ctx.assert.equal(classifyIpv4Address('169.254.0.0').reason, 'APIPA_CIDR');
      ctx.assert.equal(classifyIpv4Address('169.254.255.255').reason, 'APIPA_CIDR');
      ctx.assert.equal(classifyIpv4Address('169.255.0.0').reason, 'NON_PRIVATE_CIDR');

      ctx.assert.equal(classifyIpv4Address('100.63.255.255').reason, 'NON_PRIVATE_CIDR');
      ctx.assert.equal(classifyIpv4Address('100.64.0.0').reason, 'CGNAT');
      ctx.assert.equal(classifyIpv4Address('100.127.255.255').reason, 'CGNAT');
      ctx.assert.equal(classifyIpv4Address('100.128.0.0').reason, 'NON_PRIVATE_CIDR');
      ctx.assert.equal(classifyIpv4Address('100.64.0.1', { allowCgnat: true }).allowed, true);

      ctx.assert.equal(classifyIpv4Address('127.0.0.1').reason, 'LOOPBACK');
      ctx.assert.equal(classifyIpv4Address('127.0.0.1', { allowLoopback: true }).allowed, true);

      ctx.assert.equal(classifyIpv4Address('0.0.0.1').reason, 'RESERVED_CIDR');
      ctx.assert.equal(classifyIpv4Address('224.0.0.251').reason, 'RESERVED_CIDR');
      ctx.assert.equal(classifyIpv4Address('240.0.0.1').reason, 'RESERVED_CIDR');

      for (const bad of ['', '999.1.1.1', '10.21.1', null, undefined]) {
        const res = classifyIpv4Address(bad);
        ctx.assert.equal(res.allowed, false);
        ctx.assert.equal(res.reason, 'INVALID_IPV4');
      }
    },
  },

  {
    id: 'T2-F2.1-03',
    tier: 2,
    features: ['F2.1'],
    title: 'Connected Sangfor aTrust VNIC and virtual adapters rejected even with RFC1918 IP',
    description:
      'Verifies adapters with virtual descriptions/flags (aTrust renamed 本地连接, Hyper-V, WireGuard, Clash, ZeroTier, Tailscale, ifType 53/131) are rejected as VIRTUAL_ADAPTER.',
    timeoutMs: 10000,
    async run(ctx) {
      const adapters = [
        {
          ifIndex: 26,
          name: '本地连接',
          description: 'Sangfor aTrust VNIC',
          operStatus: 1,
          dadState: 4,
          ipv4: '10.99.1.5',
          prefixLen: 24,
          isVirtual: true,
        },
        {
          ifIndex: 30,
          name: 'vEthernet (Default Switch)',
          description: 'Hyper-V Virtual Ethernet Adapter',
          operStatus: 1,
          dadState: 4,
          ipv4: '172.24.0.1',
          prefixLen: 20,
        },
        {
          ifIndex: 31,
          name: 'wg0',
          description: 'WireGuard Tunnel',
          operStatus: 1,
          dadState: 4,
          ifType: 53,
          ipv4: '10.66.66.2',
          prefixLen: 24,
        },
        {
          ifIndex: 32,
          name: 'ZeroTier One',
          description: 'ZeroTier Virtual Port',
          operStatus: 1,
          dadState: 4,
          ifType: 131,
          ipv4: '10.147.20.5',
          prefixLen: 24,
        },
      ];

      const res = classifyNics({ adapters });
      ctx.assert.equal(res.valid.length, 0);
      ctx.assert.equal(res.rejected.length, 4);
      for (const r of res.rejected) {
        ctx.assert.equal(r.reason, 'VIRTUAL_ADAPTER', `Expected VIRTUAL_ADAPTER for ${r.name}, got ${r.reason}`);
      }
    },
  },

  {
    id: 'T2-F2.1-04',
    tier: 2,
    features: ['F2.1'],
    title: 'Disconnected, tentative DAD, skipAsSource, and empty-address NICs rejected at Stage 1',
    description:
      'Verifies operStatus !== 1, dadState !== 4, skipAsSource === true, and missing unicastAddresses are all rejected with DISCONNECTED before CIDR/virtual stages.',
    timeoutMs: 10000,
    async run(ctx) {
      const adapters = [
        { ifIndex: 10, name: 'DownEth', operStatus: 2, dadState: 4, ipv4: '10.21.35.10' },
        { ifIndex: 11, name: 'TentativeWifi', operStatus: 1, dadState: 1, ipv4: '10.21.161.10' },
        { ifIndex: 12, name: 'SkipSource', operStatus: 1, dadState: 4, skipAsSource: true, ipv4: '10.21.35.11' },
        { ifIndex: 13, name: 'NoAddr', operStatus: 1, unicastAddresses: [] },
      ];

      const res = classifyNics({ adapters });
      ctx.assert.equal(res.valid.length, 0);
      ctx.assert.equal(res.rejected.length, 4);
      for (const r of res.rejected) {
        ctx.assert.equal(r.reason, 'DISCONNECTED');
      }
    },
  },

  {
    id: 'T2-F2.1-05',
    tier: 2,
    features: ['F2.1'],
    title: 'requireCampusNics throws ERR_NO_CAMPUS_NIC and MAXULONG64 link speed clamps to 0',
    description:
      'Verifies requireCampusNics throws ERR_NO_CAMPUS_NIC with diagnostics when only TUN/APIPA/virtual NICs exist, and verifies MAXULONG64 transmitLinkSpeedBps clamps to 0.',
    timeoutMs: 10000,
    async run(ctx) {
      let caught = null;
      try {
        requireCampusNics({
          adapters: [
            { ifIndex: 63, name: 'Meta', description: 'Meta Tunnel', operStatus: 1, dadState: 4, ipv4: '198.18.0.1' },
            { ifIndex: 26, name: 'aTrust', description: 'Sangfor aTrust VNIC', operStatus: 2, dadState: 1, ipv4: '169.254.72.2' },
          ],
        });
      } catch (err) {
        caught = err;
      }

      ctx.assert.ok(caught, 'requireCampusNics must throw when zero valid NICs exist');
      ctx.assert.equal(caught.code, 'ERR_NO_CAMPUS_NIC');
      ctx.assert.ok(Array.isArray(caught.rejected) && caught.rejected.length === 2);
      ctx.assert.equal(caught.diagnostics.hasMetaTun, true);

      const maxU64Test = classifyNics({
        adapters: [
          {
            ifIndex: 8,
            name: 'EthMaxU64',
            description: 'Realtek PCIe GbE',
            operStatus: 1,
            dadState: 4,
            ipv4: '10.21.35.181',
            prefixLen: 24,
            transmitLinkSpeedBps: 18446744073709551615,
          },
        ],
      });
      ctx.assert.equal(maxU64Test.valid.length, 1);
      ctx.assert.equal(maxU64Test.valid[0].linkSpeedMbps, 0);
    },
  },
];
