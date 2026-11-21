const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { summarizeMetadata } = require('./context-monitor');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch {}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function defaultConversationsDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
}

function conversationDbPath(conversationId, conversationsDir = defaultConversationsDir()) {
  if (typeof conversationId !== 'string') return null;
  const normalized = conversationId.trim();
  if (!GUID.test(normalized)) return null;
  return path.join(conversationsDir, `${normalized}.db`);
}

function readVarint(buf, pos, end) {
  let val = 0n;
  let shift = 0n;
  while (pos < end) {
    const b = buf[pos++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { val, pos };
    shift += 7n;
    if (shift > 70n) return null;
  }
  return null;
}

function eachField(buf, start, end, onField) {
  let pos = start;
  while (pos < end) {
    const tag = readVarint(buf, pos, end);
    if (!tag) return false;
    pos = tag.pos;
    const field = Number(tag.val >> 3n);
    const wire = Number(tag.val & 7n);
    if (wire === 0) {
      const value = readVarint(buf, pos, end);
      if (!value) return false;
      pos = value.pos;
      onField(field, wire, value.val, 0, 0);
    } else if (wire === 1) {
      if (pos + 8 > end) return false;
      pos += 8;
    } else if (wire === 2) {
      const len = readVarint(buf, pos, end);
      if (!len) return false;
      pos = len.pos;
      const size = Number(len.val);
      if (!Number.isSafeInteger(size) || size < 0 || pos + size > end) return false;
      onField(field, wire, null, pos, pos + size);
      pos += size;
    } else if (wire === 5) {
      if (pos + 4 > end) return false;
      pos += 4;
    } else {
      return false;
    }
  }
  return true;
}

function toSafeInt(value) {
  return value !== null && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

function readShortUtf8(buf, start, end, max = 120) {
  if (end <= start || end - start > max * 4) return '';
  return Buffer.from(buf.buffer, buf.byteOffset + start, end - start)
    .toString('utf8')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, max);
}

function decodeDuration(buf, start, end) {
  let seconds = 0;
  let nanos = 0;
  let seen = false;
  eachField(buf, start, end, (field, wire, value) => {
    if (wire !== 0) return;
    if (field === 1) {
      const n = toSafeInt(value);
      if (n !== null) { seconds = n; seen = true; }
    } else if (field === 2) {
      const n = toSafeInt(value);
      if (n !== null) { nanos = n; seen = true; }
    }
  });
  return seen ? { seconds, nanos } : undefined;
}

function decodeGenMetadata(buf) {
  if (!(buf instanceof Uint8Array) || !buf.length) return {};
  const result = {};
  const chatModel = {};
  let hasChatModel = false;

  eachField(buf, 0, buf.length, (field, wire, _val, start, end) => {
    if (wire !== 2) return;
    if (field === 4) {
      const executionId = readShortUtf8(buf, start, end, 64);
      if (executionId) result.executionId = executionId;
      return;
    }
    if (field !== 1) return;
    hasChatModel = true;
    eachField(buf, start, end, (cf, cw, _cv, cs, ce) => {
      if (cw !== 2) return;
      if (cf === 4) {
        const usage = chatModel.usage || {};
        eachField(buf, cs, ce, (uf, uw, uv, us, ue) => {
          if (uw === 0) {
            if (uf === 3) usage.outputTokens = toSafeInt(uv);
            else if (uf === 9) usage.thinkingOutputTokens = toSafeInt(uv);
            else if (uf === 10) usage.responseOutputTokens = toSafeInt(uv);
          } else if (uw === 2 && uf === 7) {
            const messageId = readShortUtf8(buf, us, ue, 128);
            if (messageId) usage.messageId = messageId;
          }
        });
        if (Object.keys(usage).length) chatModel.usage = usage;
      } else if (cf === 9) {
        eachField(buf, cs, ce, (mf, mw, _mv, ms, me) => {
          if (mw !== 2 || mf !== 10) return;
          const ctx = chatModel.chatStartMetadata?.contextWindowMetadata || {};
          eachField(buf, ms, me, (xf, xw, xv) => {
            if (xw !== 0) return;
            if (xf === 1) ctx.estimatedTokensUsed = toSafeInt(xv);
            else if (xf === 4) ctx.maxContextTokens = toSafeInt(xv);
          });
          if (Object.keys(ctx).length) chatModel.chatStartMetadata = { contextWindowMetadata: ctx };
        });
      } else if (cf === 11) {
        const duration = decodeDuration(buf, cs, ce);
        if (duration) chatModel.streamingDuration = duration;
      } else if (cf === 12) {
        const ttft = decodeDuration(buf, cs, ce);
        if (ttft) chatModel.timeToFirstToken = ttft;
      } else if (cf === 19) {
        const responseModel = readShortUtf8(buf, cs, ce, 120);
        if (responseModel) chatModel.responseModel = responseModel;
      } else if (cf === 21) {
        const modelDisplayName = readShortUtf8(buf, cs, ce, 120);
        if (modelDisplayName) chatModel.modelDisplayName = modelDisplayName;
      }
    });
  });

  if (hasChatModel) result.chatModel = chatModel;
  return result;
}

async function statOptional(filePath) {
  try {
    return await fs.promises.stat(filePath);
  } catch {
    return null;
  }
}

class ConversationDbContext {
  constructor({
    conversationsDir = defaultConversationsDir(),
    maxCacheEntries = 8,
    maxRows = 32,
    fallback = null,
    database = DatabaseSync
  } = {}) {
    this.conversationsDir = conversationsDir;
    this.maxCacheEntries = maxCacheEntries;
    this.maxRows = maxRows;
    this.fallback = fallback;
    this.database = database;
    this.cache = new Map();
  }

  async sample(conversationId) {
    const file = conversationDbPath(conversationId, this.conversationsDir);
    if (!file || typeof this.database !== 'function') {
      return this.fallback ? this.fallback.sample(conversationId) : null;
    }
    const dbStat = await statOptional(file);
    if (!dbStat) {
      return this.fallback ? this.fallback.sample(conversationId) : null;
    }
    const walStat = await statOptional(`${file}-wal`);
    const version = `${dbStat.size}:${dbStat.mtimeMs}|${walStat ? `${walStat.size}:${walStat.mtimeMs}` : '0:0'}`;

    if (this.cache.has(file)) {
      const cached = this.cache.get(file);
      if (cached.version === version) {
        this.cache.delete(file);
        this.cache.set(file, cached);
        if (cached.summary) {
          return {
            conversationId,
            state: 'live',
            source: 'conversation-db',
            sampledAt: Date.now(),
            context: cached.summary.context ? { ...cached.summary.context } : null,
            speed: cached.summary.speed ? { ...cached.summary.speed } : null
          };
        }
        return this.fallback ? this.fallback.sample(conversationId) : null;
      }
    }

    let rows;
    let db = null;
    try {
      db = new this.database(file, { readOnly: true, timeout: 500 });
      rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT ?').all(this.maxRows);
    } catch {
      return this.fallback ? this.fallback.sample(conversationId) : null;
    } finally {
      try { db?.close?.(); } catch {}
    }

    const items = rows.reverse().map(row => decodeGenMetadata(row?.data));
    const summarized = summarizeMetadata(items);
    const summary = (summarized.context || summarized.speed) ? summarized : null;

    this.cache.delete(file);
    this.cache.set(file, { version, summary });
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      this.cache.delete(oldest);
    }

    if (summary) {
      return {
        conversationId,
        state: 'live',
        source: 'conversation-db',
        sampledAt: Date.now(),
        context: summary.context ? { ...summary.context } : null,
        speed: summary.speed ? { ...summary.speed } : null
      };
    }
    return this.fallback ? this.fallback.sample(conversationId) : null;
  }

  reset() {
    this.cache.clear();
    this.fallback?.reset?.();
  }
}

module.exports = {
  GUID,
  defaultConversationsDir,
  conversationDbPath,
  decodeGenMetadata,
  ConversationDbContext
};
