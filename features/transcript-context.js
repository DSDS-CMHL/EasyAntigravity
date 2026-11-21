const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_TAIL_BYTES = 262144;
const RETRY_TAIL_BYTES = 1048576;
const LARGE_GEMINI_THRESHOLD = 524288;

function defaultBrainDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

function transcriptPath(conversationId, brainDir = defaultBrainDir()) {
  if (typeof conversationId !== 'string') return null;
  const normalized = conversationId.trim();
  if (!GUID.test(normalized)) return null;
  return path.join(brainDir, normalized, '.system_generated', 'logs', 'transcript.jsonl');
}

function tokenCount(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : null;
}

function sanitizeModel(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 120);
}

function inferReferenceMaxTokens(model, usedTokens = 0) {
  const name = sanitizeModel(model).toLowerCase();
  if (!name) return null;
  if (/gemini-2\.5/.test(name)) return 1000000;
  if (/gemini-(?:4|3|pro|flash)/.test(name)) {
    return typeof usedTokens === 'number' && usedTokens > LARGE_GEMINI_THRESHOLD ? 1000000 : 512000;
  }
  if (/claude-.*(?:1m|1000k)\b/.test(name)) return 1000000;
  if (/claude-/.test(name)) return 200000;
  return null;
}

async function readFileTail(filePath, maxBytes = DEFAULT_TAIL_BYTES) {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.size) return { size: 0, mtimeMs: stat.mtimeMs, offset: 0, text: '' };
    const length = Math.min(stat.size, maxBytes);
    const offset = stat.size - length;
    const buffer = Buffer.allocUnsafe(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
      if (!bytesRead) break;
      filled += bytesRead;
    }
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      offset,
      text: buffer.toString('utf8', 0, filled)
    };
  } finally {
    await handle.close();
  }
}

function parseTranscriptTail(text, { offset = 0 } = {}) {
  if (typeof text !== 'string' || !text) return null;
  let body = text;
  if (offset > 0) {
    const firstNewline = body.indexOf('\n');
    if (firstNewline === -1) return null;
    body = body.slice(firstNewline + 1);
  }
  const lines = body.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || !line.includes('"PLANNER_RESPONSE"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || entry.type !== 'PLANNER_RESPONSE') continue;
    const inputTokens = tokenCount(entry.input_tokens);
    const cacheReadTokens = tokenCount(entry.cache_read_tokens);
    if (inputTokens === null && cacheReadTokens === null) continue;
    const usedTokens = (inputTokens ?? 0) + (cacheReadTokens ?? 0);
    const outputTokens = tokenCount(entry.output_tokens);
    const endpointModel = sanitizeModel(entry.model);
    const maxTokens = inferReferenceMaxTokens(endpointModel, usedTokens);
    const maxTokensEstimated = maxTokens !== null;
    const usedFraction = maxTokens ? usedTokens / maxTokens : null;
    return {
      usedTokens,
      maxTokens,
      maxTokensEstimated,
      usedFraction,
      cacheReadTokens,
      outputTokens,
      model: '',
      endpointModel
    };
  }
  return null;
}

class TranscriptContext {
  constructor({ brainDir = defaultBrainDir(), maxCacheEntries = 8, readTail = readFileTail } = {}) {
    this.brainDir = brainDir;
    this.maxCacheEntries = maxCacheEntries;
    this.readTail = readTail;
    this.cache = new Map();
  }

  async sample(conversationId) {
    const file = transcriptPath(conversationId, this.brainDir);
    if (!file) return null;
    let stat;
    try {
      stat = await fs.promises.stat(file);
    } catch {
      return null;
    }
    const version = `${stat.size}:${stat.mtimeMs}`;
    if (this.cache.has(file)) {
      const cached = this.cache.get(file);
      if (cached.version === version) {
        this.cache.delete(file);
        this.cache.set(file, cached);
        return cached.context
          ? { conversationId, state: 'live', source: 'transcript', sampledAt: Date.now(), context: { ...cached.context }, speed: null }
          : null;
      }
    }
    let context = null;
    try {
      const firstTail = await this.readTail(file, DEFAULT_TAIL_BYTES);
      context = parseTranscriptTail(firstTail.text, { offset: firstTail.offset });
      if (!context && firstTail.offset > 0) {
        const largerTail = await this.readTail(file, RETRY_TAIL_BYTES);
        context = parseTranscriptTail(largerTail.text, { offset: largerTail.offset });
      }
    } catch {
      return null;
    }
    this.cache.delete(file);
    this.cache.set(file, { version, context });
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      this.cache.delete(oldest);
    }
    if (!context) return null;
    return {
      conversationId,
      state: 'live',
      source: 'transcript',
      sampledAt: Date.now(),
      context: { ...context },
      speed: null
    };
  }

  reset() {
    this.cache.clear();
  }
}

module.exports = {
  GUID,
  DEFAULT_TAIL_BYTES,
  RETRY_TAIL_BYTES,
  defaultBrainDir,
  transcriptPath,
  tokenCount,
  sanitizeModel,
  inferReferenceMaxTokens,
  readFileTail,
  parseTranscriptTail,
  TranscriptContext
};
