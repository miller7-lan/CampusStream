import { connectAgentTcp, setupClipboardRestore } from '../tier1_host/_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T2-F1.11A-01',
    tier: 2,
    features: ['F1.11a'],
    title: 'Exact 1048576 bytes (1 MiB) clipboard acceptance and latency',
    description:
      'Writes an exact 1,048,576-byte ASCII payload via set_clipboard in <500ms and reads back identical length and contents.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await setupClipboardRestore(ctx, client);

      const payload = 'A'.repeat(1_048_576);
      const t0 = Date.now();
      const wr = await client.rpcOk('set_clipboard', { text: payload }, 10000);
      const writeMs = Date.now() - t0;
      ctx.assert.equal(wr.byteLength, 1_048_576);
      ctx.assert.assertLatencyUnder(writeMs, 500, '1 MiB set_clipboard');

      const rd = await client.rpcOk('get_clipboard', {}, 10000);
      ctx.assert.equal(rd.byteLength, 1_048_576);
      ctx.assert.equal(rd.text.length, 1_048_576);
      ctx.assert.equal(rd.text, payload);
      return { metrics: { writeMs, byteLength: rd.byteLength } };
    },
  },
  {
    id: 'T2-F1.11A-02',
    tier: 2,
    features: ['F1.11a'],
    title: 'Exact 1048577 bytes (1 MiB + 1) clipboard rejection preserves prior content',
    description:
      'Sets a sentinel clipboard string, attempts set_clipboard with 1,048,577 bytes expecting ERR_CLIPBOARD_TOO_LARGE, and verifies sentinel remains intact.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await setupClipboardRestore(ctx, client);

      const sentinel = 'KEEP-ME-INTACT-SENTINEL';
      await client.rpcOk('set_clipboard', { text: sentinel });

      const over = 'B'.repeat(1_048_577);
      const err = await client.rpcErr('set_clipboard', { text: over }, 'ERR_CLIPBOARD_TOO_LARGE', 10000);
      ctx.assert.match(err.message, /1048576/);

      const rd = await client.rpcOk('get_clipboard');
      ctx.assert.equal(rd.text, sentinel);
      return { metrics: { errorCode: err.code } };
    },
  },
  {
    id: 'T2-F1.11A-03',
    tier: 2,
    features: ['F1.11a'],
    title: 'Multi-byte UTF-8 1 MiB byte-cap boundary enforcement',
    description:
      'Verifies 349,525 3-byte CJK chars + 1 ASCII byte (1,048,576 UTF-8 bytes) passes while +1 byte (1,048,577 UTF-8 bytes) fails with ERR_CLIPBOARD_TOO_LARGE.',
    timeoutMs: 25000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await setupClipboardRestore(ctx, client);

      const exact = '中'.repeat(349_525) + 'a';
      ctx.assert.equal(Buffer.byteLength(exact, 'utf8'), 1_048_576);
      const wr = await client.rpcOk('set_clipboard', { text: exact }, 10000);
      ctx.assert.equal(wr.byteLength, 1_048_576);

      const over = exact + 'b';
      ctx.assert.equal(Buffer.byteLength(over, 'utf8'), 1_048_577);
      await client.rpcErr('set_clipboard', { text: over }, 'ERR_CLIPBOARD_TOO_LARGE', 10000);

      const rd = await client.rpcOk('get_clipboard', {}, 10000);
      ctx.assert.equal(rd.byteLength, 1_048_576);
      return { metrics: { exactChars: exact.length, exactBytes: rd.byteLength } };
    },
  },
  {
    id: 'T2-F1.11A-04',
    tier: 2,
    features: ['F1.11a'],
    title: 'Escaped > 2 MiB JSON command succeeds vs > 8 MiB ERR_LINE_TOO_LARGE',
    description:
      'Sends 1,048,576 quote characters (JSON-escaped > 2 MiB line) verifying matching id success, then sends a > 8 MiB line verifying ERR_LINE_TOO_LARGE and subsequent ping.',
    timeoutMs: 30000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await setupClipboardRestore(ctx, client);

      const quotes = '"'.repeat(1_048_576);
      const wr = await client.rpcOk('set_clipboard', { text: quotes }, 15000);
      ctx.assert.equal(wr.byteLength, 1_048_576);

      client.clearCapturedEvents();
      const oversizedLine = `{"id":"too-big","cmd":"ping","pad":"${'X'.repeat(8_450_000)}"}\n`;
      await client.sendRawLine(oversizedLine);
      const err = await client.waitForNullRpcError(8000, (e) => e.error?.code === 'ERR_LINE_TOO_LARGE');
      ctx.assert.equal(err.ok, false);

      const pong = await client.rpcOk('ping');
      ctx.assert.equal(pong.pong, true);
      return { metrics: { escapedSuccessBytes: wr.byteLength, oversizedError: err.error.code } };
    },
  },
  {
    id: 'T2-F1.11A-05',
    tier: 2,
    features: ['F1.11a'],
    title: 'Non-string set_clipboard payloads rejected with ERR_CLIPBOARD_INVALID',
    description:
      'Sends integer 12345 and null as set_clipboard text and verifies ok=false with error.code="ERR_CLIPBOARD_INVALID".',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await client.rpcErr('set_clipboard', { text: 12345 }, 'ERR_CLIPBOARD_INVALID');
      await client.rpcErr('set_clipboard', { text: null }, 'ERR_CLIPBOARD_INVALID');
      const pong = await client.rpcOk('ping');
      ctx.assert.equal(pong.pong, true);
      return { metrics: { invalidRejected: 2 } };
    },
  },
];
