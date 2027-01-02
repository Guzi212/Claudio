// 共享 SQLite 句柄容错、事务执行与有界 Map 淘汰辅助（供 continue-pool 与 client-inbox 共用）。

export function resolveSqliteDb(db) {
  if (!db || typeof db !== 'object') return null;
  if (typeof db.exec === 'function' && typeof db.prepare === 'function') return db;
  if (db.raw && typeof db.raw.exec === 'function' && typeof db.raw.prepare === 'function') return db.raw;
  return null;
}

export function isClosedDbError(err) {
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

export function runSqliteWrite(sqlite, fn, {
  transactional = false,
  tag = 'sqlite',
  isClosed = () => false,
  onClosed = () => {},
} = {}) {
  if (!sqlite || isClosed()) {
    return { ok: true, persisted: false, busy: false, error: null };
  }
  let begun = false;
  try {
    if (transactional) {
      sqlite.exec('BEGIN IMMEDIATE');
      begun = true;
    }
    fn();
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
      onClosed();
      return { ok: true, persisted: false, busy: false, error: null };
    }
    console.warn(`[${tag}] sqlite sync failed:`, err?.message || err);
    return { ok: false, persisted: false, busy: isBusyDbError(err), error: err };
  }
}

export function findOverflowMapKeys(map, incomingKey, maxEntries, getTs = entry => Number(entry?.updatedAt) || 0) {
  const projectedSize = map.has(incomingKey) ? map.size : map.size + 1;
  if (projectedSize <= maxEntries) return [];
  const candidates = [];
  for (const [key, entry] of map.entries()) {
    if (key === incomingKey) continue;
    candidates.push({ key, ts: getTs(entry) });
  }
  candidates.sort((a, b) => a.ts - b.ts);
  return candidates.slice(0, projectedSize - maxEntries).map(c => c.key);
}

export function evictOldestMapEntries(map, maxEntries, getTs = entry => Number(entry?.updatedAt) || 0) {
  const evicted = [];
  while (map.size > maxEntries) {
    let oldestKey = null;
    let oldestTs = Infinity;
    for (const [key, entry] of map.entries()) {
      const ts = getTs(entry);
      if (ts < oldestTs) {
        oldestTs = ts;
        oldestKey = key;
      }
    }
    if (oldestKey == null) break;
    map.delete(oldestKey);
    evicted.push(oldestKey);
  }
  return evicted;
}
