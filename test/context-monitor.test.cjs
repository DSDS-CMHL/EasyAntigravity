const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { ContextMonitor, summarizeMetadata, resolveEndpointModel, seconds } = require('../features/context-monitor');
const { ConversationDbContext, conversationDbPath, decodeGenMetadata } = require('../features/conversation-db-context');
const { TranscriptContext, transcriptPath, inferReferenceMaxTokens } = require('../features/transcript-context');
const { LanguageService } = require('../adapters/desktop/language-service');
const { serverFromDiscovery, parseNetstat, parsePs, parseLsof } = require('../adapters/desktop/language-service-discovery');
const { CdpHub } = require('../adapters/desktop/cdp');
const { normalizeSettings, assertLaunchSettingsMutable } = require('../core/settings');

const id = '11111111-1111-1111-1111-111111111111';
const otherId = '22222222-2222-2222-2222-222222222222';
const chat = (used = 40, max = 100, extra = {}) => ({ chatModel: { modelDisplayName: 'Example',
  usage: { messageId: 'a', outputTokens: '200', thinkingOutputTokens: '100' }, streamingDuration: '2s', timeToFirstToken: '0.5s',
  chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: used, maxContextTokens: max, tokenBreakdown: { body: 'private text' } } }, ...extra } });

test('context is the latest request estimate; zero, compaction and over-capacity are honest', () => {
  const result = summarizeMetadata([chat(90), chat(20)]);
  assert.equal(result.context.usedTokens, 20);
  assert.equal(result.context.usedFraction, .2);
  assert.equal(summarizeMetadata([chat(0)]).context.usedFraction, 0);
  assert.equal(summarizeMetadata([chat(120)]).context.usedFraction, 1.2);
  assert.equal(summarizeMetadata([chat(20, null)]).context.maxTokens, null);
  for (const invalid of [null, '', true, -1, Infinity, {}, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(summarizeMetadata([chat(invalid)]).context, null);
  }
  assert.equal(summarizeMetadata([chat(), { chatModel: {} }]).context, null, 'Never reuse previous model capacity');
  assert.doesNotMatch(JSON.stringify(result), /private text|tokenBreakdown|usage/);
});

test('latest valid speed excludes thinking and TTFT, with explicit fallback and short-sample labels', () => {
  let result = summarizeMetadata([chat()]);
  assert.equal(result.speed.tokensPerSecond, 50);
  assert.equal(result.speed.ttftSeconds, .5);
  assert.equal(result.speed.basis, 'response');
  result = summarizeMetadata([chat(40, 100, { usage: { outputTokens: '100' }, streamingDuration: '.2s' })]);
  assert.equal(result.speed, null, 'Malformed durations are not guessed');
  result = summarizeMetadata([chat(40, 100, { usage: { outputTokens: '100' }, streamingDuration: '0.2s' })]);
  assert.equal(result.speed.tokensPerSecond, 500);
  assert.equal(result.speed.basis, 'all-output');
  assert.equal(result.speed.shortSample, true);
  for (const value of [undefined, null, {}, 'wrong', -1]) assert.equal(seconds(value), null);
  assert.equal(seconds({ seconds: '2', nanos: 500000000 }), 2.5);
  const a = chat();
  assert.equal(summarizeMetadata([a, chat(40, 100, { usage: { messageId: 'b', responseOutputTokens: 80 }, streamingDuration: '4s' }), a]).speed.tokensPerSecond, 20);
});

test('discovery requires exactly one current-user backend and a PID-owned HTTP port', () => {
  const rows = [{ pid: 9, command: 'language_server.exe --standalone --csrf_token=private', ports: new Set([4001]) }];
  const log = 'listening on random port at 4001 for HTTP\nlistening on random port at 9999 for HTTP\n';
  assert.deepEqual(serverFromDiscovery(log, rows), { pid: 9, port: 4001, csrf: 'private' });
  assert.throws(() => serverFromDiscovery(log, [...rows, ...rows]), /多个/);
  assert.throws(() => serverFromDiscovery('listening on random port at 9999 for HTTP\n', rows));
  assert.deepEqual([...parseNetstat(' TCP  [::]:4001 [::]:0 LISTENING 9\n TCP 127.0.0.1:12 0.0.0.0:0 ESTABLISHED 8').get(9)], [4001]);
  assert.equal(parsePs('9 100 /bin/language_server --standalone\n10 200 /bin/language_server --standalone', 100).length, 1);
  assert.deepEqual([...parseLsof('p9\nn[::1]:4001\n').get(9)], [4001]);
});

test('read-only RPC uses loopback credentials in headers and bounds allowed methods', async t => {
  const calls = [];
  const server = http.createServer((request, response) => {
    calls.push({ url: request.url, token: request.headers['x-codeium-csrf-token'] });
    response.end(JSON.stringify({ userStatus: { email: 'account@example.test' } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = new LanguageService({ profile: 'unused', processes: async () => [], readLog: async () => '' });
  client.server = { pid: 9, port: server.address().port, csrf: 'private' }; client.discoveredAt = Date.now();
  assert.equal((await client.call('GetUserStatus')).userStatus.email, 'account@example.test');
  assert.equal(calls[0].token, 'private');
  assert.match(calls[0].url, /LanguageServerService\/GetUserStatus$/);
  await assert.rejects(client.call('SetUserStatus'), /不支持/);
  client.reset(); assert.equal(client.server, null);
});

test('metadata pagination is complete, bounded and conversation-specific; no steps are returned', async () => {
  const client = new LanguageService();
  const calls = [];
  const all = [chat(), chat(20)];
  client.call = async (method, body) => {
    calls.push([method, body]);
    assert.equal(method, 'GetCascadeTrajectoryGeneratorMetadata', 'Must not request full trajectory steps');
    if (body.cascadeId !== id) throw new Error('对话统计不匹配');
    return body.generatorMetadataOffset < all.length
      ? { generatorMetadata: [all[body.generatorMetadataOffset]], numTotalGeneratorMetadata: all.length }
      : { generatorMetadata: [], numTotalGeneratorMetadata: all.length };
  };
  assert.equal((await client.metadata(id)).length, 2);
  assert.deepEqual(calls[0][1], { cascadeId: id, generatorMetadataOffset: 0 });
  assert.deepEqual(calls[1][1], { cascadeId: id, generatorMetadataOffset: 1 });
  const delta = await client.metadata(id, undefined, { offset: 2 });
  assert.deepEqual(delta, { items: [], truncated: false, total: 2 });
  const truncated = await client.metadata(id, undefined, { offset: 5 });
  assert.deepEqual(truncated, { items: [], truncated: true, total: 2 });
  await assert.rejects(client.metadata(otherId), /不匹配/);
  client.call = async () => ({ generatorMetadata: [], numTotalGeneratorMetadata: 2 });
  await assert.rejects(client.metadata(id), /分页/);
});

test('incremental context monitor fetches only new offsets and strips private fields from cache', async () => {
  const server = { pid: 9, port: 4001, csrf: 'secret' };
  const all = [chat(30, 100), chat(45, 100)];
  const offsets = [];
  const client = new LanguageService({ profile: 'unused', processes: async () => [], readLog: async () => '' });
  client.discover = async () => server;
  client.call = async (method, body) => {
    if (method === 'GetUserStatus') return { userStatus: { email: 'account@example.test' } };
    offsets.push(body.generatorMetadataOffset);
    return { generatorMetadata: all.slice(body.generatorMetadataOffset), numTotalGeneratorMetadata: all.length };
  };
  const monitor = new ContextMonitor(client);
  const first = await monitor.sample(id);
  assert.equal(first.context.usedTokens, 45);
  assert.deepEqual(offsets, [0]);
  const second = await monitor.sample(id);
  assert.equal(second.context.usedTokens, 45);
  assert.deepEqual(offsets, [0, 1], 'Refresh the last generator without fetching history');
  all[1] = chat(55, 100);
  assert.equal((await monitor.sample(id)).context.usedTokens, 55, 'Streaming tail updates are observed');
  all.push(chat(70, 100));
  const third = await monitor.sample(id);
  assert.equal(third.context.usedTokens, 70);
  assert.deepEqual(offsets, [0, 1, 1, 1]);
  all.splice(1);
  assert.equal((await monitor.sample(id)).context.usedTokens, 30, 'Truncation clears stale history');
  all[0] = chat(15, 100);
  monitor.cache.get(id).syncedAt = 0;
  assert.equal((await monitor.sample(id)).context.usedTokens, 15, 'Periodic resync replaces same-sized history');
  assert.doesNotMatch(JSON.stringify([...monitor.cache.values()]), /private text|tokenBreakdown/);
});

test('lightweight metadata falls back only for unsupported endpoints', async () => {
  const client = new LanguageService();
  let legacy = 0;
  client.legacyMetadata = async () => { legacy++; return []; };
  client.call = async () => { throw Object.assign(new Error('unavailable'), { statusCode: 404 }); };
  assert.deepEqual(await client.metadata(id), []);
  assert.equal(legacy, 1);
  client.call = async () => { throw Object.assign(new Error('unavailable'), { statusCode: 500 }); };
  await assert.rejects(client.metadata(id));
  assert.equal(legacy, 1, 'Server failures must not trigger an expensive fallback');
});

function mockClient() {
  const server = { pid: 9, port: 4001, csrf: 'secret' };
  return { discover: async () => server, call: async () => ({ userStatus: { email: 'account@example.test' } }),
    metadata: async () => [chat()], reset() {} };
}

test('monitor merges concurrent requests and sends only statistics, never identity or credentials', async () => {
  const client = mockClient(), monitor = new ContextMonitor(client);
  let count = 0;
  client.metadata = async () => { count++; return [chat()]; };
  const a = monitor.sample(id), b = monitor.sample(id);
  assert.equal(a, b);
  const result = await a;
  assert.equal(count, 1); assert.equal(result.state, 'live');
  assert.doesNotMatch(JSON.stringify(result), /account@|secret|private text|tokenBreakdown/);
});

test('account switches, backend restarts, missing identity and reset reject old statistics', async () => {
  for (const change of ['account', 'backend', 'missing', 'reset']) {
    const client = mockClient(), monitor = new ContextMonitor(client);
    let calls = 0;
    client.call = async () => ({ userStatus: { email: change === 'missing' ? null : ++calls > 1 && change === 'account' ? 'new@example.test' : 'old@example.test' } });
    if (change === 'backend') { let discovers = 0; client.discover = async () => ({ pid: ++discovers, port: 4001, csrf: 'secret' }); }
    if (change === 'reset') client.metadata = async () => { monitor.reset(); return [chat()]; };
    const result = await monitor.sample(id);
    assert.equal(result.state, 'unavailable', change);
    assert.equal(result.context, null);
  }
});

test('context monitoring remains optional and can be toggled while running', () => {
  assert.equal(normalizeSettings({}).enableContextMonitor, true);
  assert.equal(normalizeSettings({ enableContextMonitor: false }).enableContextMonitor, false);
  assert.throws(() => normalizeSettings({ enableContextMonitor: 'false' }));
  assert.doesNotThrow(() => assertLaunchSettingsMutable({ enableContextMonitor: false }, normalizeSettings(), 'running'));
});

test('CDP statistics reject remote origins, wrong conversations, iframe contexts and stale reinjections', async () => {
  const outputs = [];
  let href = `http://127.0.0.1:4000/c/${id}`, reads = 0, resolve;
  const hub = new CdpHub({ source: () => '', onMetrics: async () => { reads++; return { conversationId: id, state: 'live' }; } });
  hub.running = true;
  const connection = { url: 'ws://127.0.0.1:9333/page', pageUrl: href, contexts: new Set([7]), injectGeneration: 1,
    command: async (_, params) => params.expression.startsWith('({ href:') ? { result: { value: { href, conversationId: new URL(href).pathname.match(/\/c\/([^/]+)/)?.[1] } } } : outputs.push(params) };
  const event = { conversationId: id, requestId: '1' };
  await hub.metrics(connection, 7, event); assert.equal(reads, 1); assert.equal(outputs.length, 1);
  for (const location of ['https://external.example/c/' + id, 'http://127.0.0.1:4001/c/' + id, 'http://127.0.0.1:4000/c/' + otherId]) {
    href = location; connection.metricsAt = 0; await hub.metrics(connection, 7, event);
  }
  href = connection.pageUrl; connection.metricsAt = 0; await hub.metrics(connection, 8, event);
  assert.equal(reads, 1);
  hub.onMetrics = () => new Promise(done => { resolve = done; });
  connection.metricsAt = 0;
  const pending = hub.metrics(connection, 7, event);
  await new Promise(done => setImmediate(done));
  connection.injectGeneration++; resolve({ conversationId: id }); await pending;
  assert.equal(outputs.length, 1);
});

test('endpoint model extracts Protobuf 1.19 responseModel separately from UI display label and rejects unsafe values', () => {
  const modelMap = new Map([['MODEL_PLACEHOLDER_M26', 'Gemini 3.8 Flash (UI)']]);
  const sample = {
    chatModel: {
      model: 'MODEL_PLACEHOLDER_M26',
      responseModel: 'gemini-3.8-flash-k',
      usage: { messageId: 'm1', responseOutputTokens: '60' },
      streamingDuration: '1.5s',
      chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 50, maxContextTokens: 200 } }
    }
  };
  const summary = summarizeMetadata([sample], modelMap);
  assert.equal(summary.context.model, 'Gemini 3.8 Flash (UI)');
  assert.equal(summary.context.endpointModel, 'gemini-3.8-flash-k');
  assert.equal(summary.speed.endpointModel, 'gemini-3.8-flash-k');
  assert.equal(resolveEndpointModel({ chatModel: { model: 'MODEL_PLACEHOLDER_M26' } }), null);
  assert.equal(resolveEndpointModel({ chatModel: { model: 'gemini-3.8-flash-k' } }), 'gemini-3.8-flash-k');
  assert.equal(resolveEndpointModel({ chatModel: { responseModel: 'bad\nvalue' } }), null);
  assert.equal(resolveEndpointModel({ chatModel: { responseModel: '<script>' } }), null);
});

test('AG 2.34+ redacted --csrf_token throws CSRF_TOKEN_REDACTED and enters 60s discovery backoff', async () => {
  const redactedRows = [{ pid: 12, command: '/app/language_server_macos_arm --read_host_bridge_token_from_stdin', ports: new Set([4001]) }];
  assert.throws(
    () => serverFromDiscovery('listening on random port at 4001 for HTTP\n', redactedRows),
    err => err?.code === 'CSRF_TOKEN_REDACTED'
  );

  let processCalls = 0;
  const hubClient = new LanguageService({
    profile: 'unused',
    processes: async () => { processCalls++; return redactedRows; },
    readLog: async () => 'listening on random port at 4001 for HTTP\n'
  });
  await assert.rejects(hubClient.discover(), err => err?.code === 'CSRF_TOKEN_REDACTED');
  await assert.rejects(hubClient.discover(), err => err?.code === 'CSRF_TOKEN_REDACTED');
  assert.equal(processCalls, 1, 'Redacted token discovery must cool down for 60s instead of polling ps/PowerShell');
  hubClient.reset();
  await assert.rejects(hubClient.discover(), err => err?.code === 'CSRF_TOKEN_REDACTED');
  assert.equal(processCalls, 2);

  const ideClient = new LanguageService({ target: 'ide', processes: async () => redactedRows });
  await assert.rejects(ideClient.discover(), err => err?.code === 'CSRF_TOKEN_REDACTED');
});

test('TranscriptContext reads tail usage safely, infers reference capacity, caches stat, and strips content', async t => {
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-transcript-'));
  t.after(() => fs.rmSync(brainDir, { recursive: true, force: true }));
  assert.equal(transcriptPath('../escape', brainDir), null);
  const file = transcriptPath(id, brainDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });

  const filler = JSON.stringify({ type: 'USER_INPUT', content: 'x'.repeat(2000) }) + '\n';
  const targetLine = JSON.stringify({
    type: 'PLANNER_RESPONSE',
    model: 'gemini-4-neon-xhigh',
    input_tokens: 77000,
    cache_read_tokens: 400000,
    output_tokens: 350,
    content: 'secret response text',
    thinking: 'secret internal reasoning',
    tool_calls: [{ name: 'secret_tool' }],
    error: 'secret error'
  }) + '\n';
  fs.writeFileSync(file, filler.repeat(160) + targetLine, 'utf8');

  let tailReads = 0;
  const { readFileTail } = require('../features/transcript-context');
  const tc = new TranscriptContext({
    brainDir,
    readTail: async (p, bytes) => { tailReads++; return readFileTail(p, bytes); }
  });
  const first = await tc.sample(id);
  assert.equal(first.state, 'live');
  assert.equal(first.source, 'transcript');
  assert.equal(first.speed, null);
  assert.equal(first.context.usedTokens, 477000);
  assert.equal(first.context.cacheReadTokens, 400000);
  assert.equal(first.context.outputTokens, 350);
  assert.equal(first.context.maxTokens, 512000);
  assert.equal(first.context.maxTokensEstimated, true);
  assert.ok(Math.abs(first.context.usedFraction - 477000 / 512000) < 1e-9);
  assert.equal(first.context.endpointModel, 'gemini-4-neon-xhigh');
  assert.doesNotMatch(JSON.stringify(first), /secret response|secret internal|secret_tool|secret error/);

  const second = await tc.sample(id);
  assert.equal(second.context.usedTokens, 477000);
  assert.equal(tailReads, 1, 'Unchanged stat should hit LRU cache without re-reading');

  // Verify 1MB retry when >262KB of non-planner records follow the last PLANNER_RESPONSE
  const hugeId = otherId;
  const hugeFile = transcriptPath(hugeId, brainDir);
  fs.mkdirSync(path.dirname(hugeFile), { recursive: true });
  fs.writeFileSync(hugeFile, targetLine + filler.repeat(160), 'utf8');
  const retried = await tc.sample(hugeId);
  assert.equal(retried.context.usedTokens, 477000);

  assert.equal(inferReferenceMaxTokens('gemini-4-neon-xhigh', 600000), 1000000);
  assert.equal(inferReferenceMaxTokens('gemini-2.5-pro', 10000), 1000000);
  assert.equal(inferReferenceMaxTokens('claude-sonnet-4', 10000), 200000);
  assert.equal(inferReferenceMaxTokens('claude-opus-4-6-1m', 10000), 1000000);
  assert.equal(inferReferenceMaxTokens('unknown-model', 10000), null);
});

test('ContextMonitor uses transcriptFallback only on CSRF_TOKEN_REDACTED and respects reset()', async () => {
  let fallbackCalls = 0;
  const fallbackSample = {
    conversationId: id,
    state: 'live',
    source: 'transcript',
    sampledAt: Date.now(),
    context: { usedTokens: 12000, maxTokens: 512000, maxTokensEstimated: true, usedFraction: 12000 / 512000, cacheReadTokens: 8000, outputTokens: 100, model: '', endpointModel: 'gemini-4-neon-xhigh' },
    speed: null
  };
  let mode = 'generic';
  const client = {
    discover: async () => {
      if (mode === 'redacted') throw Object.assign(new Error('redacted'), { code: 'CSRF_TOKEN_REDACTED' });
      throw new Error('generic failure');
    },
    call: async () => ({}),
    metadata: async () => [],
    reset() {}
  };
  const monitor = new ContextMonitor(client, {
    transcriptFallback: {
      sample: async () => { fallbackCalls++; return fallbackSample; },
      reset() {}
    }
  });
  assert.equal((await monitor.sample(id)).state, 'unavailable');
  assert.equal(fallbackCalls, 0);

  mode = 'redacted';
  const live = await monitor.sample(id);
  assert.equal(live.state, 'live');
  assert.equal(live.source, 'transcript');
  assert.equal(fallbackCalls, 1);

  monitor.transcriptFallback = {
    sample: async () => { monitor.reset(); return fallbackSample; },
    reset() {}
  };
  assert.equal((await monitor.sample(id)).state, 'unavailable');
});

test('ConversationDbContext restores exact context, speed, TTFT, and model metadata without reading prompt text', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-convdb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(conversationDbPath('../escape', dir), null);

  const encodeVarint = n => {
    const out = [];
    let v = BigInt(n);
    while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
    out.push(Number(v));
    return Buffer.from(out);
  };
  const pbVarint = (field, val) => Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(val)]);
  const pbBytes = (field, data) => {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(buf.length), buf]);
  };
  const makeGenRow = ({ execId, msgId, used, max, out, think, respOut, durSec, durNs, ttftSec, ttftNs, respModel, display }) => {
    const usage = Buffer.concat([pbVarint(3, out), pbBytes(7, msgId), pbVarint(9, think), pbVarint(10, respOut)]);
    const cwm = Buffer.concat([pbVarint(1, used), pbVarint(4, max)]);
    const chat = Buffer.concat([
      pbBytes(1, 'secret prompt text'),
      pbBytes(2, 'secret conversation chunk'),
      pbBytes(4, usage),
      pbBytes(9, pbBytes(10, cwm)),
      pbBytes(11, Buffer.concat([pbVarint(1, durSec), pbVarint(2, durNs)])),
      pbBytes(12, Buffer.concat([pbVarint(1, ttftSec), pbVarint(2, ttftNs)])),
      pbBytes(19, respModel),
      pbBytes(21, display)
    ]);
    return Buffer.concat([pbBytes(4, execId), pbBytes(1, chat)]);
  };

  assert.deepEqual(decodeGenMetadata(Buffer.from([0x0b, 0xff])), {});

  const dbFile = conversationDbPath(id, dir);
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0)');
  const row1 = makeGenRow({
    execId: 'exec-1', msgId: 'bot-1', used: 158200, max: 512000,
    out: 2257, think: 967, respOut: 1290, durSec: 5, durNs: 960000000, ttftSec: 15, ttftNs: 380000000,
    respModel: 'gemini-4-neon', display: 'Gemini 4 Neon (XHigh)'
  });
  db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, row1, row1.length);
  db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(2, Buffer.from([0x0b, 0x0c]), 2);
  db.close();

  let opened = 0;
  class SpyDatabase extends DatabaseSync {
    constructor(...args) { opened++; super(...args); }
  }
  let fallbackCalls = 0;
  const ctx = new ConversationDbContext({
    conversationsDir: dir,
    database: SpyDatabase,
    fallback: { sample: async () => { fallbackCalls++; return { state: 'live', source: 'transcript' }; }, reset() {} }
  });

  const first = await ctx.sample(id);
  assert.equal(opened, 1);
  assert.equal(fallbackCalls, 0);
  assert.equal(first.state, 'live');
  assert.equal(first.source, 'conversation-db');
  assert.equal(first.context.usedTokens, 158200);
  assert.equal(first.context.maxTokens, 512000);
  assert.equal(first.context.usedFraction, 158200 / 512000);
  assert.equal(first.context.model, 'Gemini 4 Neon (XHigh)');
  assert.equal(first.context.endpointModel, 'gemini-4-neon');
  assert.ok(Math.abs(first.speed.tokensPerSecond - (1290 / 5.96)) < 1e-6);
  assert.ok(Math.abs(first.speed.ttftSeconds - 15.38) < 1e-6);
  assert.equal(first.speed.basis, 'response');
  assert.doesNotMatch(JSON.stringify(first), /secret prompt text|secret conversation chunk|exec-1|bot-1/);

  const second = await ctx.sample(id);
  assert.equal(opened, 1, 'Unchanged .db/.db-wal should serve from LRU cache without reopening SQLite');
  assert.equal(second.context.usedTokens, 158200);

  // Appending a new gen_metadata row must invalidate stat cache
  const db2 = new DatabaseSync(dbFile);
  const row3 = makeGenRow({
    execId: 'exec-2', msgId: 'bot-2', used: 200000, max: 512000,
    out: 500, think: 100, respOut: 400, durSec: 2, durNs: 0, ttftSec: 1, ttftNs: 250000000,
    respModel: 'gemini-4-neon', display: 'Gemini 4 Neon (XHigh)'
  });
  db2.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(3, row3, row3.length);
  db2.close();
  const third = await ctx.sample(id);
  assert.equal(opened, 2);
  assert.equal(third.context.usedTokens, 200000);
  assert.equal(third.speed.tokensPerSecond, 200);
  assert.equal(third.speed.ttftSeconds, 1.25);

  // Missing .db falls back gracefully to TranscriptContext fallback
  const missed = await ctx.sample(otherId);
  assert.equal(fallbackCalls, 1);
  assert.equal(missed.source, 'transcript');
});
