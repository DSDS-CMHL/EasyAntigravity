const test = require('node:test');
const assert = require('node:assert/strict');
const { installContextWidget } = require('../features/context-widget');
const { rendererSource, disposeSource } = require('../adapters/desktop/renderer');
const vm = require('node:vm');
const id = '11111111-1111-1111-1111-111111111111';
const nextId = '22222222-2222-2222-2222-222222222222';

function fixture() {
  class Element {
    constructor(rect = { left: 110, right: 210, top: 150, bottom: 178, width: 100, height: 28 }) {
      this.rect = rect; this.style = {}; this.dataset = {}; this.attrs = {}; this.events = {}; this.hidden = false;
      this.isConnected = true; this.scrollWidth = 90;
      this.children = [];
    }
    addEventListener(type, callback) { this.events[type] = callback; }
    removeEventListener(type) { delete this.events[type]; }
    setAttribute(key, value) { this.attrs[key] = value; if (key === 'hidden') this.hidden = true; }
    appendChild(child) { this.children.push(child); child.parentElement = this; return child; }
    set innerHTML(_) { throw new Error('TrustedHTML required'); }
    hasAttribute(key) { return key in this.attrs; }
    matches() { return this.open === true; }
    showPopover() { this.open = true; }
    hidePopover() { this.open = false; }
    closest() { return null; }
    getClientRects() { return [this.rect]; }
    getBoundingClientRect() { return this.rect; }
    contains(element) { return this.children?.includes(element) || this === element; }
    querySelectorAll() { return []; }
    remove() { this.isConnected = false; }
    focus() { this.focused = true; }
    attachShadow() {
      this.shadow = new Element();
      this.shadow.activeElement = null;
      this.shadow.getElementById = key => {
        const queue = [...this.shadow.children];
        while (queue.length) { const node = queue.pop(); if (node.attrs.id === key) return node; queue.push(...node.children); }
      };
      return this.shadow;
    }
  }
  const editor = new Element({ left: 0, right: 500, top: 50, bottom: 130, width: 500, height: 80 });
  const row = new Element({ left: 0, right: 500, top: 150, bottom: 180, width: 500, height: 30 });
  const container = new Element({ left: 0, right: 500, top: 50, bottom: 180, width: 500, height: 130 });
  const anchor = new Element({ left: 0, right: 100, top: 150, bottom: 178, width: 100, height: 28 });
  anchor.parentElement = row; row.parentElement = container;
  container.children = [editor, row]; row.children = [anchor];
  let mounted, anchors = [anchor];
  row.insertBefore = node => { mounted = node; node.isConnected = true; node.parentElement = row; };
  const doc = new Element();
  doc.documentElement = new Element(); doc.body = new Element(); doc.hidden = false;
  doc.querySelectorAll = selector => selector.includes('contenteditable') ? [editor] : anchors;
  doc.createElement = () => new Element();
  doc.createElementNS = () => new Element();
  doc.createTextNode = value => Object.assign(new Element(), { textContent: value });
  const timers = new Map(), frames = new Map(), sent = [];
  let sequence = 0;
  class Observer { observe() {} disconnect() { this.disconnected = true; } }
  const win = new Element();
  Object.assign(win, { location: { pathname: '/c/' + id }, innerWidth: 900, innerHeight: 700,
    getComputedStyle: () => ({ display: 'flex', flexDirection: 'row', position: 'relative', visibility: 'visible' }),
    MutationObserver: Observer, ResizeObserver: Observer,
    setInterval(callback) { const key = ++sequence; timers.set(key, callback); return key; },
    clearInterval(key) { timers.delete(key); }, requestAnimationFrame(callback) { const key = ++sequence; frames.set(key, callback); return key; },
    cancelAnimationFrame(key) { frames.delete(key); }
  });
  return { win, doc, timers, frames, sent, row,
    get node() { return mounted; }, get shadow() { return mounted?.shadow; },
    tick() { for (const callback of timers.values()) callback(); },
    setAnchors(value) { anchors = value; }, install(enabled = true) { installContextWidget(win, doc, enabled, event => sent.push(event)); }
  };
}

const result = (conversationId = id) => ({ conversationId, state: 'live', sampledAt: Date.now(),
  context: { usedTokens: 40000, maxTokens: 100000, usedFraction: .4, model: 'Model <not html>', endpointModel: 'gemini-3.8-flash-k' },
  speed: { tokensPerSecond: 50, ttftSeconds: .5, basis: 'response', shortSample: false, model: 'Model <not html>', endpointModel: 'gemini-3.8-flash-k' } });

test('layout work does not scale with historical buttons or run on idle ticks and closed-card scrolling', () => {
  const f = fixture();
  const query = f.doc.querySelectorAll;
  let scans = 0;
  f.doc.querySelectorAll = selector => {
    assert.notEqual(selector, 'button,input,[role="button"],[role="combobox"]', 'Never scan historical controls');
    scans++;
    return query(selector);
  };
  f.install();
  const initial = scans;
  for (let i = 0; i < 60; i++) f.tick();
  for (let i = 0; i < 60; i++) f.doc.events.scroll();
  assert.equal(scans, initial);
  assert.equal(f.frames.size, 0);
  f.win.__easyagContext.dispose();
});

