import { connectAgentTcp, setupClipboardRestore } from './_host_agent_helpers.mjs';

export const tests = [
  {
    id: 'T1-F1.11A-01',
    tier: 1,
    features: ['F1.11a'],
    title: 'ASCII set_clipboard and get_clipboard roundtrip',
    description:
      'Snapshots clipboard, writes an ASCII payload via set_clipboard, reads it back via get_clipboard verifying exact text/byteLength, and restores original clipboard in cleanup.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await setupClipboardRestore(ctx, client);

      const sample = `CampusStream-ASCII-${Date.now()}`;
      const expectedBytes = Buffer.byteLength(sample, 'utf8');
      const wr = await client.rpcOk('set_clipboard', { text: sample });
      ctx.assert.equal(wr.ok, true);
      ctx.assert.equal(wr.byteLength, expectedBytes);

      const rd = await client.rpcOk('get_clipboard');
      ctx.assert.equal(rd.available, true);
      ctx.assert.equal(rd.text, sample);
      ctx.assert.equal(rd.byteLength, expectedBytes);
      return { metrics: { byteLength: rd.byteLength, seq: rd.seq } };
    },
  },
  {
    id: 'T1-F1.11A-02',
    tier: 1,
    features: ['F1.11a'],
    title: 'Unicode CJK, emoji, and CRLF multiline clipboard roundtrip',
    description:
      'Writes a multiline UTF-8 payload containing CJK characters, emoji, CRLF, and tab, and verifies lossless roundtrip and UTF-8 byteLength.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await setupClipboardRestore(ctx, client);

      const sample = '校园网远控\r\nLine2 🚀\tTab';
      const expectedBytes = Buffer.byteLength(sample, 'utf8');
      const wr = await client.rpcOk('set_clipboard', { text: sample });
      ctx.assert.equal(wr.byteLength, expectedBytes);

      const rd = await client.rpcOk('get_clipboard');
      ctx.assert.equal(rd.available, true);
      ctx.assert.equal(rd.text, sample);
      ctx.assert.equal(rd.byteLength, expectedBytes);
      return { metrics: { byteLength: rd.byteLength } };
    },
  },
  {
    id: 'T1-F1.11A-03',
    tier: 1,
    features: ['F1.11a'],
    title: 'Empty string set_clipboard roundtrip',
    description:
      'Writes an empty string "" to the clipboard and verifies byteLength=0 and get_clipboard returns empty text.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await setupClipboardRestore(ctx, client);

      const wr = await client.rpcOk('set_clipboard', { text: '' });
      ctx.assert.equal(wr.ok, true);
      ctx.assert.equal(wr.byteLength, 0);

      const rd = await client.rpcOk('get_clipboard');
      ctx.assert.equal(rd.text, '');
      ctx.assert.equal(rd.byteLength, 0);
      return { metrics: { seq: rd.seq } };
    },
  },
  {
    id: 'T1-F1.11A-04',
    tier: 1,
    features: ['F1.11a'],
    title: 'Clipboard sequence number monotonicity across writes',
    description:
      'Verifies Win32 clipboard seq increases strictly across consecutive set_clipboard calls and remains constant across repeated get_clipboard reads.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await setupClipboardRestore(ctx, client);

      const w1 = await client.rpcOk('set_clipboard', { text: 'seq-test-1' });
      const r1 = await client.rpcOk('get_clipboard');
      const r2 = await client.rpcOk('get_clipboard');
      ctx.assert.equal(r1.seq, w1.seq);
      ctx.assert.equal(r2.seq, r1.seq);

      const w2 = await client.rpcOk('set_clipboard', { text: 'seq-test-2' });
      ctx.assert.ok(w2.seq > w1.seq, `Expected w2.seq (${w2.seq}) > w1.seq (${w1.seq})`);
      return { metrics: { seq1: w1.seq, seq2: w2.seq } };
    },
  },
  {
    id: 'T1-F1.11A-05',
    tier: 1,
    features: ['F1.11a'],
    title: 'JSON-escaped quotes and backslashes clipboard roundtrip',
    description:
      'Writes a string containing quotes, backslashes, and newlines over NDJSON and verifies lossless CRPC framing and clipboard roundtrip.',
    timeoutMs: 15000,
    async run(ctx) {
      const client = await connectAgentTcp(ctx);
      await setupClipboardRestore(ctx, client);

      const sample = '{"k":"v\\n\\"quoted\\"", "path":"C:\\\\Users\\\\Demo"}';
      const wr = await client.rpcOk('set_clipboard', { text: sample });
      const rd = await client.rpcOk('get_clipboard');
      ctx.assert.equal(rd.text, sample);
      ctx.assert.equal(rd.byteLength, wr.byteLength);
      return { metrics: { byteLength: rd.byteLength } };
    },
  },
];
