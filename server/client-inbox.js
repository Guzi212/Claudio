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

export function isBusyDbError(err) {
  if (!err) return false;
  const code = Number(err.errcode);
  if (Number.isInteger(code)) {
    const primary = code & 0xff;
    if (primary === 5 || primary === 6) return true;
  }
  const msg = String(err?.message || err?.errstr || err || '');
  return /database is locked|database table is locked|sqlite_busy|sqlite_locked/i.test(msg);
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
    if (result.ok === false) {
      return {
        delivered,
        queued: false,
        pending,
        ok: false,
        ...(result.busy ? { busy: true } : {}),
        ...(result.error ? { error: result.error } : {}),
      };
    }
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
  let dbClosed = false;
  let stmts = null;

  function ensureStmts() {
    if (!sqlite || dbClosed) return null;
    if (stmts) return stmts;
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
    return stmts;
  }

  function runDbWrite(fn, { transactional = false } = {}) {
    if (!sqlite || dbClosed) {
      return { ok: true, persisted: false, busy: false, error: null };
    }
    let s;
    try {
      s = ensureStmts();
    } catch (err) {
      if (isClosedDbError(err)) {
        dbClosed = true;
        stmts = null;
        return { ok: true, persisted: false, busy: false, error: null };
      }
      console.warn('[client-inbox] sqlite init failed:', err?.message || err);
      return { ok: false, persisted: false, busy: isBusyDbError(err), error: err };
    }
    if (!s) {
      return { ok: true, persisted: false, busy: false, error: null };
    }
    let begun = false;
    try {
      if (transactional) {
        sqlite.exec('BEGIN IMMEDIATE');
        begun = true;
      }
      fn(s);
      if (transactional) {
        sqlite.exec('COMMIT');
        begun = false;
      }
      return { ok: true, persisted: true, busy: false, error: null };
    } catch (err) {
      if (begun) {
        try { sqlite.exec('ROLLBACK'); } catch { /* ignore */ }
      }
      if (isClosedDbError(err)) {
        dbClosed = true;
        stmts = null;
        return { ok: true, persisted: false, busy: false, error: null };
      }
      console.warn('[client-inbox] sqlite sync failed:', err?.message || err);
      return { ok: false, persisted: false, busy: isBusyDbError(err), error: err };
    }
  }

  function maxItemExpiresAt(items) {
    return items.reduce(
      (max, item) => (Number.isFinite(item.expiresAt) && item.expiresAt > max ? item.expiresAt : max),
      0,
    );
  }

  function getAliveItems(id, t) {
    const bucket = buckets.get(id);
    if (!bucket) return [];
    return bucket.items.filter(item => item.expiresAt > t);
  }

  function planWriteWithEviction(id, nextBucket, t) {
    const projectedSize = buckets.has(id) ? buckets.size : buckets.size + 1;
    if (projectedSize <= safeMaxClients) {
      return { keepTarget: true, evictedIds: [] };
    }
    const evictedIds = [];
    const candidates = [];
    for (const [otherId, bucket] of buckets) {
      if (otherId === id) continue;
      if (!bucket.items.some(item => item.expiresAt > t)) {
        evictedIds.push(otherId);
      } else {
        candidates.push({ id: otherId, updatedAt: bucket.updatedAt });
      }
    }
    candidates.push({ id, updatedAt: nextBucket.updatedAt });
    if (candidates.length > safeMaxClients) {
      candidates.sort((a, b) => a.updatedAt - b.updatedAt);
      const over = candidates.length - safeMaxClients;
      for (let i = 0; i < over; i += 1) {
        evictedIds.push(candidates[i].id);
      }
    }
    const keepTarget = !evictedIds.includes(id);
    return {
      keepTarget,
      evictedIds: evictedIds.filter(eid => eid !== id),
    };
  }

  function pruneBucket(id, t) {
    const bucket = buckets.get(id);
    if (!bucket) return null;
    const before = bucket.items.length;
    const alive = bucket.items.filter(item => item.expiresAt > t);
    if (alive.length === before) return bucket;
    if (!alive.length) {
      const dbRes = runDbWrite(s => { s.deleteOne.run(id); });
      if (dbRes.ok) {
        buckets.delete(id);
      }
      return null;
    }
    const nextBucket = { items: alive, updatedAt: bucket.updatedAt };
    const maxExpiresAt = maxItemExpiresAt(alive);
    const dbRes = runDbWrite(s => {
      s.upsert.run(id, JSON.stringify(nextBucket.items), nextBucket.updatedAt, maxExpiresAt);
    });
    if (dbRes.ok) {
      buckets.set(id, nextBucket);
    }
    return nextBucket;
  }

  function prune({ now: overrideNow } = {}) {
    const t = currentTime(overrideNow);
    const toDelete = [];
    const toUpdate = [];
    let removed = 0;
    for (const [id, bucket] of buckets) {
      const before = bucket.items.length;
      const alive = bucket.items.filter(item => item.expiresAt > t);
      const diff = before - alive.length;
      removed += diff;
      if (!alive.length) {
        toDelete.push(id);
      } else if (diff > 0) {
        toUpdate.push({
          id,
          bucket: { items: alive, updatedAt: bucket.updatedAt },
          maxExpiresAt: maxItemExpiresAt(alive),
        });
      }
    }
    const dbRes = runDbWrite(s => {
      for (const id of toDelete) s.deleteOne.run(id);
      for (const item of toUpdate) {
        s.upsert.run(item.id, JSON.stringify(item.bucket.items), item.bucket.updatedAt, item.maxExpiresAt);
      }
      s.deleteExpired.run(t);
    }, { transactional: toDelete.length + toUpdate.length > 0 });
    if (!dbRes.ok) {
      return 0;
    }
    for (const id of toDelete) buckets.delete(id);
    for (const item of toUpdate) buckets.set(item.id, item.bucket);
    return removed;
  }

  function hydrateFromDb() {
    if (!sqlite || dbClosed) return;
    let s;
    let rows;
    try {
      s = ensureStmts();
      if (!s) return;
      rows = s.selectAll.all();
    } catch (err) {
      if (isClosedDbError(err)) {
        dbClosed = true;
        stmts = null;
        return;
      }
      console.warn('[client-inbox] sqlite hydrate failed:', err?.message || err);
      return;
    }

    const t = currentTime();
    const dirtyDeletes = [];
    const dirtyUpserts = [];
    for (const row of rows) {
      const rawKey = typeof row?.client_id === 'string' ? row.client_id : '';
      const id = normalizeClientId(rawKey);
      if (!id) {
        if (rawKey) dirtyDeletes.push(rawKey);
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(row.items_json);
      } catch {
        dirtyDeletes.push(rawKey);
        continue;
      }
      if (!Array.isArray(parsed)) {
        dirtyDeletes.push(rawKey);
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
        dirtyDeletes.push(rawKey);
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
        dirtyDeletes.push(rawKey);
      }
      const bucket = { items: finalItems, updatedAt };
      buckets.set(id, bucket);
      if (dirty) {
        dirtyUpserts.push({ id, bucket, maxExpiresAt: maxItemExpiresAt(finalItems) });
      }
    }

    const evictedIds = [];
    if (buckets.size > safeMaxClients) {
      const sorted = [...buckets.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      const over = sorted.length - safeMaxClients;
      for (let i = 0; i < over; i += 1) {
        evictedIds.push(sorted[i][0]);
      }
    }
    const evictedSet = new Set(evictedIds);

    if (dirtyDeletes.length || dirtyUpserts.length || evictedIds.length) {
      const dbRes = runDbWrite(st => {
        st.deleteExpired.run(t);
        for (const key of dirtyDeletes) st.deleteOne.run(key);
        for (const entry of dirtyUpserts) {
          if (!evictedSet.has(entry.id)) {
            st.upsert.run(entry.id, JSON.stringify(entry.bucket.items), entry.bucket.updatedAt, entry.maxExpiresAt);
          }
        }
        for (const eid of evictedIds) st.deleteOne.run(eid);
      }, { transactional: true });
      if (dbRes.ok) {
        for (const eid of evictedIds) buckets.delete(eid);
      }
    }
  }

  hydrateFromDb();

  function enqueue(clientId, event, { now: overrideNow } = {}) {
    const id = normalizeClientId(clientId);
    if (!id || !event || typeof event !== 'object') {
      return { ok: false, queued: false, persisted: false, pending: 0, expiresAt: null };
    }
    const t = currentTime(overrideNow);
    const existingAlive = getAliveItems(id, t);
    const expiresAt = t + safeTtlMs;
    const nextItems = existingAlive.slice();

    if (event.type === 'external-queue') {
      if (event.mode !== 'append') {
        // 替换歌单：丢弃更早的待发歌单及依赖旧队列的播控指令，保留文字回复与音量控制。
        const filtered = nextItems.filter(entry =>
          entry.event?.type !== 'external-queue' && !isQueueBoundControl(entry.event),
        );
        nextItems.length = 0;
        nextItems.push(...filtered, { event, queuedAt: t, expiresAt });
      } else {
        // 连续 append 或 replace 后紧跟 append：合并到队尾同批 external-queue，避免重连瞬发竞态跳歌。
        const last = nextItems[nextItems.length - 1];
        if (last?.event?.type === 'external-queue') {
          const prev = last.event;
          const mergedTracks = [
            ...(Array.isArray(prev.tracks) ? prev.tracks : []),
            ...(Array.isArray(event.tracks) ? event.tracks : []),
          ];
          nextItems[nextItems.length - 1] = {
            event: {
              ...prev,
              tracks: mergedTracks,
              ...(event.say ? { say: event.say } : {}),
              ...(event.reason ? { reason: event.reason } : {}),
              ...(event.queuedAt ? { queuedAt: event.queuedAt } : {}),
              ...(event.agentId ? { agentId: event.agentId } : {}),
              ...(event.agentName ? { agentName: event.agentName } : {}),
              ...(typeof event.autoContinue === 'boolean' ? { autoContinue: event.autoContinue } : {}),
              ...(typeof event.loop === 'boolean' ? { loop: event.loop } : {}),
            },
            queuedAt: t,
            expiresAt,
          };
        } else {
          nextItems.push({ event, queuedAt: t, expiresAt });
        }
      }
    } else if (event.type === 'client-control' && COLLAPSIBLE_PREF_CONTROLS.has(event.command)) {
      const filtered = nextItems.filter(entry =>
        !(entry.event?.type === 'client-control' && entry.event?.command === event.command),
      );
      nextItems.length = 0;
      nextItems.push(...filtered, { event, queuedAt: t, expiresAt });
    } else if (event.type === 'continue-pool') {
      const filtered = nextItems.filter(entry => entry.event?.type !== 'continue-pool');
      nextItems.length = 0;
      nextItems.push(...filtered, { event, queuedAt: t, expiresAt });
    } else if (isPlayPauseControl(event)) {
      const last = nextItems[nextItems.length - 1];
      if (last && isPlayPauseControl(last.event)) {
        nextItems[nextItems.length - 1] = { event, queuedAt: t, expiresAt };
      } else {
        nextItems.push({ event, queuedAt: t, expiresAt });
      }
    } else {
      nextItems.push({ event, queuedAt: t, expiresAt });
    }

    if (nextItems.length > safeMaxPerClient) {
      nextItems.splice(0, nextItems.length - safeMaxPerClient);
    }

    const nextBucket = { items: nextItems, updatedAt: t };
    const { keepTarget, evictedIds } = planWriteWithEviction(id, nextBucket, t);
    const maxExpiresAt = maxItemExpiresAt(nextItems);

    const dbRes = runDbWrite(s => {
      if (keepTarget) {
        s.upsert.run(id, JSON.stringify(nextBucket.items), nextBucket.updatedAt, maxExpiresAt);
      }
      for (const eid of evictedIds) s.deleteOne.run(eid);
    }, { transactional: evictedIds.length > 0 });

    if (!dbRes.ok) {
      return {
        ok: false,
        queued: false,
        persisted: false,
        pending: existingAlive.length,
        expiresAt: null,
        busy: dbRes.busy,
        error: dbRes.error,
      };
    }

    for (const eid of evictedIds) buckets.delete(eid);
    if (keepTarget) {
      buckets.set(id, nextBucket);
    } else {
      buckets.delete(id);
    }

    return {
      ok: true,
      queued: keepTarget,
      persisted: dbRes.persisted,
      pending: keepTarget ? nextBucket.items.length : 0,
      expiresAt: keepTarget ? expiresAt : null,
    };
  }

  function claim(clientId, { now: overrideNow } = {}) {
    const id = normalizeClientId(clientId);
    if (!id) return { ok: true, events: [], persisted: false, busy: false };
    const bucket = buckets.get(id);
    if (!bucket) return { ok: true, events: [], persisted: false, busy: false };
    const t = currentTime(overrideNow);
    const alive = bucket.items.filter(item => item.expiresAt > t);
    const dbRes = runDbWrite(s => {
      s.deleteOne.run(id);
    });
    if (!dbRes.ok) {
      if (!alive.length) {
        return { ok: true, events: [], persisted: false, busy: false };
      }
      return {
        ok: false,
        events: [],
        persisted: false,
        busy: dbRes.busy,
        error: dbRes.error,
      };
    }
    buckets.delete(id);
    return {
      ok: true,
      events: alive.map(item => item.event),
      persisted: dbRes.persisted,
      busy: false,
    };
  }

  function drain(clientId, { now: overrideNow } = {}) {
    const claimed = claim(clientId, { now: overrideNow });
    return claimed.ok ? claimed.events : [];
  }

  function requeueFront(clientId, events, { now: overrideNow } = {}) {
    const id = normalizeClientId(clientId);
    const t = currentTime(overrideNow);
    const existingAlive = getAliveItems(id, t);
    if (!id || !Array.isArray(events) || !events.length) {
      return { ok: true, requeued: 0, pending: existingAlive.length, persisted: false, busy: false };
    }
    const front = events
      .filter(evt => evt && typeof evt === 'object')
      .map(event => ({ event, queuedAt: t, expiresAt: t + safeTtlMs }));
    if (!front.length) {
      return { ok: true, requeued: 0, pending: existingAlive.length, persisted: false, busy: false };
    }
    const merged = [...front, ...existingAlive];
    const trimmed = merged.length > safeMaxPerClient
      ? merged.slice(merged.length - safeMaxPerClient)
      : merged;
    const nextBucket = { items: trimmed, updatedAt: t };
    const { keepTarget, evictedIds } = planWriteWithEviction(id, nextBucket, t);
    const maxExpiresAt = maxItemExpiresAt(trimmed);

    const dbRes = runDbWrite(s => {
      if (keepTarget) {
        s.upsert.run(id, JSON.stringify(nextBucket.items), nextBucket.updatedAt, maxExpiresAt);
      }
      for (const eid of evictedIds) s.deleteOne.run(eid);
    }, { transactional: evictedIds.length > 0 });

    if (!dbRes.ok) {
      return {
        ok: false,
        requeued: 0,
        pending: existingAlive.length,
        persisted: false,
        busy: dbRes.busy,
        error: dbRes.error,
      };
    }

    for (const eid of evictedIds) buckets.delete(eid);
    if (keepTarget) {
      buckets.set(id, nextBucket);
    } else {
      buckets.delete(id);
    }
    return {
      ok: true,
      requeued: keepTarget ? front.length : 0,
      pending: keepTarget ? trimmed.length : 0,
      persisted: dbRes.persisted,
      busy: false,
    };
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
    const t = currentTime(overrideNow);
    prune({ now: t });
    let clients = 0;
    let pending = 0;
    for (const bucket of buckets.values()) {
      const aliveCount = bucket.items.filter(item => item.expiresAt > t).length;
      if (aliveCount > 0) {
        clients += 1;
        pending += aliveCount;
      }
    }
    return { clients, pending };
  }

  return {
    enqueue,
    claim,
    drain,
    requeueFront,
    peek,
    pendingCount,
    prune,
    stats,
  };
}