test('widget has a compact context marker; speed appears only in closable details', () => {
  const f = fixture(); f.install();
  assert.equal(f.sent.length, 1);
  f.win.__easyagContext.receive(f.sent[0].requestId, result());
  const trigger = f.shadow.getElementById('trigger'), card = f.shadow.getElementById('details');
  assert.equal(f.shadow.getElementById('context-value').textContent, '40');
  assert.ok(Number(f.shadow.getElementById('context-fill').style.strokeDashoffset) > 0);
  assert.match(trigger.attrs['aria-label'], /40%/);
  assert.doesNotMatch(f.shadow.getElementById('context-value').textContent, /tok\/s|上下文/);
  assert.equal(f.shadow.getElementById('speed').textContent, '50.0 tok/s');
  assert.equal(f.shadow.getElementById('model').textContent, 'Model <not html>', 'Model names stay text, not HTML');
  assert.equal(f.shadow.getElementById('endpoint').textContent, 'gemini-3.8-flash-k');
  assert.match(trigger.title, /gemini-3.8-flash-k/);
  trigger.events.click(); assert.equal(card.hidden, false); assert.equal(card.open, true);
  f.shadow.getElementById('close').events.click(); assert.equal(card.hidden, true);
  trigger.events.click(); assert.equal(card.hidden, false, 'Can reopen after closing');
  f.doc.events.keydown({ key: 'Escape' }); assert.equal(card.hidden, true);
  trigger.events.click(); f.doc.events.pointerdown({ composedPath: () => [] }); assert.equal(card.hidden, true);
  f.win.__easyagContext.dispose();
});

test('navigation clears the prior context and ignores a late response from another conversation', () => {
  const f = fixture(); f.install();
  const old = f.sent[0];
  f.win.location.pathname = '/c/' + nextId; f.tick();
  assert.equal(f.sent.length, 2);
  f.win.__easyagContext.receive(old.requestId, result());
  assert.equal(f.shadow.getElementById('context-value').textContent, '—');
  f.win.__easyagContext.receive(f.sent[1].requestId, result(nextId));
  assert.equal(f.shadow.getElementById('context-value').textContent, '40');
  f.win.__easyagContext.dispose();
});

test('unsupported/narrow layouts stay untouched and disabling removes timers and listeners', () => {
  const f = fixture(); f.setAnchors([]); f.install();
  assert.equal(f.node, undefined); assert.equal(f.sent.length, 0);
  f.install(false); assert.equal(f.timers.size, 0); assert.equal(f.win.__easyagContext, undefined);
  const narrow = fixture(); narrow.row.rect.right = 150; narrow.row.rect.width = 150;
  narrow.install(); assert.equal(narrow.node.hidden, true); assert.equal(narrow.sent.length, 0);
  narrow.install(false); assert.equal(narrow.node.isConnected, false);
  assert.equal(narrow.timers.size, 0); assert.equal(narrow.frames.size, 0);
  assert.equal(narrow.doc.events.keydown, undefined);
});

test('reinjection disposes the previous widget and pending work rather than stacking it', () => {
  const f = fixture(); f.install(); const old = f.win.__easyagContext, oldNode = f.node;
  f.install(); assert.equal(oldNode.isConnected, false); assert.equal(f.timers.size, 1);
  old.receive('1', result()); assert.equal(f.shadow.getElementById('context-value').textContent, '—');
  f.win.__easyagContext.dispose();
});

test('serialized renderer and cleanup are valid JavaScript', () => {
  new vm.Script(rendererSource({}, { enableI18n: false, enableContextMonitor: true }, '__binding'));
  new vm.Script(disposeSource);
  assert.match(disposeSource, /__easyagContext.*dispose/);
});

test('a full context fills the circle and unknown capacity never invents a percentage', () => {
  const f = fixture(); f.install();
  const sample = result(); sample.context.usedFraction = 1.2;
  f.win.__easyagContext.receive(f.sent[0].requestId, sample);
  assert.equal(f.shadow.getElementById('context-fill').style.strokeDashoffset, '0');
  assert.equal(f.shadow.getElementById('context-value').textContent, '120');
  assert.equal(f.shadow.getElementById('trigger').dataset.tone, 'high');
  f.win.location.pathname = '/c/' + nextId; f.tick();
  const unknown = result(nextId); unknown.context.maxTokens = null; unknown.context.usedFraction = null;
  f.win.__easyagContext.receive(f.sent.at(-1).requestId, unknown);
  assert.equal(f.shadow.getElementById('context-value').textContent, '—');
  assert.equal(f.shadow.getElementById('context-fill').style.strokeDashoffset, '62.832');
  f.win.__easyagContext.dispose();
});

