import { trimPlayedHistory } from './queue-source.js';

// 续播池：只保存主持人已经选好的歌，队列播完后按序/随机续播。
export const CONTINUE_POOL_KEY = 'continue_pool';
const MAX_STANDALONE_CLIENTS = 200;

// 用 WeakMap 记录每次续播的边界（绝对位置 + 曲目引用），跨 /api/runtime 与 /api/control 共享，
// 且不挂载到 runtime 可枚举字段上，避免污染 /api/status 或 WS 广播载荷。
const continueBoundaries = new WeakMap();
// 用 WeakMap 为每个 runtime 保存独立客户端（手机 PWA 等）隔离的续播池与游标状态，
// 不改写全局 runtime.queue / runtime.continuePool，也不落盘覆盖电脑端游标。
const standalonePoolStates = new WeakMap();

export function ensureClientContinuePoolsTable(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS client_continue_pools (
      client_id  TEXT PRIMARY KEY,
      pool_json  TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_client_continue_pools_updated ON client_continue_pools(updated_at);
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

function runSqliteWrite(sqlite, store, fn, { transactional = false } = {}) {
  if (!sqlite || store.closedDbs.has(sqlite)) {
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
      store.closedDbs.add(sqlite);
      return { ok: true, persisted: false, busy: false, error: null };
    }
    console.warn('[continue-pool] sqlite sync failed:', err?.message || err);
    return { ok: false, persisted: false, busy: isBusyDbError(err), error: err };
  }
}

function getStandaloneStore(runtime) {
  if (!runtime || typeof runtime !== 'object') return null;
  let store = standalonePoolStates.get(runtime);
  if (!store) {
    store = {
      clientPools: new Map(),
      clientCursors: new Map(),
      hydratedDbs: new WeakSet(),
      closedDbs: new WeakSet(),
    };
    standalonePoolStates.set(runtime, store);
  }
  return store;
}

function findOverflowKeys(map, incomingKey, maxEntries = MAX_STANDALONE_CLIENTS) {
  const projectedSize = map.has(incomingKey) ? map.size : map.size + 1;
  if (projectedSize <= maxEntries) return [];
  const candidates = [];
  for (const [key, entry] of map.entries()) {
    if (key === incomingKey) continue;
    candidates.push({ key, ts: Number(entry?.updatedAt) || 0 });
  }
  candidates.sort((a, b) => a.ts - b.ts);
  return candidates.slice(0, projectedSize - maxEntries).map(c => c.key);
}

function clonePoolSnapshot(pool) {
  return {
    name: pool.name,
    source: pool.source,
    shuffle: Boolean(pool.shuffle),
    loop: Boolean(pool.loop),
    batchSize: pool.batchSize,
    cursor: pool.cursor,
    setAt: pool.setAt,
    lastContinuedAt: pool.lastContinuedAt ?? null,
    continuedCount: pool.continuedCount,
    tracks: pool.tracks.map(t => ({ ...t })),
  };
}

function hasDedicatedPoolChanged(prev, next) {
  if (!prev || !next) return true;
  if (prev.cursor !== next.cursor) return true;
  if (prev.continuedCount !== next.continuedCount) return true;
  if ((prev.lastContinuedAt ?? null) !== (next.lastContinuedAt ?? null)) return true;
  if (prev.tracks.length !== next.tracks.length) return true;
  for (let i = 0; i < prev.tracks.length; i += 1) {
    if (continueTrackKey(prev.tracks[i]) !== continueTrackKey(next.tracks[i])) return true;
  }
  return false;
}

function normalizeClientId(clientId) {
  return typeof clientId === 'string' ? clientId.trim().slice(0, 80) : '';
}

function evictOldestIfNeeded(map, maxEntries = MAX_STANDALONE_CLIENTS) {
  const evicted = [];
  while (map.size > maxEntries) {
    let oldestKey = null;
    let oldestTs = Infinity;
    for (const [key, entry] of map.entries()) {
      const ts = Number(entry?.updatedAt) || 0;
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

export function continueTrackKey(track) {
  if (!track || typeof track !== 'object') return '';
  const id = String(track.kugouId || track.id || '').trim();
  if (id) return `id:${id}`;
  const title = String(track.title || '').trim().toLowerCase();
  const artist = String(track.artist || '').trim().toLowerCase();
  return title ? `t:${title}\0${artist}` : '';
}

function normalizeExcludeSet(excludeIds) {
  const set = new Set();
  if (!Array.isArray(excludeIds)) return set;
  for (const raw of excludeIds.slice(0, 200)) {
    const text = String(raw ?? '').trim().slice(0, 200);
    if (!text) continue;
    set.add(text);
    if (text.startsWith('id:')) {
      const stripped = text.slice(3).trim();
      if (stripped) set.add(stripped);
    } else if (text.startsWith('t:')) {
      set.add(text.toLowerCase());
    } else if (!text.startsWith('url:')) {
      set.add(`id:${text}`);
    }
  }
  return set;
}

function matchesExclude(track, excludeSet) {
  if (!excludeSet || !excludeSet.size) return false;
  const key = continueTrackKey(track);
  if (key && excludeSet.has(key)) return true;
  const rawId = String(track?.kugouId || track?.id || '').trim();
  if (rawId && excludeSet.has(rawId)) return true;
  return false;
}

function matchesTrackId(track, trackId) {
  const target = String(trackId ?? '').trim();
  if (!target || !track) return false;
  const key = continueTrackKey(track);
  if (key && (target === key || `id:${target}` === key)) return true;
  const rawId = String(track.kugouId || track.id || '').trim();
  return Boolean(rawId) && (target === rawId || target === `id:${rawId}`);
}

function poolStampFor(pool, isDedicated) {
  if (!pool) return '';
  return [
    isDedicated ? 'client' : 'global',
    pool.setAt || '',
    pool.tracks?.length || 0,
    pool.loop ? '1' : '0',
    pool.shuffle ? '1' : '0',
    pool.name || '',
  ].join('|');
}

function buildPoolView(pool, { tracks = false } = {}) {
  if (!pool?.tracks?.length) return null;
  const view = {
    name: pool.name,
    size: pool.tracks.length,
    cursor: pool.cursor,
    remaining: Math.max(0, pool.tracks.length - pool.cursor),
    loop: pool.loop,
    shuffle: pool.shuffle,
    batchSize: pool.batchSize,
    source: pool.source,
    setAt: pool.setAt,
    lastContinuedAt: pool.lastContinuedAt,
    continuedCount: pool.continuedCount,
    active: pool.loop || pool.cursor < pool.tracks.length,
  };
  if (tracks) view.tracks = pool.tracks.map(({ title, artist }) => ({ title, artist }));
  return view;
}

export function hydrateClientContinuePools(runtime, db) {
  const store = getStandaloneStore(runtime);
  const sqlite = resolveSqliteDb(db);
  if (!store || !sqlite || store.hydratedDbs.has(sqlite) || store.closedDbs.has(sqlite)) return 0;

  let rows;
  try {
    ensureClientContinuePoolsTable(sqlite);
    rows = sqlite.prepare(`
      SELECT client_id, pool_json, updated_at
      FROM client_continue_pools
      ORDER BY updated_at ASC
    `).all();
  } catch (err) {
    if (isClosedDbError(err)) {
      store.closedDbs.add(sqlite);
      return 0;
    }
    console.warn('[continue-pool] sqlite hydrate failed:', err?.message || err);
    return 0;
  }

  store.hydratedDbs.add(sqlite);
  const dirtyDeletes = [];
  const dirtyUpserts = [];
  let loaded = 0;

  for (const row of rows) {
    const rawKey = typeof row?.client_id === 'string' ? row.client_id : '';
    const id = normalizeClientId(rawKey);
    if (!id) {
      if (rawKey) dirtyDeletes.push(rawKey);
      continue;
    }
    let pool;
    try {
      pool = JSON.parse(row.pool_json);
    } catch {
      dirtyDeletes.push(rawKey);
      continue;
    }
    if (!isValidPool(pool)) {
      dirtyDeletes.push(rawKey);
      continue;
    }
    const rawUpdatedAt = Number(row.updated_at);
    const updatedAt = Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0 ? rawUpdatedAt : Date.now();
    if (rawKey !== id) {
      dirtyDeletes.push(rawKey);
    }
    if (!store.clientPools.has(id)) {
      const normalizedPool = clonePoolSnapshot(pool);
      store.clientPools.set(id, { pool: normalizedPool, updatedAt });
      loaded += 1;
      if (rawKey !== id) {
        dirtyUpserts.push({ id, pool: normalizedPool, updatedAt });
      }
    }
  }

  const evictedIds = [];
  if (store.clientPools.size > MAX_STANDALONE_CLIENTS) {
    const sorted = [...store.clientPools.entries()]
      .sort((a, b) => (Number(a[1]?.updatedAt) || 0) - (Number(b[1]?.updatedAt) || 0));
    const over = sorted.length - MAX_STANDALONE_CLIENTS;
    for (let i = 0; i < over; i += 1) {
      evictedIds.push(sorted[i][0]);
    }
  }
  const evictedSet = new Set(evictedIds);

  if (dirtyDeletes.length || dirtyUpserts.length || evictedIds.length) {
    const dbRes = runSqliteWrite(sqlite, store, () => {
      const deleteStmt = sqlite.prepare(`DELETE FROM client_continue_pools WHERE client_id = ?`);
      const upsertStmt = sqlite.prepare(`
        INSERT INTO client_continue_pools (client_id, pool_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(client_id) DO UPDATE SET
          pool_json = excluded.pool_json,
          updated_at = excluded.updated_at
      `);
      for (const rawKey of dirtyDeletes) deleteStmt.run(rawKey);
      for (const item of dirtyUpserts) {
        if (!evictedSet.has(item.id)) {
          upsertStmt.run(item.id, JSON.stringify(item.pool), item.updatedAt);
        }
      }
      for (const eid of evictedIds) deleteStmt.run(eid);
    }, { transactional: true });
    if (dbRes.ok) {
      for (const eid of evictedIds) {
        store.clientPools.delete(eid);
        store.clientCursors.delete(eid);
      }
    }
  }

  return loaded;
}

export function getClientContinuePool(runtime, clientId, { db = null } = {}) {
  const id = normalizeClientId(clientId);
  const store = getStandaloneStore(runtime);
  if (!id || !store) return null;
  if (db) hydrateClientContinuePools(runtime, db);
  return store.clientPools.get(id)?.pool || null;
}

export function setClientContinuePool(runtime, clientId, pool, { now = Date.now, db = null } = {}) {
  const id = normalizeClientId(clientId);
  const store = getStandaloneStore(runtime);
  if (!id || !store) {
    return { ok: false, pool: null, persisted: false, busy: false, error: new Error('invalid_client') };
  }
  if (db) hydrateClientContinuePools(runtime, db);
  const sqlite = resolveSqliteDb(db);
  const prevPool = store.clientPools.get(id)?.pool || null;

  if (!pool) {
    const dbRes = runSqliteWrite(sqlite, store, () => {
      ensureClientContinuePoolsTable(sqlite);
      sqlite.prepare(`DELETE FROM client_continue_pools WHERE client_id = ?`).run(id);
    });
    if (!dbRes.ok) {
      return {
        ok: false,
        pool: prevPool,
        persisted: false,
        busy: dbRes.busy,
        error: dbRes.error,
      };
    }
    store.clientPools.delete(id);
    store.clientCursors.delete(id);
    return { ok: true, pool: null, prevPool, persisted: dbRes.persisted };
  }

  const updatedAt = now();
  const nextPool = clonePoolSnapshot(pool);
  const evicted = findOverflowKeys(store.clientPools, id);
  const dbRes = runSqliteWrite(sqlite, store, () => {
    ensureClientContinuePoolsTable(sqlite);
    sqlite.prepare(`
      INSERT INTO client_continue_pools (client_id, pool_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(client_id) DO UPDATE SET
        pool_json = excluded.pool_json,
        updated_at = excluded.updated_at
    `).run(id, JSON.stringify(nextPool), updatedAt);
    if (evicted.length) {
      const delStmt = sqlite.prepare(`DELETE FROM client_continue_pools WHERE client_id = ?`);
      for (const evictedId of evicted) delStmt.run(evictedId);
    }
  }, { transactional: evicted.length > 0 });

  if (!dbRes.ok) {
    return {
      ok: false,
      pool: prevPool,
      persisted: false,
      busy: dbRes.busy,
      error: dbRes.error,
    };
  }

  for (const evictedId of evicted) {
    store.clientPools.delete(evictedId);
    store.clientCursors.delete(evictedId);
  }
  store.clientPools.set(id, { pool: nextPool, updatedAt });
  store.clientCursors.delete(id);
  return { ok: true, pool: nextPool, prevPool, persisted: dbRes.persisted };
}

export function continuePoolViewForClient(runtime, clientId, { tracks = false, db = null } = {}) {
  return buildPoolView(getClientContinuePool(runtime, clientId, { db }), { tracks });
}

// 为手机独立端拉取下一批续播曲目：
// - 优先使用该 clientId 专属续播池；若未配置则只读复用全局 runtime.continuePool；
// - 每个 clientId 维护独立游标与洗牌副本，绝不改写全局 runtime.queue/index/continuePool 或落盘 prefs；
// - 专属池的游标、洗牌顺序、累计数及最后续播时间同步落盘 SQLite，仅写库成功后提交内存状态；
// - 优先排除当前队列已有曲目且本批内部去重；当 loop=true 且池内全部曲目均已播过时开启新一轮并避免首尾连放同一首。
export function takeContinueBatchForClient(runtime, clientId, {
  excludeIds = [],
  currentTrackId = '',
  batchSize,
  random = Math.random,
  now = Date.now,
  db = null,
} = {}) {
  const id = normalizeClientId(clientId);
  const store = getStandaloneStore(runtime);
  if (!id || !store) {
    return { ok: false, continued: false, tracks: [], reason: 'invalid_client', poolScope: 'none', continuePool: null };
  }
  if (db) hydrateClientContinuePools(runtime, db);
  const dedicated = store.clientPools.get(id)?.pool || null;
  const isDedicated = Boolean(dedicated);
  const poolScope = isDedicated ? 'client' : 'global';
  const sourcePool = dedicated || runtime?.continuePool || null;
  if (!sourcePool?.tracks?.length) {
    return { ok: true, continued: false, tracks: [], reason: 'empty_pool', poolScope: 'none', continuePool: null };
  }

  const stamp = poolStampFor(sourcePool, isDedicated);
  let currentState = store.clientCursors.get(id);
  if (!currentState || currentState.stamp !== stamp) {
    const tracks = sourcePool.tracks.map(t => ({ ...t }));
    if (isDedicated) {
      currentState = {
        stamp,
        name: sourcePool.name,
        source: sourcePool.source,
        shuffle: Boolean(sourcePool.shuffle),
        loop: Boolean(sourcePool.loop),
        batchSize: sourcePool.batchSize,
        setAt: sourcePool.setAt,
        cursor: Number.isInteger(sourcePool.cursor) ? sourcePool.cursor : 0,
        lastContinuedAt: sourcePool.lastContinuedAt ?? null,
        continuedCount: Number.isInteger(sourcePool.continuedCount) ? sourcePool.continuedCount : 0,
        tracks,
        updatedAt: now(),
      };
    } else {
      if (sourcePool.shuffle) shuffleTracks(tracks, random);
      currentState = {
        stamp,
        name: sourcePool.name,
        source: sourcePool.source,
        shuffle: Boolean(sourcePool.shuffle),
        loop: Boolean(sourcePool.loop),
        batchSize: sourcePool.batchSize,
        setAt: sourcePool.setAt,
        cursor: 0,
        lastContinuedAt: null,
        continuedCount: 0,
        tracks,
        updatedAt: now(),
      };
    }
    store.clientCursors.set(id, currentState);
    evictOldestIfNeeded(store.clientCursors);
  }

  const wantCount = Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= 50
    ? batchSize
    : currentState.batchSize;
  const total = currentState.tracks.length;
  if (!currentState.loop && currentState.cursor >= total) {
    currentState.updatedAt = now();
    return {
      ok: true,
      continued: false,
      tracks: [],
      reason: 'pool_exhausted',
      poolScope,
      continuePool: buildPoolView(currentState),
    };
  }

  const nextState = {
    ...currentState,
    tracks: currentState.tracks.map(t => ({ ...t })),
  };

  const excludeSet = normalizeExcludeSet(excludeIds);
  const picked = [];
  const pickedKeys = new Set();

  const advanceCursor = () => {
    const track = nextState.tracks[nextState.cursor];
    nextState.cursor += 1;
    if (nextState.loop && nextState.cursor >= total) {
      nextState.cursor = 0;
      if (nextState.shuffle) shuffleTracks(nextState.tracks, random);
    }
    return track;
  };

  // 第一轮：优先挑当前队列尚未出现过的不重复曲目。
  // 循环模式下记录每次成功入批后的游标与曲目顺序快照，扫尾空扫结束时回滚到最后一次命中位置，
  // 防止尾批不足 batchSize 时游标多推整圈导致下一轮循环立即重放刚听完的尾批曲目。
  let committedCursor = nextState.cursor;
  let committedTracks = nextState.loop && nextState.shuffle ? [...nextState.tracks] : null;
  const maxFirstPass = nextState.loop ? total : (total - nextState.cursor);
  for (let scanned = 0; scanned < maxFirstPass && picked.length < wantCount; scanned += 1) {
    if (nextState.cursor >= total) break;
    const track = advanceCursor();
    const key = continueTrackKey(track);
    if (key && pickedKeys.has(key)) continue;
    if (matchesExclude(track, excludeSet)) continue;
    if (key) pickedKeys.add(key);
    picked.push(track);
    if (nextState.loop) {
      committedCursor = nextState.cursor;
      if (nextState.shuffle) committedTracks = [...nextState.tracks];
    }
  }
  if (nextState.loop) {
    nextState.cursor = committedCursor;
    if (nextState.shuffle && committedTracks) nextState.tracks = committedTracks;
  }

  // 第二轮：仅当循环续播开启且池内全部曲目均在排除名单中时，开启新一轮循环，
  // 并在池内存在多首不同曲目时避免与刚播完的队尾曲目首尾连放。
  if (picked.length === 0 && nextState.loop) {
    const uniqueKeys = new Set(nextState.tracks.map(continueTrackKey).filter(Boolean));
    const uniqueTotal = uniqueKeys.size || total;
    const targetCount = Math.min(wantCount, uniqueTotal);
    const deferred = [];
    for (let scanned = 0; scanned < total && picked.length < targetCount; scanned += 1) {
      const track = advanceCursor();
      const key = continueTrackKey(track);
      if (key && pickedKeys.has(key)) continue;
      if (picked.length === 0 && uniqueTotal > 1 && matchesTrackId(track, currentTrackId)) {
        deferred.push(track);
        continue;
      }
      if (key) pickedKeys.add(key);
      picked.push(track);
    }
    for (const track of deferred) {
      if (picked.length >= targetCount) break;
      const key = continueTrackKey(track);
      if (key && pickedKeys.has(key)) continue;
      if (key) pickedKeys.add(key);
      picked.push(track);
    }
  }

  const updatedAt = now();
  nextState.updatedAt = updatedAt;

  let items = [];
  if (picked.length > 0) {
    const queuedAt = new Date(updatedAt).toISOString();
    nextState.lastContinuedAt = queuedAt;
    nextState.continuedCount += picked.length;
    items = picked.map(track => ({
      ...track,
      audioUrl: null,
      source: 'continue-pool',
      queuedAt,
    }));
  }

  if (isDedicated) {
    const nextPool = clonePoolSnapshot(nextState);
    if (hasDedicatedPoolChanged(dedicated, nextPool)) {
      const sqlite = resolveSqliteDb(db);
      const dbRes = runSqliteWrite(sqlite, store, () => {
        ensureClientContinuePoolsTable(sqlite);
        sqlite.prepare(`
          INSERT INTO client_continue_pools (client_id, pool_json, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(client_id) DO UPDATE SET
            pool_json = excluded.pool_json,
            updated_at = excluded.updated_at
        `).run(id, JSON.stringify(nextPool), updatedAt);
      });
      if (!dbRes.ok) {
        return {
          ok: false,
          continued: false,
          tracks: [],
          reason: 'storage_error',
          poolScope,
          busy: dbRes.busy,
          error: dbRes.error,
          continuePool: buildPoolView(currentState),
        };
      }
    }
    store.clientPools.set(id, { pool: nextPool, updatedAt });
  }

  store.clientCursors.set(id, nextState);
  evictOldestIfNeeded(store.clientCursors);

  if (!picked.length) {
    return {
      ok: true,
      continued: false,
      tracks: [],
      reason: 'pool_exhausted',
      poolScope,
      continuePool: buildPoolView(nextState),
    };
  }

  return {
    ok: true,
    continued: true,
    tracks: items,
    reason: '',
    poolScope,
    continuePool: buildPoolView(nextState),
  };
}

export function activeContinueBoundary(runtime) {
  const boundary = runtime ? continueBoundaries.get(runtime) : null;
  if (!boundary) return null;
  const localIndex = boundary.index - (runtime.queueOffset || 0);
  return runtime.queue?.[localIndex] === boundary.track ? boundary : null;
}

export function shuffleTracks(tracks, random = Math.random) {
  for (let i = tracks.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
  }
}

export function isValidPool(pool) {
  if (!pool || typeof pool !== 'object' || Array.isArray(pool)) return false;
  if (!Array.isArray(pool.tracks) || !pool.tracks.length || pool.tracks.length > 200) return false;
  if (!pool.tracks.every(track => track && typeof track.kugouId === 'string' && track.kugouId)) return false;
  if (!Number.isInteger(pool.cursor) || pool.cursor < 0 || pool.cursor > pool.tracks.length) return false;
  if (!Number.isInteger(pool.batchSize) || pool.batchSize < 1 || pool.batchSize > 50) return false;
  if (typeof pool.loop !== 'boolean' || typeof pool.shuffle !== 'boolean') return false;
  if (!Number.isInteger(pool.continuedCount) || pool.continuedCount < 0) return false;
  return true;
}

export function readContinuePool(db) {
  try {
    const pool = JSON.parse(db.getPref(CONTINUE_POOL_KEY) || 'null');
    return isValidPool(pool) ? pool : null;
  } catch {
    return null;
  }
}

export function saveContinuePool(db, pool) {
  if (!db) return;
  if (pool) db.setPref?.(CONTINUE_POOL_KEY, JSON.stringify(pool));
  else db.delPref?.(CONTINUE_POOL_KEY);
}

export function continuePoolView(runtime, { tracks = false } = {}) {
  const pool = runtime?.continuePool;
  if (!pool?.tracks?.length) return null;
  const view = {
    name: pool.name,
    size: pool.tracks.length,
    cursor: pool.cursor,
    remaining: pool.tracks.length - pool.cursor,
    loop: pool.loop,
    shuffle: pool.shuffle,
    batchSize: pool.batchSize,
    source: pool.source,
    setAt: pool.setAt,
    lastContinuedAt: pool.lastContinuedAt,
    continuedCount: pool.continuedCount,
    active: pool.loop || pool.cursor < pool.tracks.length,
  };
  if (tracks) view.tracks = pool.tracks.map(({ title, artist }) => ({ title, artist }));
  return view;
}

function avoidImmediateRepeat(tracks, prevTrack) {
  if (!Array.isArray(tracks) || tracks.length <= 1 || !prevTrack) return;
  const prevKey = continueTrackKey(prevTrack);
  if (!prevKey || continueTrackKey(tracks[0]) !== prevKey) return;
  const swapIdx = tracks.findIndex((track, idx) => idx > 0 && continueTrackKey(track) !== prevKey);
  if (swapIdx > 0) {
    [tracks[0], tracks[swapIdx]] = [tracks[swapIdx], tracks[0]];
  }
}

function normalizeMatchText(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function removeTrackFromContinuePool(runtime, track = {}, { db = null } = {}) {
  const current = runtime?.continuePool;
  if (!current || !Array.isArray(current.tracks) || !current.tracks.length) {
    return { removed: 0, continuePool: continuePoolView(runtime) };
  }
  const targetId = String(track?.kugouId || track?.id || '').trim();
  const targetTitle = normalizeMatchText(track?.title);
  const targetArtist = normalizeMatchText(track?.artist);
  if (!targetId && !targetTitle) {
    return { removed: 0, continuePool: continuePoolView(runtime) };
  }

  const matches = item => {
    if (!item || typeof item !== 'object') return false;
    const itemId = String(item.kugouId || item.id || '').trim();
    if (targetId && itemId && itemId === targetId) return true;
    if (targetTitle) {
      const itemTitle = normalizeMatchText(item.title);
      if (itemTitle && itemTitle === targetTitle) {
        if (!targetArtist) return true;
        const itemArtist = normalizeMatchText(item.artist);
        if (itemArtist && itemArtist === targetArtist) return true;
      }
    }
    return false;
  };

  const originalCursor = Number.isInteger(current.cursor) ? current.cursor : 0;
  let removedBeforeCursor = 0;
  let removed = 0;
  const nextTracks = [];
  for (let i = 0; i < current.tracks.length; i += 1) {
    const item = current.tracks[i];
    if (matches(item)) {
      removed += 1;
      if (i < originalCursor) removedBeforeCursor += 1;
      continue;
    }
    nextTracks.push(item);
  }
  if (removed === 0) {
    return { removed: 0, continuePool: continuePoolView(runtime) };
  }
  if (!nextTracks.length) {
    runtime.continuePool = null;
  } else {
    let cursor = Math.max(0, Math.min(originalCursor - removedBeforeCursor, nextTracks.length));
    if (current.loop && cursor === nextTracks.length) cursor = 0;
    runtime.continuePool = { ...current, tracks: nextTracks, cursor };
  }
  saveContinuePool(db, runtime.continuePool);
  return { removed, continuePool: continuePoolView(runtime) };
}

export function continueFromPool(runtime, { db, random = Math.random } = {}) {
  const current = runtime.continuePool;
  if (!continuePoolView(runtime)?.active) return false;
  if (!Array.isArray(runtime.queue)) runtime.queue = [];
  // 先落盘，再同步切换 runtime；并发结束请求之间没有 await 窗口。
  const pool = { ...current, tracks: [...current.tracks] };
  if (!Number.isInteger(pool.cursor) || pool.cursor < 0) pool.cursor = 0;
  const wasEmpty = runtime.queue.length === 0;
  const prevTailTrack = wasEmpty ? null : runtime.queue[runtime.queue.length - 1];
  const items = [];
  const queuedAt = new Date().toISOString();
  while (items.length < pool.batchSize) {
    if (pool.cursor >= pool.tracks.length) {
      if (!pool.loop) break;
      pool.cursor = 0;
      if (pool.shuffle) {
        shuffleTracks(pool.tracks, random);
        avoidImmediateRepeat(pool.tracks, items.length ? items[items.length - 1] : prevTailTrack);
      }
    }
    items.push({ ...pool.tracks[pool.cursor++], audioUrl: null, source: 'continue-pool', queuedAt });
  }
  // cursor 始终指向下一首；整轮用完时立即准备下一轮。
  if (pool.loop && pool.cursor === pool.tracks.length) {
    pool.cursor = 0;
    if (pool.shuffle) {
      shuffleTracks(pool.tracks, random);
      avoidImmediateRepeat(pool.tracks, items[items.length - 1] || prevTailTrack);
    }
  }
  pool.lastContinuedAt = queuedAt;
  pool.continuedCount += items.length;
  saveContinuePool(db, pool);
  runtime.continuePool = pool;
  // 新批次前只保留有限历史；每次调用读取配置，迟到报告由 offset 换算。
  const rawHistory = process.env.CLAUDIO_QUEUE_HISTORY?.trim() || '';
  const history = /^\d+$/.test(rawHistory) ? Number(rawHistory) : NaN;
  const keep = Number.isSafeInteger(history) ? history : 20;
  runtime.index = runtime.queue.length;
  trimPlayedHistory(runtime, keep);
  runtime.queue.push(...items);
  runtime.queueSource = 'bot';
  runtime.paused = false;
  runtime.trackEnded = false;
  runtime.currentTime = 0;
  runtime.duration = 0;
  runtime.queuedAt = queuedAt;
  runtime.queuedSource = 'continue-pool';
  runtime.lastReason = items[0]?.reason || '';
  continueBoundaries.set(runtime, {
    track: runtime.queue[runtime.index],
    index: runtime.index + (runtime.queueOffset || 0),
    awaitingPlayback: true,
    fromEmpty: wasEmpty,
  });
  return true;
}
