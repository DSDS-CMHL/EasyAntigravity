const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const WebSocket = require('ws');
const { CdpHub, validTarget, findAvailableCdpPort } = require('../adapters/desktop/cdp');

test('Target discovery accepts local pages only and checks the debugger endpoint', () => {
  const local = { type: 'page', url: 'http://localhost:4000/chat', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/1' };
  assert.equal(validTarget(local, 9333), true);
  assert.equal(validTarget({ ...local, url: 'https://external.example' }, 9333), false);
  assert.equal(validTarget({ ...local, type: 'iframe' }, 9333), false);
  assert.equal(validTarget({ ...local, webSocketDebuggerUrl: 'ws://external.example:9333/page' }, 9333), false);
  assert.equal(validTarget(local, 4000), false);
});

test('CDP attaches, serves context-metrics in main-frame, reconnects and removes owned scripts', async t => {
  const server = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const calls = [];
  const sampled = [];
  let current;
  let connections = 0;
  const conversationId = '11111111-1111-1111-1111-111111111111';
  const pageUrl = `http://127.0.0.1:${server.address().port}/c/${conversationId}`;
  server.on('connection', socket => {
    current = socket;
    connections++;
    socket.on('message', raw => {
      const request = JSON.parse(raw);
      calls.push(request);
      let result = {};
      if (request.method === 'Page.getFrameTree') result = { frameTree: { frame: { id: 'main' } } };
      if (request.method === 'Runtime.enable') socket.send(JSON.stringify({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, auxData: { isDefault: true, frameId: 'main' } } } }));
      if (request.method === 'Page.addScriptToEvaluateOnNewDocument') result = { identifier: 'owned-' + connections };
      if (request.method === 'Runtime.evaluate' && request.params.expression.startsWith('({ href:')) result = { result: { value: { href: pageUrl, conversationId } } };
      socket.send(JSON.stringify({ id: request.id, result }));
    });
  });
  const target = { type: 'page', url: pageUrl, webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/page` };
  let discoveryError = false;
  const hub = new CdpHub({
    source: () => 'void 0',
    onMetrics: async id => { sampled.push(id); return { conversationId: id, state: 'live' }; },
    discover: async () => { if (discoveryError) throw new Error('temporary outage'); return [target]; }
  });
  t.after(async () => {
    await hub.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  hub.running = true;
  await hub.tick();
  assert.equal(hub.status.cdpSockets, 1);
  const send = (context, payload) => current.send(JSON.stringify({ method: 'Runtime.bindingCalled', params: { name: hub.binding, executionContextId: context, payload: JSON.stringify(payload) } }));
  send(8, { type: 'context-metrics', requestId: '1', conversationId });
  send(7, { type: 'unknown', requestId: '2', conversationId });
  send(7, { type: 'context-metrics', requestId: '3', conversationId });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(sampled, [conversationId], 'Only valid main-frame context-metrics requests are processed');
  discoveryError = true;
  await hub.tick();
  assert.equal(hub.running, true, 'Temporary discovery failure must not end the session');
  discoveryError = false;
  const closed = once(current, 'close');
  current.terminate();
  await closed;
  await new Promise(resolve => setTimeout(resolve, 20));
  await hub.tick();
  assert.equal(connections, 2);
  assert.ok(calls.some(call => call.method === 'Page.removeScriptToEvaluateOnNewDocument' && call.params.identifier === 'owned-1'), 'Reconnect must remove the preload left by a disconnected socket');
  assert.equal(hub.status.cdpSockets, 1);
  await hub.stop();
  assert.equal(hub.status.cdpSockets, 0);
  assert.ok(calls.some(call => call.method === 'Page.removeScriptToEvaluateOnNewDocument' && call.params.identifier === 'owned-2'));
  assert.ok(calls.some(call => call.method === 'Runtime.removeBinding' && call.params.name === hub.binding));
});

test('findAvailableCdpPort skips occupied Chromium port and reports occupier browser', async t => {
  const occupier = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/json/version') {
      res.end(JSON.stringify({ Browser: 'Edg/158.0.4370.33', 'User-Agent': 'Mozilla/5.0 Edg/158.0.4370.33' }));
      return;
    }
    res.end('[]');
  });
  occupier.listen(0, '127.0.0.1');
  await once(occupier, 'listening');
  t.after(() => { occupier.closeAllConnections(); return new Promise(resolve => occupier.close(resolve)); });

  const basePort = occupier.address().port;
  const chosen = await findAvailableCdpPort(basePort, 4);
  assert.equal(chosen.exhausted, false);
  assert.equal(chosen.fallbackFrom, basePort);
  assert.equal(chosen.occupier, 'Edg/158.0.4370.33');
  assert.ok(chosen.port > basePort && chosen.port <= basePort + 3);
});

test('findTargets flags foreign Chromium CDP port instead of hanging on等待 AG 页面, while allowing AG splash screen', async t => {
  let mode = 'edge';
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/json/version') {
      res.end(JSON.stringify(mode === 'edge'
        ? { Browser: 'Edg/158.0.4370.33', 'User-Agent': 'Mozilla/5.0 Chrome/158.0.0.0 Safari/537.36 Edg/158.0.4370.33' }
        : { Browser: 'Chrome/152.0.7977.167', 'User-Agent': 'Mozilla/5.0 Antigravity/2.36.0 Chrome/152.0.7977.167 Electron/44.9.1 Safari/537.36' }));
      return;
    }
    if (req.url === '/json/list') {
      res.end(JSON.stringify(mode === 'edge'
        ? [{ type: 'page', url: 'https://external.example/checkin', webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/page/1` }]
        : [{ type: 'page', url: 'data:text/html,loading', webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/page/2` }]));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });

  const port = server.address().port;
  const hub = new CdpHub({ port, source: () => 'void 0' });
  await assert.rejects(() => hub.findTargets(), /已被其他程序占用.*Edg\/158\.0\.4370\.33/);

  mode = 'ag-splash';
  const splashTargets = await hub.findTargets();
  assert.deepEqual(splashTargets, []);
});

test('pinnedPort ignores stale DevToolsActivePort pointing to occupied port', async t => {
  const edge = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/json/version') res.end(JSON.stringify({ Browser: 'Edg/158.0.4370.33' }));
    else res.end(JSON.stringify([{ type: 'page', url: 'https://external.example', webSocketDebuggerUrl: `ws://127.0.0.1:${edge.address().port}/p` }]));
  });
  const ag = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify([{ type: 'page', url: `http://127.0.0.1:${ag.address().port}/c/1`, webSocketDebuggerUrl: `ws://127.0.0.1:${ag.address().port}/page/ag` }]));
  });
  edge.listen(0, '127.0.0.1');
  ag.listen(0, '127.0.0.1');
  await Promise.all([once(edge, 'listening'), once(ag, 'listening')]);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'easyag-cdp-profile-'));
  t.after(() => {
    edge.closeAllConnections(); ag.closeAllConnections();
    fs.rmSync(profile, { recursive: true, force: true });
    return Promise.all([new Promise(r => edge.close(r)), new Promise(r => ag.close(r))]);
  });

  fs.writeFileSync(path.join(profile, 'DevToolsActivePort'), `${edge.address().port}\n/devtools/browser/old`);
  const hub = new CdpHub({ port: ag.address().port, profile, source: () => 'void 0' });
  hub.pinnedPort = true;
  const targets = await hub.findTargets();
  assert.equal(targets.length, 1);
  assert.ok(targets[0].webSocketDebuggerUrl.includes(`:${ag.address().port}/`));
});