test('endpoint model does not leak across a model switch when new endpoint is pending', () => {
  const f = fixture(); f.install();
  f.win.__easyagContext.receive(f.sent[0].requestId, {
    conversationId: id,
    state: 'live',
    sampledAt: Date.now(),
    context: { usedTokens: 10, maxTokens: 100, usedFraction: .1, model: 'Claude Sonnet', endpointModel: null },
    speed: { tokensPerSecond: 40, ttftSeconds: .4, basis: 'response', shortSample: false, model: 'Gemini 3.8 Flash', endpointModel: 'gemini-3.8-flash-k' }
  });
  assert.equal(f.shadow.getElementById('endpoint').textContent, '—');
  f.win.__easyagContext.dispose();
});

test('transcript mode renders estimated capacity, cache details, and host source note', () => {
  const f = fixture(); f.install();
  f.win.__easyagContext.receive(f.sent[0].requestId, {
    conversationId: id,
    state: 'live',
    source: 'transcript',
    sampledAt: Date.now(),
    context: {
      usedTokens: 256000,
      maxTokens: 512000,
      maxTokensEstimated: true,
      usedFraction: 0.5,
      cacheReadTokens: 200000,
      outputTokens: 300,
      model: '',
      endpointModel: 'gemini-4-neon-xhigh'
    },
    speed: null
  });
  assert.equal(f.shadow.getElementById('context-value').textContent, '50');
  assert.equal(f.shadow.getElementById('context-value').style.fontSize, '');
  assert.match(f.shadow.getElementById('usage').textContent, /256K \/ ~512K tokens（参考） · 缓存 200K/);
  assert.equal(f.shadow.getElementById('endpoint').textContent, 'gemini-4-neon-xhigh');
  assert.equal(f.shadow.getElementById('speed').textContent, '暂不支持');
  assert.match(f.shadow.getElementById('speedNote').textContent, /本地只读对话记录/);
  assert.match(f.shadow.getElementById('updated').textContent, /transcript\.jsonl/);
  f.win.__easyagContext.dispose();
});

test('transcript mode renders compact token count when reference capacity is unknown', () => {
  const f = fixture(); f.install();
  f.win.__easyagContext.receive(f.sent[0].requestId, {
    conversationId: id,
    state: 'live',
    source: 'transcript',
    sampledAt: Date.now(),
    context: {
      usedTokens: 477123,
      maxTokens: null,
      maxTokensEstimated: false,
      usedFraction: null,
      cacheReadTokens: 400000,
      outputTokens: 350,
      model: '',
      endpointModel: 'custom-model'
    },
    speed: null
  });
  const valueNode = f.shadow.getElementById('context-value');
  assert.equal(valueNode.textContent, '477.1K');
  assert.equal(valueNode.style.fontSize, '5.5px');
  assert.equal(f.shadow.getElementById('context-fill').style.strokeDashoffset, '62.832');
  assert.match(f.shadow.getElementById('usage').textContent, /477\.1K \/ 容量未知 tokens · 缓存 400K/);
  assert.match(f.shadow.getElementById('trigger').attrs['aria-label'], /477\.1K/);
  f.win.__easyagContext.dispose();
});

test('conversation-db mode renders full context, speed, TTFT, and nowrap dt layout', () => {
  const f = fixture(); f.install();
  f.win.__easyagContext.receive(f.sent[0].requestId, {
    conversationId: id,
    state: 'live',
    source: 'conversation-db',
    sampledAt: Date.now(),
    context: {
      usedTokens: 158200,
      maxTokens: 512000,
      usedFraction: 158200 / 512000,
      model: 'Gemini 4 Neon (XHigh)',
      endpointModel: 'gemini-4-neon'
    },
    speed: {
      tokensPerSecond: 190.5,
      ttftSeconds: 38.81,
      basis: 'response',
      shortSample: false,
      model: 'Gemini 4 Neon (XHigh)',
      endpointModel: 'gemini-4-neon'
    }
  });
  assert.equal(f.shadow.getElementById('context-value').textContent, '31');
  assert.equal(f.shadow.getElementById('usage').textContent, '158.2K / 512K tokens');
  assert.equal(f.shadow.getElementById('model').textContent, 'Gemini 4 Neon (XHigh)');
  assert.equal(f.shadow.getElementById('endpoint').textContent, 'gemini-4-neon');
  assert.equal(f.shadow.getElementById('speed').textContent, '190.5 tok/s');
  assert.equal(f.shadow.getElementById('ttft').textContent, '38.81 秒');
  assert.match(f.shadow.getElementById('speedNote').textContent, /按可见输出计算/);
  assert.match(f.shadow.getElementById('updated').textContent, /本地只读对话数据库/);
  assert.match(f.shadow.children[0].children[0].textContent, /dt\{opacity:\.7;white-space:nowrap;flex:none\}/);
  f.win.__easyagContext.dispose();
});
