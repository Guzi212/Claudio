// 定向客户端短时离线信箱（可选 SQLite 持久化 + 内存热缓存）：
// 当 targetClientId 对应的 WS 暂不在线（如手机切后台或锁屏断连）时，
// 暂存 external-queue / continue-pool / client-control / host-reply，
// 写入 state.db（保留 TTL），待该 clientId 重连 identify 后自动按序补发并清空。

export const DEFAULT_INBOX_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_PER_CLIENT = 20;
export const DEFAULT_MAX_CLIENTS = 200;

export function ensureClientInboxTable(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS client_inbox (
      client_id  TEXT PRIMARY KEY,
      items_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_client_inbox_expires ON client_inbox(expires_at);
  `);
}

function resolveSqliteDb(db) {
  if (!db || typeof db !== 'object') return null;
  if (typeof db.exec === 'function' && typeof db.prepare === 'function') return db;
  if (db.raw && typeof db.raw.exec === 'function' && typeof db.raw.prepare === 'function') return db.raw;
  return null;
}

function isClosedDbError(err) {
  const msg = String(err?.message || err || '');
  return /not open|already closed|database.*closed|statement has been finalized/i.test(msg);
}

export function normalizeClientDelivery(result) {
  if (typeof result === 'number') {
    const delivered = Number.isFinite(result) && result > 0 ? Math.trunc(result) : 0;
    return { delivered, queued: false, pending: 0 };
  }
  if (result && typeof result === 'object') {
    const delivered = Number.isFinite(result.delivered) && result.delivered > 0
      ? Math.trunc(result.delivered)
      : 0;
    const pending = Number.isFinite(result.pending) && result.pending > 0
      ? Math.trunc(result.pending)
      : 0;
    return { delivered, queued: Boolean(result.queued), pending };
  }
  return { delivered: 0, queued: false, pending: 0 };
}

function normalizeClientId(clientId) {
  return typeof clientId === 'string' ? clientId.trim() : '';
}

const COLLAPSIBLE_PREF_CONTROLS = new Set(['volume', 'loop', 'auto-continue']);

function isQueueBoundControl(event) {
  if (!event || event.type !== 'client-control') return false;
  return !COLLAPSIBLE_PREF_CONTROLS.has(event.command);
}

function isPlayPauseControl(event) {
  if (!event || event.type !== 'client-control') return false;
  return event.command === 'play' || event.command === 'pause';
}

export function createClientInbox({
  ttlMs = DEFAULT_INBOX_TTL_MS,
  maxPerClient = DEFAULT_MAX_PER_CLIENT,
  maxClients = DEFAULT_MAX_CLIENTS,
  now = () => Date.now(),
  db = null,
} = {}) {
  const safeTtlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_INBOX_TTL_MS;
  const safeMaxPerClient = Number.isInteger(maxPerClient) && maxPerClient > 0
    ? maxPerClient
    : DEFAULT_MAX_PER_CLIENT;
  const safeMaxClients = Number.isInteger(maxClients) && maxClients > 0
    ? maxClients
    : DEFAULT_MAX_CLIENTS;

  /** @type {Map<string, { items: Array<{ event: any, queuedAt: number, expiresAt: number }>, updatedAt: number }>} */
  const buckets = new Map();

  function currentTime(overrideNow) {
    return typeof overrideNow === 'number' && Number.isFinite(overrideNow)
      ? overrideNow
      : now();
  }

  const sqlite = resolveSqliteDb(db);
  let stmts = null;
  if (sqlite) {
    try {
      ensureClientInboxTable(sqlite);
      stmts = {
        selectAll: sqlite.prepare(`
          SELECT client_id, items_json, updated_at, expires_at
          FROM client_inbox
          ORDER BY updated_at ASC
        `),
        upsert: sqlite.prepare(`
          INSERT INTO client_inbox (client_id, items_json, updated_at, expires_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(client_id) DO UPDATE SET
            items_json = excluded.items_json,
            updated_at = excluded.updated_at,
            expires_at = excluded.expires_at
        `),
        deleteOne: sqlite.prepare(`DELETE FROM client_inbox WHERE client_id = ?`),
        deleteExpired: sqlite.prepare(`DELETE FROM client_inbox WHERE expires_at <= ?`),
      };
    } catch (err) {
      stmts = null;
      if (!isClosedDbError(err)) {
        console.warn('[client-inbox] sqlite init failed:', err?.message || err);
      }
    }
  }

  function withDb(fn) {
    if (!stmts) return;
    try {
      fn();
    } catch (err) {
      if (isClosedDbError(err)) return;
      console.warn('[client-inbox] sqlite sync failed:', err?.message || err);
    }
  }

  function persistBucket(id, bucket) {
    if (!stmts || !bucket?.items?.length) return;
    const maxExpiresAt = bucket.items.reduce(
      (max, item) => (Number.isFinite(item.expiresAt) && item.expiresAt > max ? item.expiresAt : max),
      0,
    );
    withDb(() => {
      stmts.upsert.run(id, JSON.stringify(bucket.items), bucket.updatedAt, maxExpiresAt);
    });
  }

  function deleteBucket(id) {
    if (!stmts) return;
    withDb(() => {
      stmts.deleteOne.run(id);
    });
  }

  function pruneBucket(id, t) {
    const bucket = buckets.get(id);
    if (!bucket) return null;
    const before = bucket.items.length;
    const alive = bucket.items.filter(item => item.expiresAt > t);
    if (!alive.length) {
      buckets.delete(id);
      deleteBucket(id);
      return null;
    }
    if (alive.length !== before) {
      bucket.items = alive;
      persistBucket(id, bucket);
    }
    return bucket;
  }

  function prune({ now: overrideNow } = {}) {
    const t = currentTime(overrideNow);
    let removed = 0;
    for (const [id, bucket] of buckets) {
      const before = bucket.items.length;
      const alive = bucket.items.filter(item => item.expiresAt > t);
      const diff = before - alive.length;
      removed += diff;
      if (!alive.length) {
        buckets.delete(id);
        deleteBucket(id);
      } else if (diff > 0) {
        bucket.items = alive;
        persistBucket(id, bucket);
      }
    }
    if (stmts) {
      withDb(() => {
        stmts.deleteExpired.run(t);
      });
    }
    return removed;
  }

  function evictOverflowClients(t) {
    if (buckets.size <= safeMaxClients) return;
    prune({ now: t });
    while (buckets.size > safeMaxClients) {
      let oldestId = null;
      let oldestTs = Infinity;
      for (const [id, bucket] of buckets) {
        if (bucket.updatedAt < oldestTs) {
          oldestTs = bucket.updatedAt;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      buckets.delete(oldestId);
      deleteBucket(oldestId);
    }
  }

  function hydrateFromDb() {
    if (!stmts) return;
    const t = currentTime();
    withDb(() => {
      stmts.deleteExpired.run(t);
      const rows = stmts.selectAll.all();
      for (const row of rows) {
        const rawKey = typeof row?.client_id === 'string' ? row.client_id : '';
        const id = normalizeClientId(rawKey);
        if (!id) {
          if (rawKey) stmts.deleteOne.run(rawKey);
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(row.items_json);
        } catch {
          stmts.deleteOne.run(rawKey);
          continue;
        }
        if (!Array.isArray(parsed)) {
          stmts.deleteOne.run(rawKey);
          continue;
        }

        const rawUpdatedAt = Number(row.updated_at);
        const fallbackUpdatedAt = Number.isFinite(rawUpdatedAt) ? rawUpdatedAt : t;
        const alive = [];
        let dirty = rawKey !== id;
        for (const entry of parsed) {
          if (
            entry
            && typeof entry === 'object'
            && entry.event
            && typeof entry.event === 'object'
            && !Array.isArray(entry.event)
            && Number.isFinite(entry.expiresAt)
            && entry.expiresAt > t
          ) {
            const queuedAt = Number.isFinite(entry.queuedAt) ? entry.queuedAt : fallbackUpdatedAt;
            if (queuedAt !== entry.queuedAt) dirty = true;
            alive.push({
              event: entry.event,
              queuedAt,
              expiresAt: entry.expiresAt,
            });
          } else {
            dirty = true;
          }
        }

        if (!alive.length) {
          stmts.deleteOne.run(rawKey);
          continue;
        }

        let finalItems = alive;
        if (alive.length > safeMaxPerClient) {
          finalItems = alive.slice(alive.length - safeMaxPerClient);
          dirty = true;
        }

        const updatedAt = Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0
          ? rawUpdatedAt
          : (finalItems[finalItems.length - 1]?.queuedAt ?? t);
        if (rawKey !== id) {
          stmts.deleteOne.run(rawKey);
        }
        const bucket = { items: finalItems, updatedAt };
        buckets.set(id, bucket);
        if (dirty) {
          persistBucket(id, bucket);
        }
      }
      evictOverflowClients(t);
    });
  }

  hydrateFromDb();

  function enqueue(clientId, event, { now: overrideNow } = {}) {
    const id = normalizeClientId(clientId);
    if (!id || !event || typeof event !== 'object') {
      return { queued: false, pending: 0, expiresAt: null };
    }
    const t = currentTime(overrideNow);
    let bucket = pruneBucket(id, t);
    if (!bucket) {
      bucket = { items: [], updatedAt: t };
      buckets.set(id, bucket);
    }

    const expiresAt = t + safeTtlMs;
    const items = bucket.items;

    if (event.type === 'external-queue') {
      if (event.mode !== 'append') {
        // 替换歌单：丢弃更早的待发歌单及依赖旧队列的播控指令，保留文字回复与音量控制。
        bucket.items = items.filter(entry =>
          entry.event?.type !== 'external-queue' && !isQueueBoundControl(entry.event),
        );
        bucket.items.push({ event, queuedAt: t, expiresAt });
      } else {
        // 连续 append 或 replace 后紧跟 append：合并到队尾同批 external-queue，避免重连瞬发竞态跳歌。
        const last = items[items.length - 1];
        if (last?.event?.type === 'external-queue') {
          const prev = last.event;
          const mergedTracks = [
            ...(Array.isArray(prev.tracks) ? prev.tracks : []),
            ...(Array.isArray(event.tracks) ? event.tracks : []),
          ];
          last.event = {
            ...prev,
            tracks: mergedTracks,
            ...(event.say ? { say: event.say } : {}),
            ...(event.reason ? { reason: event.reason } : {}),
            ...(event.queuedAt ? { queuedAt: event.queuedAt } : {}),
            ...(event.agentId ? { agentId: event.agentId } : {}),
            ...(event.agentName ? { agentName: event.agentName } : {}),
            ...(typeof event.autoContinue === 'boolean' ? { autoContinue: event.autoContinue } : {}),
            ...(typeof event.loop === 'boolean' ? { loop: event.loop } : {}),
          };
          last.queuedAt = t;
          last.expiresAt = expiresAt;
        } else {
          bucket.items.push({ event, queuedAt: t, expiresAt });
        }
      }
    } else if (event.type === 'client-control' && COLLAPSIBLE_PREF_CONTROLS.has(event.command)) {
      bucket.items = items.filter(entry =>
        !(entry.event?.type === 'client-control' && entry.event?.command === event.command),
      );
      bucket.items.push({ event, queuedAt: t, expiresAt });
    } else if (event.type === 'continue-pool') {
      bucket.items = items.filter(entry => entry.event?.type !== 'continue-pool');
      bucket.items.push({ event, queuedAt: t, expiresAt });
    } else if (isPlayPauseControl(event)) {
      const last = items[items.length - 1];
      if (last && isPlayPauseControl(last.event)) {
        last.event = event;
        last.queuedAt = t;
        last.expiresAt = expiresAt;
      } else {
        bucket.items.push({ event, queuedAt: t, expiresAt });
      }
    } else {
      bucket.items.push({ event, queuedAt: t, expiresAt });
    }

    if (bucket.items.length > safeMaxPerClient) {
      bucket.items.splice(0, bucket.items.length - safeMaxPerClient);
    }
    bucket.updatedAt = t;
    evictOverflowClients(t);
    if (buckets.has(id)) {
      persistBucket(id, bucket);
    }

    return {
      queued: true,
      pending: bucket.items.length,
      expiresAt,
    };
  }

  function drain(clientId, { now: overrideNow } = {}) {
    const id = normalizeClientId(clientId);
    if (!id) return [];
    const t = currentTime(overrideNow);
    const bucket = buckets.get(id);
    if (!bucket) return [];
    buckets.delete(id);
    deleteBucket(id);
    return bucket.items
      .filter(item => item.expiresAt > t)
      .map(item => item.event);
  }

  function requeueFront(clientId, events, { now: overrideNow } = {}) {
    const id = normalizeClientId(clientId);
    if (!id || !Array.isArray(events) || !events.length) return 0;
    const t = currentTime(overrideNow);
    const existing = pruneBucket(id, t);
    const front = events
      .filter(evt => evt && typeof evt === 'object')
      .map(event => ({ event, queuedAt: t, expiresAt: t + safeTtlMs }));
    if (!front.length) return existing?.items.length || 0;
    const merged = existing ? [...front, ...existing.items] : front;
    const trimmed = merged.length > safeMaxPerClient
      ? merged.slice(merged.length - safeMaxPerClient)
      : merged;
    const bucket = { items: trimmed, updatedAt: t };
    buckets.set(id, bucket);
    evictOverflowClients(t);
    if (buckets.has(id)) {
      persistBucket(id, bucket);
    }
    return buckets.has(id) ? trimmed.length : 0;
  }

  function peek(clientId, { now: overrideNow } = {}) {
    const id = normalizeClientId(clientId);
    if (!id) return [];
    const t = currentTime(overrideNow);
    const bucket = pruneBucket(id, t);
    return bucket ? bucket.items.map(item => item.event) : [];
  }

  function pendingCount(clientId, { now: overrideNow } = {}) {
    const id = normalizeClientId(clientId);
    if (!id) return 0;
    const t = currentTime(overrideNow);
    const bucket = pruneBucket(id, t);
    return bucket ? bucket.items.length : 0;
  }

  function stats({ now: overrideNow } = {}) {
    prune({ now: overrideNow });
    let pending = 0;
    for (const bucket of buckets.values()) pending += bucket.items.length;
    return { clients: buckets.size, pending };
  }

  return {
    enqueue,
    drain,
    requeueFront,
    peek,
    pendingCount,
    prune,
    stats,
  };
}
