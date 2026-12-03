import path from 'node:path';
import {
  classifyNics,
  computeSubnetCidr,
  ipInCidr,
  listRejectedNics,
  listValidCampusNics,
} from '../../../network/nic_classifier.js';

export const tests = [
  {
    id: 'T1-F2.1-01',
    tier: 1,
    features: ['F2.1'],
    title: 'CLI nic_classifier.js --json --include-rejected classifies campus NICs and excludes TUN/APIPA',
    description:
      'Executes node network/nic_classifier.js --json --include-rejected and validates schema, RFC1918 physical NICs, and exclusion of 198.18.0.0/15 and 169.254.0.0/16.',
    timeoutMs: 15000,
    async run(ctx) {
      const cliPath = path.join(ctx.workspaceRoot, 'network', 'nic_classifier.js');
      const res = await ctx.proc.runCli(
        process.execPath,
        [cliPath, '--json', '--include-rejected'],
        {
          cwd: ctx.workspaceRoot,
          checkExistsPath: cliPath,
          parseJson: true,
        }
      );

      ctx.assert.equal(res.exitCode, 0, `nic_classifier.js exited with ${res.exitCode}: ${res.stderr}`);
      ctx.assert.ok(res.json && typeof res.json === 'object', 'CLI must output JSON object');
      ctx.assert.ok(Array.isArray(res.json.valid), 'valid must be an array');
      ctx.assert.ok(Array.isArray(res.json.rejected), 'rejected must be an array');
      ctx.assert.ok(res.json.diagnostics && typeof res.json.diagnostics === 'object', 'diagnostics must exist');
      ctx.assert.equal(res.json.diagnostics.validCount, res.json.valid.length);
      ctx.assert.equal(res.json.diagnostics.rejectedCount, res.json.rejected.length);
      ctx.assert.ok(res.json.valid.length >= 1, 'Host must expose at least one valid physical campus NIC');

      for (const nic of res.json.valid) {
        ctx.assert.ok(Number.isInteger(nic.ifIndex) && nic.ifIndex > 0, `invalid ifIndex: ${nic.ifIndex}`);
        ctx.assert.equal(typeof nic.name, 'string');
        ctx.assert.equal(typeof nic.description, 'string');
        ctx.assert.equal(typeof nic.ipv4, 'string');
        ctx.assert.ok(Number.isInteger(nic.prefixLen) && nic.prefixLen > 0 && nic.prefixLen <= 32);
        ctx.assert.equal(typeof nic.gateway, 'string');
        ctx.assert.equal(typeof nic.subnet, 'string');
        ctx.assert.equal(typeof nic.linkSpeedMbps, 'number');
        ctx.assert.equal(typeof nic.isWireless, 'boolean');
        ctx.assert.equal(typeof nic.metric, 'number');
        ctx.assert.equal(typeof nic.priorityScore, 'number');

        ctx.assert.ok(
          !ipInCidr(nic.ipv4, '198.18.0.0/15'),
          `Meta TUN IP leaked into valid list: ${nic.ipv4}`
        );
        ctx.assert.ok(
          !ipInCidr(nic.ipv4, '169.254.0.0/16'),
          `APIPA IP leaked into valid list: ${nic.ipv4}`
        );
        ctx.assert.ok(
          !ipInCidr(nic.ipv4, '127.0.0.0/8'),
          `Loopback IP leaked into valid list without --allow-loopback: ${nic.ipv4}`
        );
        ctx.assert.ok(
          !ipInCidr(nic.ipv4, '100.64.0.0/10'),
          `CGNAT IP leaked into valid list without --allow-cgnat: ${nic.ipv4}`
        );
        ctx.assert.ok(
          ipInCidr(nic.ipv4, '10.0.0.0/8') ||
            ipInCidr(nic.ipv4, '172.16.0.0/12') ||
            ipInCidr(nic.ipv4, '192.168.0.0/16'),
          `Valid NIC IP must be RFC1918 private IPv4, got ${nic.ipv4}`
        );
      }

      const apiRejected = listRejectedNics();
      ctx.assert.ok(Array.isArray(apiRejected), 'listRejectedNics() must return an array');
      ctx.assert.equal(
        apiRejected.length,
        res.json.rejected.length,
        'listRejectedNics() count must match CLI rejected count'
      );
      for (const rej of apiRejected) {
        ctx.assert.equal(typeof rej.reason, 'string');
        ctx.assert.ok(rej.reason.length > 0, 'Rejected NIC entry must include a non-empty reason');
      }

      return {
        metrics: {
          validCount: res.json.valid.length,
          rejectedCount: res.json.rejected.length,
          hasMetaTun: Boolean(res.json.diagnostics.hasMetaTun),
        },
      };
    },
  },

  {
    id: 'T1-F2.1-02',
    tier: 1,
    features: ['F2.1'],
    title: 'Cross-check nic_classifier.js valid NICs against Windows adapter attributes',
    description:
      'Compares nic_classifier.js --json output with ctx.env.getWindowsAdapters() local physical adapter probe (zero external network calls).',
    timeoutMs: 15000,
    async run(ctx) {
      const cliPath = path.join(ctx.workspaceRoot, 'network', 'nic_classifier.js');
      const [cliRes, winAdapters] = await Promise.all([
        ctx.proc.runCli(process.execPath, [cliPath, '--json'], {
          cwd: ctx.workspaceRoot,
          checkExistsPath: cliPath,
          parseJson: true,
        }),
        ctx.env.getWindowsAdapters(),
      ]);

      ctx.assert.equal(cliRes.exitCode, 0);
      const winByIfIndex = new Map(winAdapters.map((a) => [a.ifIndex, a]));
      const physicalCandidates = winAdapters.filter((a) => a.isPhysicalCampusCandidate);

      ctx.assert.ok(physicalCandidates.length >= 1, 'Expected at least 1 Windows physical campus candidate');
      ctx.assert.equal(
        cliRes.json.valid.length,
        physicalCandidates.length,
        `Classifier valid count (${cliRes.json.valid.length}) must match physical candidates (${physicalCandidates.length})`
      );

      for (const nic of cliRes.json.valid) {
        const win = winByIfIndex.get(nic.ifIndex);
        ctx.assert.ok(win, `Classified ifIndex ${nic.ifIndex} missing from Windows adapter list`);
        ctx.assert.equal(nic.ipv4, win.ipv4);
        ctx.assert.equal(nic.prefixLen, win.prefixLen);
        ctx.assert.equal(nic.virtual ?? false, false);
        ctx.assert.equal(win.isVirtualAdapter, false);
        ctx.assert.equal(win.isMetaTun, false);
        ctx.assert.equal(win.isApipa, false);
        if (win.gateway) {
          ctx.assert.equal(nic.gateway, win.gateway);
        }
      }

      return {
        metrics: {
          matchedIfIndices: cliRes.json.valid.map((n) => n.ifIndex),
        },
      };
    },
  },

  {
    id: 'T1-F2.1-03',
    tier: 1,
    features: ['F2.1'],
    title: 'CLI --allow-loopback includes 127.0.0.1 while keeping Meta TUN excluded',
    description:
      'Runs node network/nic_classifier.js --json --allow-loopback and verifies loopback appears as valid while 198.18.0.0/15 remains excluded.',
    timeoutMs: 15000,
    async run(ctx) {
      const cliPath = path.join(ctx.workspaceRoot, 'network', 'nic_classifier.js');
      const res = await ctx.proc.runCli(
        process.execPath,
        [cliPath, '--json', '--allow-loopback', '--include-rejected'],
        {
          cwd: ctx.workspaceRoot,
          checkExistsPath: cliPath,
          parseJson: true,
        }
      );

      ctx.assert.equal(res.exitCode, 0);
      const loopbackNic = res.json.valid.find((n) => n.ipv4 === '127.0.0.1');
      ctx.assert.ok(loopbackNic, '127.0.0.1 loopback adapter must appear in valid when --allow-loopback is set');
      ctx.assert.equal(loopbackNic.kind, 'loopback');
      ctx.assert.equal(loopbackNic.isLoopback, true);
      ctx.assert.equal(
        res.json.valid.some((n) => ipInCidr(n.ipv4, '198.18.0.0/15')),
        false,
        'Meta TUN 198.18.0.0/15 must remain excluded even with --allow-loopback'
      );
    },
  },

  {
    id: 'T1-F2.1-04',
    tier: 1,
    features: ['F2.1'],
    title: 'CLI --sort balanced vs --sort throughput priority ordering',
    description:
      'Runs nic_classifier.js with --sort balanced and --sort throughput and verifies sortMode metadata and descending priorityScore order.',
    timeoutMs: 15000,
    async run(ctx) {
      const cliPath = path.join(ctx.workspaceRoot, 'network', 'nic_classifier.js');
      const [balRes, thrRes] = await Promise.all([
        ctx.proc.runCli(process.execPath, [cliPath, '--json', '--sort', 'balanced'], {
          cwd: ctx.workspaceRoot,
          checkExistsPath: cliPath,
          parseJson: true,
        }),
        ctx.proc.runCli(process.execPath, [cliPath, '--json', '--sort', 'throughput'], {
          cwd: ctx.workspaceRoot,
          checkExistsPath: cliPath,
          parseJson: true,
        }),
      ]);

      ctx.assert.equal(balRes.exitCode, 0);
      ctx.assert.equal(thrRes.exitCode, 0);
      ctx.assert.equal(balRes.json.diagnostics.sortMode, 'balanced');
      ctx.assert.equal(thrRes.json.diagnostics.sortMode, 'throughput');

      for (const list of [balRes.json.valid, thrRes.json.valid]) {
        for (let i = 1; i < list.length; i += 1) {
          ctx.assert.ok(
            list[i - 1].priorityScore >= list[i].priorityScore,
            `Expected descending priorityScore: ${list[i - 1].priorityScore} >= ${list[i].priorityScore}`
          );
        }
      }

      if (balRes.json.diagnostics.hasEthernet && balRes.json.diagnostics.hasWifi) {
        const eth = balRes.json.valid.find((n) => n.kind === 'ethernet');
        const wifi = balRes.json.valid.find((n) => n.kind === 'wifi');
        if (eth && wifi && wifi.linkSpeedMbps > eth.linkSpeedMbps + 50 && wifi.gateway && eth.gateway) {
          ctx.assert.equal(
            thrRes.json.valid[0].kind,
            'wifi',
            'In throughput mode, significantly faster Wi-Fi with gateway should rank first'
          );
        }
      }
    },
  },

  {
    id: 'T1-F2.1-05',
    tier: 1,
    features: ['F2.1'],
    title: 'Module API classifyNics & listValidCampusNics across RFC1918 subnets and kinds',
    description:
      'Verifies classifyNics and listValidCampusNics compute accurate subnet CIDRs, kind (ethernet/wifi), and diagnostics across 10/8, 172.16/12, and 192.168/16.',
    timeoutMs: 10000,
    async run(ctx) {
      const adapters = [
        {
          ifIndex: 8,
          name: '以太网',
          description: 'Realtek PCIe GbE Family Controller',
          operStatus: 1,
          ifType: 6,
          physicalMediumType: 14,
          hardwareInterface: true,
          connectorPresent: true,
          isVirtual: false,
          ipv4: '10.21.35.181',
          prefixLen: 24,
          dadState: 4,
          gateway: '10.21.35.254',
          linkSpeedMbps: 100,
          metric: 35,
        },
        {
          ifIndex: 9,
          name: 'WLAN 4',
          description: 'Intel(R) Wi-Fi 6E AX211 160MHz',
          operStatus: 1,
          ifType: 71,
          physicalMediumType: 9,
          hardwareInterface: true,
          connectorPresent: true,
          isVirtual: false,
          ipv4: '172.16.12.44',
          prefixLen: 20,
          dadState: 4,
          gateway: '172.16.0.1',
          linkSpeedMbps: 229,
          metric: 45,
        },
        {
          ifIndex: 12,
          name: 'USB-LAN',
          description: 'ASIX USB to Gigabit Ethernet',
          operStatus: 1,
          ifType: 6,
          physicalMediumType: 14,
          hardwareInterface: true,
          connectorPresent: true,
          isVirtual: false,
          ipv4: '192.168.50.7',
          prefixLen: 24,
          dadState: 4,
          gateway: '',
          linkSpeedMbps: 1000,
          metric: 25,
        },
      ];

      const classified = classifyNics({ adapters, sortMode: 'balanced' });
      const listed = listValidCampusNics({ adapters, sortMode: 'balanced' });

      ctx.assert.equal(classified.valid.length, 3);
      ctx.assert.equal(classified.rejected.length, 0);
      ctx.assert.equal(classified.diagnostics.hasEthernet, true);
      ctx.assert.equal(classified.diagnostics.hasWifi, true);
      ctx.assert.deepEqual(listed, classified.valid);

      const byIdx = new Map(classified.valid.map((n) => [n.ifIndex, n]));
      ctx.assert.equal(byIdx.get(8).subnet, computeSubnetCidr('10.21.35.181', 24));
      ctx.assert.equal(byIdx.get(8).subnet, '10.21.35.0/24');
      ctx.assert.equal(byIdx.get(8).kind, 'ethernet');
      ctx.assert.equal(byIdx.get(8).isWireless, false);

      ctx.assert.equal(byIdx.get(9).subnet, '172.16.0.0/20');
      ctx.assert.equal(byIdx.get(9).kind, 'wifi');
      ctx.assert.equal(byIdx.get(9).isWireless, true);

      ctx.assert.equal(byIdx.get(12).subnet, '192.168.50.0/24');
      ctx.assert.equal(byIdx.get(12).kind, 'ethernet');
    },
  },
];
