// Local composer geometry checks adapted from Antigrative Dashboard (MIT).
// Copyright (c) 2026 AG Pulse contributors. See THIRD-PARTY-NOTICES.md.
function installContextWidget(win, doc, enabled, report, readConversationId) {
  win.__easyagContext?.dispose();
  if (!enabled) return;
  const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let node, shadow, button, card, composer, data, route = '', pending, lastFetch = 0, lastActivity = Date.now(), sequence = 0, disposed = false;
  let observer, resizeObserver, frame;
  const conversationId = () => {
    if (readConversationId) return readConversationId(win, doc);
    const id = win.location.pathname.match(/\/c\/([^/]+)/)?.[1];
    return id && GUID.test(id) ? id.toLowerCase() : null;
  };
  const visible = element => element?.isConnected && !element.closest('[hidden],[inert]')
    && element.getClientRects().length && win.getComputedStyle(element).visibility !== 'hidden';
  function safeLayout(pair) {
    const style = win.getComputedStyle(pair.row), branchStyle = win.getComputedStyle(pair.branch);
    if (!['flex', 'inline-flex'].includes(style.display) || style.flexDirection !== 'row'
      || ['absolute', 'fixed'].includes(style.position) || ['absolute', 'fixed'].includes(branchStyle.position)
      || pair.row.closest('header,[role="banner"]')) return false;
    const r = pair.row.getBoundingClientRect(), e = pair.editor.getBoundingClientRect(), p = pair.row.parentElement.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && e.width > 0 && e.height > 0
      && Math.max(0, r.top - e.bottom, e.top - r.bottom) <= 48
      && Math.min(r.bottom, e.bottom) - Math.max(r.top, e.top) <= 2
      && Math.min(r.right, e.right) > Math.max(r.left, e.left) && p.height <= e.height + r.height + 96;
  }
  function findComposer() {
    const editors = [...doc.querySelectorAll('[contenteditable="true"][role="textbox"],[contenteditable="true"][role="combobox"]')].filter(visible);
    const pairs = [];
    for (const anchor of doc.querySelectorAll('[data-testid="model-selector-trigger"]')) {
      if (!visible(anchor)) continue;
      for (const editor of editors) {
        let row = anchor.parentElement, distance = 0;
        while (row?.parentElement && !row.parentElement.contains(editor) && row.parentElement !== doc.body) { row = row.parentElement; distance++; }
        if (!row || row.contains(editor) || !row.parentElement?.contains(editor) || [doc.body, doc.documentElement].includes(row.parentElement)) continue;
        let branch = anchor;
        while (branch.parentElement !== row) branch = branch.parentElement;
        const pair = { row, branch, editor, anchor, distance };
        if (safeLayout(pair)) pairs.push(pair);
      }
    }
    // Deliberately no generic combobox or title-label fallback: ambiguous layouts stay untouched.
    pairs.sort((a, b) => a.distance - b.distance);
    return pairs.length && (pairs.length === 1 || pairs[0].distance < pairs[1].distance) ? pairs[0] : null;
  }
  function hideCard() {
    if (!card) return;
    if (card.hasAttribute('popover') && card.matches(':popover-open')) card.hidePopover();
    card.hidden = true;
    button?.setAttribute('aria-expanded', 'false');
  }
  function positionCard() {
    if (!card || card.hidden || !node?.isConnected) return;
    const r = button.getBoundingClientRect(), width = Math.min(304, win.innerWidth - 16);
    card.style.width = Math.max(0, width) + 'px';
    card.style.left = Math.max(8, Math.min(r.left, win.innerWidth - width - 8)) + 'px';
    const height = card.getBoundingClientRect().height;
    card.style.top = Math.max(8, Math.min(r.top - height - 8, win.innerHeight - height - 8)) + 'px';
  }
  function showCard() {
    if (!node?.isConnected || node.hidden) return;
    hideCard();
    card.hidden = false;
    if (card.hasAttribute('popover') && !card.matches(':popover-open')) card.showPopover();
    button.setAttribute('aria-expanded', 'true');
    positionCard();
  }
  const compact = value => value >= 1000 ? (value / 1000).toFixed(1).replace(/\.0$/, '') + 'K' : String(value);
  function render() {
    if (!shadow) return;
    const context = data?.context, speed = data?.speed;
    const fromTranscript = data?.source === 'transcript';
    const fromConversationDb = data?.source === 'conversation-db';
    const percentage = typeof context?.usedFraction === 'number' ? Math.round(context.usedFraction * 100) : null;
    const valueNode = shadow.getElementById('context-value');
    const hasTranscriptTokens = percentage === null && fromTranscript && typeof context?.usedTokens === 'number';
    if (percentage !== null) {
      valueNode.textContent = String(Math.min(999, percentage)) + (percentage > 999 ? '+' : '');
      valueNode.style.fontSize = '';
    } else if (hasTranscriptTokens) {
      const text = compact(context.usedTokens);
      valueNode.textContent = text;
      valueNode.style.fontSize = text.length >= 4 ? '5.5px' : '';
    } else {
      valueNode.textContent = '—';
      valueNode.style.fontSize = '';
    }
    shadow.getElementById('context-fill').style.strokeDashoffset = percentage !== null
      ? String(62.832 * (1 - Math.max(0, Math.min(1, context.usedFraction)))) : '62.832';
    const resolvedEndpoint = context?.endpointModel
      || ((!context?.model || !speed?.model || context.model === speed.model) ? speed?.endpointModel : '')
      || '';
    const cacheSuffix = fromTranscript && typeof context?.cacheReadTokens === 'number' && context.cacheReadTokens > 0
      ? ` · 缓存 ${compact(context.cacheReadTokens)}` : '';
    button.setAttribute('aria-label', percentage !== null
      ? `上下文${context?.maxTokensEstimated ? '参考' : '估算'} ${percentage}%${resolvedEndpoint ? '，底层模型 ' + resolvedEndpoint : ''}，点击查看详情`
      : hasTranscriptTokens
        ? `上下文已用 ${compact(context.usedTokens)} tokens${resolvedEndpoint ? '，底层模型 ' + resolvedEndpoint : ''}，点击查看详情`
        : '上下文估算暂不可用，点击查看详情');
    button.dataset.tone = percentage >= 90 ? 'high' : percentage >= 75 ? 'medium' : 'normal';
    button.title = percentage !== null
      ? `EasyAG 上下文${context?.maxTokensEstimated ? '参考' : '估算'} ${percentage}%${resolvedEndpoint ? ' · ' + resolvedEndpoint : ''} · 点击查看详情`
      : hasTranscriptTokens
        ? `EasyAG 上下文已用 ${compact(context.usedTokens)} tokens${resolvedEndpoint ? ' · ' + resolvedEndpoint : ''} · 点击查看详情`
        : 'EasyAG 上下文估算暂不可用 · 点击查看详情';
    shadow.getElementById('usage').textContent = context
      ? context.maxTokens === null
        ? `${compact(context.usedTokens)} / 容量未知 tokens${cacheSuffix}`
        : `${compact(context.usedTokens)} / ${context.maxTokensEstimated ? '~' : ''}${compact(context.maxTokens)} tokens${context.maxTokensEstimated ? '（参考）' : ''}${cacheSuffix}`
      : '暂不可用';
    const domModel = typeof composer?.anchor?.textContent === 'string' ? composer.anchor.textContent.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    const resolvedModel = context?.model || speed?.model || domModel || resolvedEndpoint || '—';
    shadow.getElementById('model').textContent = resolvedModel;
    const endpointNode = shadow.getElementById('endpoint');
    if (endpointNode) endpointNode.textContent = resolvedEndpoint || '—';
    shadow.getElementById('speed').textContent = speed ? `${speed.tokensPerSecond.toFixed(1)} tok/s`
      : fromTranscript ? '暂不支持' : '等待有效请求';
    shadow.getElementById('ttft').textContent = speed?.ttftSeconds !== null && speed?.ttftSeconds !== undefined ? `${speed.ttftSeconds.toFixed(2)} 秒` : '—';
    const noteModel = speed?.model || context?.model || domModel || resolvedEndpoint;
    shadow.getElementById('speedNote').textContent = !speed
      ? (fromTranscript
        ? `已从本地只读对话记录恢复 token 统计${context?.maxTokensEstimated ? '；容量为参考上限估算' : '；当前模型容量未知'}。`
        : '速度来自请求完成后的元数据，不是瞬时速度。')
      : `${speed.basis === 'response' ? '按可见输出计算' : '输出字段不全，按总输出计算'}${speed.shortSample ? '；短样本波动较大' : ''}。${noteModel ? '采样模型：' + noteModel : ''}`;
    const liveNote = fromConversationDb
      ? '数据来自本地只读对话数据库。'
      : fromTranscript
        ? '数据来自本地只读 transcript.jsonl（最近已生成步骤）。'
        : '上下文为最近请求开始时的宿主估算。';
    shadow.getElementById('updated').textContent = data?.state === 'live'
      ? `采集于 ${new Date(data.sampledAt).toLocaleTimeString()}；${liveNote}`
      : pending ? '正在读取本地统计…' : '当前统计不可用，将自动重试；不影响其他增强功能。';
    positionCard();
  }
  function createNode() {
    node = doc.createElement('span');
    node.id = 'easyag-context-monitor';
    node.style.cssText = 'display:flex;flex:0 1 auto;min-width:0;max-width:130px;margin:0 4px;position:relative;overflow:visible;';
    shadow = node.attachShadow({ mode: 'open' });
    // Build static nodes without HTML sinks; IDE enforces Trusted Types.
    function make(tag, attrs, ...children) {
      const element = ['svg', 'circle', 'text'].includes(tag)
        ? doc.createElementNS('http://www.w3.org/2000/svg', tag) : doc.createElement(tag);
      for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
      for (const child of children) element.appendChild(typeof child === 'string' ? doc.createTextNode(child) : child);
      return element;
    }
    shadow.appendChild(make("style", {}, `
      :host{font:11px system-ui,sans-serif;color:inherit}.strip{display:flex;align-items:center;gap:3px;min-width:0}button{font:inherit;color:inherit;cursor:pointer;border:0;border-radius:5px;background:transparent;padding:3px;white-space:nowrap}
      .indicator{display:flex;align-items:center;justify-content:center;gap:3px;height:28px;box-sizing:border-box;min-width:28px;font-variant-numeric:tabular-nums}.indicator svg{width:24px;height:24px;flex:none}.ring-track{opacity:.17}.ring-fill{transform:rotate(-90deg);transform-origin:12px 12px}.ring-number{font:700 7px system-ui,sans-serif;fill:currentColor}.indicator[data-tone=normal]{color:inherit}.indicator[data-tone=low]{color:#6faec7}
      button:hover,button:focus-visible{background:color-mix(in srgb,currentColor 10%,transparent)}button:focus-visible{outline:1px solid currentColor}button[data-tone=medium]{color:#c69026}button[data-tone=high]{color:#e16e65}
      .card{box-sizing:border-box;position:fixed;inset:auto;margin:0;z-index:2147483000;max-height:calc(100vh - 16px);overflow:auto;padding:14px;border-radius:10px;border:1px solid var(--vscode-widget-border,#7776);background:var(--vscode-editorWidget-background,Canvas);color:var(--vscode-editor-foreground,CanvasText);box-shadow:0 8px 24px #0003;font:12px system-ui,sans-serif}
      [hidden]{display:none!important}.head{display:flex;justify-content:space-between;align-items:center}.head button{font-size:16px}dl{margin:10px 0}dl div{display:flex;gap:12px;justify-content:space-between;margin:8px 0}dt{opacity:.7;white-space:nowrap;flex:none}dd{margin:0;max-width:65%;text-align:right;overflow-wrap:anywhere}.note{font-size:11px;line-height:1.6;opacity:.7;margin:8px 0 0}
    `));
    shadow.appendChild(make("div", {"id": "strip", "class": "strip"},
      make("button", {"id": "trigger", "class": "indicator", "type": "button", "aria-expanded": "false", "aria-controls": "details", "aria-label": "上下文估算"},
        make("svg", {"viewBox": "0 0 24 24", "aria-hidden": "true"},
          make("circle", {"class": "ring-track", "cx": "12", "cy": "12", "r": "10", "fill": "none", "stroke": "currentColor", "stroke-width": "2"}),
          make("circle", {"id": "context-fill", "class": "ring-fill", "cx": "12", "cy": "12", "r": "10", "fill": "none", "stroke": "currentColor", "stroke-width": "2", "stroke-dasharray": "62.832", "stroke-dashoffset": "62.832"}),
          make("text", {"id": "context-value", "class": "ring-number", "x": "12", "y": "12", "text-anchor": "middle", "dominant-baseline": "central"}, "—")
        )
      )
    ));
    shadow.appendChild(make("section", {"id": "details", "class": "card", "role": "region", "aria-label": "EasyAG 上下文详情", "hidden": ""},
      make("div", {"class": "head"},
        make("strong", {}, "上下文估算"),
        make("button", {"id": "close", "type": "button", "aria-label": "关闭详情"}, "×")
      ),
      make("dl", {},
        make("div", {},
          make("dt", {}, "占用 / 容量"),
          make("dd", {"id": "usage"})
        ),
        make("div", {},
          make("dt", {}, "采样模型"),
          make("dd", {"id": "model"})
        ),
        make("div", {"id": "endpoint-row"},
          make("dt", {}, "底层端点模型"),
          make("dd", {"id": "endpoint"})
        ),
        make("div", {},
          make("dt", {}, "最近有效请求速度"),
          make("dd", {"id": "speed"})
        ),
        make("div", {},
          make("dt", {}, "该请求首 token 等待"),
          make("dd", {"id": "ttft"})
        )
      ),
      make("p", {"class": "note", "id": "speedNote"}),
      make("p", {"class": "note", "id": "updated"}),
      make("p", {"class": "note"}, "占用可能在压缩后下降；百分比不代表模型能记住多少内容。")
    ));
    button = shadow.getElementById('trigger');
    card = shadow.getElementById('details');
    if (typeof card.showPopover === 'function') card.setAttribute('popover', 'manual');
    button.addEventListener('click', () => { if (card.hidden) showCard(); else hideCard(); });
    shadow.getElementById('close').addEventListener('click', () => { hideCard(); button.focus({ preventScroll: true }); });
    // Keep host focus handlers from swallowing our clicks, without cancelling keyboard defaults.
    for (const type of ['pointerdown', 'mousedown', 'click']) node.addEventListener(type, event => event.stopPropagation());
    render();
  }
  function fit() {
    if (!node?.isConnected || !composer) return;
    if (node.hidden) {
      node.hidden = false;
      node.style.display = 'flex';
    }
    const r = node.getBoundingClientRect(), row = composer.row.getBoundingClientRect();
    let blocked = r.width + 1 < shadow.getElementById('strip').scrollWidth || r.right > row.right + 1 || r.left < row.left - 1 || !safeLayout(composer);
    const localControls = new Set(composer.row.parentElement.querySelectorAll('button,input,[role="button"],[role="combobox"]'));
    if (!blocked) for (const control of localControls) {
      if (control === node || node.contains(control) || !visible(control)) continue;
      const c = control.getBoundingClientRect();
      const left = Math.max(r.left, c.left), right = Math.min(r.right, c.right), top = Math.max(r.top, c.top), bottom = Math.min(r.bottom, c.bottom);
      const overlap = right - left > 1 && bottom - top > 1;
      if ((control.clientWidth > 0 && control.scrollWidth > control.clientWidth + 1) || overlap) { blocked = true; break; }
    }
    // Check O(1) hit-test points for floating host controls instead of scanning every button in the document.
    if (!blocked && typeof doc.elementFromPoint === 'function' && r.width > 2 && r.height > 2) {
      const midY = (r.top + r.bottom) / 2;
      for (const x of [(r.left + r.right) / 2, r.left + 2, r.right - 2]) {
        const hit = doc.elementFromPoint(x, midY);
        if (!hit || hit === node || node.contains(hit)) continue;
        const control = hit.closest?.('button,input,[role="button"],[role="combobox"]');
        if (control && !node.contains(control)) { blocked = true; break; }
      }
    }
    if (node.hidden !== blocked) {
      node.hidden = blocked;
      node.style.display = blocked ? 'none' : 'flex';
    }
    if (blocked) hideCard();
  }
  function syncTheme() {
    if (!node || !composer) return;
    node.style.color = win.getComputedStyle(composer.row).color;
    let background;
    for (let element = composer.editor; element && element !== doc.documentElement; element = element.parentElement) {
      const value = win.getComputedStyle(element).backgroundColor;
      if (value && value !== 'transparent' && value !== 'rgba(0, 0, 0, 0)') { background = value; break; }
    }
    if (card) {
      if (background) card.style.background = background;
      if (node.style.color) card.style.color = node.style.color;
    }
  }
  function syncRoute() {
    const next = conversationId();
    if (next === route) return false;
    route = next; pending = null; data = null; lastFetch = 0; lastActivity = Date.now();
    hideCard(); render();
    return true;
  }
  function mount() {
    syncRoute();
    const found = route && findComposer();
    if (!found) { hideCard(); node?.remove(); composer = null; resizeObserver?.disconnect(); return; }
    const changed = composer?.row !== found.row || composer?.branch !== found.branch;
    composer = found;
    if (!node) createNode();
    if (!node.isConnected || changed) {
      hideCard(); found.row.insertBefore(node, found.branch.nextSibling);
      resizeObserver?.disconnect();
      if (typeof win.ResizeObserver === 'function') {
        resizeObserver ||= new win.ResizeObserver(schedule);
        for (const target of [found.row, found.editor, found.branch]) resizeObserver.observe(target);
      }
    }
    syncTheme(); fit(); positionCard();
  }
  function refresh() {
    if (!enabled || disposed || doc.hidden || !route || !node?.isConnected || node.hidden) return;
    const now = Date.now();
    if (pending && now - pending.at < 25000) return;
    const minInterval = (now - lastActivity < 15000 || data?.state !== 'live') ? 4000 : 15000;
    if (lastFetch > 0 && now - lastFetch < minInterval) return;
    if (pending || (data?.sampledAt && now - data.sampledAt > 120000)) data = null;
    const requestId = String(++sequence);
    pending = { requestId, conversationId: route, at: now }; lastFetch = now;
    try { report({ type: 'context-metrics', requestId, conversationId: route }); }
    catch { pending = null; data = null; }
    render();
  }
  function receive(requestId, result) {
    if (disposed || !pending || pending.requestId !== requestId || pending.conversationId !== conversationId()
      || result?.conversationId !== pending.conversationId) return;
    pending = null; data = result; render(); fit();
  }
  function schedule() {
    if (disposed || frame !== undefined) return;
    frame = win.requestAnimationFrame(() => { frame = undefined; if (!disposed) { mount(); refresh(); } });
  }
  const onPointer = event => { lastActivity = Date.now(); if (!event.composedPath().includes(node)) hideCard(); };
  const onKey = event => { lastActivity = Date.now(); if (event.key === 'Escape') { const focused = Boolean(shadow?.activeElement); hideCard(); if (focused) button?.focus({ preventScroll: true }); } };
  const onScroll = () => { if (card && !card.hidden) positionCard(); };
  const isMessageStreamOnly = records => Boolean(node?.isConnected && composer?.row?.isConnected && composer?.editor?.isConnected)
    && records.every(record => {
      const target = record.target;
      if (target === node || node.contains(target)) return true;
      const el = target?.nodeType === 1 ? target : target?.parentElement;
      return Boolean(el && !composer.row.parentElement?.contains(el) && el.closest?.('[data-testid*="message-content"],pre,code'));
    });
  doc.addEventListener('pointerdown', onPointer);
  doc.addEventListener('keydown', onKey);
  doc.addEventListener('scroll', onScroll, true);
  win.addEventListener('resize', schedule);
  observer = new win.MutationObserver(records => {
    const external = records.filter(record => record.target !== node && !node?.contains(record.target));
    if (!external.length) return;
    lastActivity = Date.now();
    if (isMessageStreamOnly(external)) return;
    schedule();
  });
  observer.observe(doc.documentElement, { childList: true, subtree: true });
  const timer = win.setInterval(() => {
    if (conversationId() !== route || !node?.isConnected || !composer?.row?.isConnected || node.hidden) mount();
    refresh();
  }, 1000);
  win.__easyagContext = { receive, dispose() {
    disposed = true; pending = null; data = null; hideCard(); node?.remove();
    win.clearInterval(timer); if (frame !== undefined) win.cancelAnimationFrame(frame);
    observer.disconnect(); resizeObserver?.disconnect();
    doc.removeEventListener('pointerdown', onPointer); doc.removeEventListener('keydown', onKey);
    doc.removeEventListener('scroll', onScroll, true); win.removeEventListener('resize', schedule);
    delete win.__easyagContext;
  } };
  mount(); refresh();
}

module.exports = { installContextWidget };
