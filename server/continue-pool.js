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

function withSqlite(fn, fallback = undefined) {
  try {
    return fn();
  } catch (err) {
    if (isClosedDbError(err)) return fallback;
    console.warn('[continue-pool] sqlite sync failed:', err?.message || err);
    return fallback;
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
    };
    standalonePoolStates.set(runtime, store);
  }
  return store;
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
  if (!store || !sqlite || store.hydratedDbs.has(sqlite)) return 0;

  return withSqlite(() => {
    ensureClientContinuePoolsTable(sqlite);
    const rows = sqlite.prepare(`
      SELECT client_id, pool_json, updated_at
      FROM client_continue_pools
      ORDER BY updated_at ASC
    `).all();
    store.hydratedDbs.add(sqlite);
    const deleteStmt = sqlite.prepare(`DELETE FROM client_continue_pools WHERE client_id = ?`);
    const upsertStmt = sqlite.prepare(`
      INSERT INTO client_continue_pools (client_id, pool_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(client_id) DO UPDATE SET
        pool_json = excluded.pool_json,
        updated_at = excluded.updated_at
    `);

    let loaded = 0;
    for (const row of rows) {
      const rawKey = typeof row?.client_id === 'string' ? row.client_id : '';
      const id = normalizeClientId(rawKey);
      if (!id) {
        if (rawKey) deleteStmt.run(rawKey);
        continue;
      }
      let pool;
      try {
        pool = JSON.parse(row.pool_json);
      } catch {
        deleteStmt.run(rawKey);
        continue;
      }
      if (!isValidPool(pool)) {
        deleteStmt.run(rawKey);
        continue;
      }
      const rawUpdatedAt = Number(row.updated_at);
      const updatedAt = Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0 ? rawUpdatedAt : Date.now();
      if (rawKey !== id) {
        deleteStmt.run(rawKey);
      }
      if (!store.clientPools.has(id)) {
        store.clientPools.set(id, { pool, updatedAt });
        loaded += 1;
        if (rawKey !== id) {
          upsertStmt.run(id, JSON.stringify(pool), updatedAt);
        }
      }
    }

    const evicted = evictOldestIfNeeded(store.clientPools);
    for (const evictedId of evicted) {
      deleteStmt.run(evictedId);
    }
    return loaded;
  }, 0);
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
  if (!id || !store) return null;
  if (db) hydrateClientContinuePools(runtime, db);
  store.clientCursors.delete(id);
  const sqlite = resolveSqliteDb(db);
  if (!pool) {
    store.clientPools.delete(id);
    if (sqlite) {
      withSqlite(() => {
        ensureClientContinuePoolsTable(sqlite);
        sqlite.prepare(`DELETE FROM client_continue_pools WHERE client_id = ?`).run(id);
      });
    }
    return null;
  }
  const updatedAt = now();
  store.clientPools.set(id, { pool, updatedAt });
  const evicted = evictOldestIfNeeded(store.clientPools);
  if (sqlite) {
    withSqlite(() => {
      ensureClientContinuePoolsTable(sqlite);
      if (store.clientPools.has(id)) {
        sqlite.prepare(`
          INSERT INTO client_continue_pools (client_id, pool_json, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(client_id) DO UPDATE SET
            pool_json = excluded.pool_json,
            updated_at = excluded.updated_at
        `).run(id, JSON.stringify(pool), updatedAt);
      }
      if (evicted.length) {
        const delStmt = sqlite.prepare(`DELETE FROM client_continue_pools WHERE client_id = ?`);
        for (const evictedId of evicted) delStmt.run(evictedId);
      }
    });
  }
  return pool;
}

export function continuePoolViewForClient(runtime, clientId, { tracks = false, db = null } = {}) {
  return buildPoolView(getClientContinuePool(runtime, clientId, { db }), { tracks });
}

// 为手机独立端拉取下一批续播曲目：
// - 优先使用该 clientId 专属续播池；若未配置则只读复用全局 runtime.continuePool；
// - 每个 clientId 维护独立游标与洗牌副本，绝不改写全局 runtime.queue/index/continuePool 或落盘 prefs；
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
    return { continued: false, tracks: [], reason: 'invalid_client', continuePool: null };
  }
  if (db) hydrateClientContinuePools(runtime, db);
  const dedicated = store.clientPools.get(id)?.pool || null;
  const sourcePool = dedicated || runtime?.continuePool || null;
  if (!sourcePool?.tracks?.length) {
    return { continued: false, tracks: [], reason: 'empty_pool', continuePool: null };
  }

  const stamp = poolStampFor(sourcePool, Boolean(dedicated));
  let state = store.clientCursors.get(id);
  if (!state || state.stamp !== stamp) {
    const tracks = sourcePool.tracks.map(t => ({ ...t }));
    if (sourcePool.shuffle) shuffleTracks(tracks, random);
    state = {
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
    store.clientCursors.set(id, state);
    evictOldestIfNeeded(store.clientCursors);
  }

  const wantCount = Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= 50
    ? batchSize
    : state.batchSize;
  const total = state.tracks.length;
  if (!state.loop && state.cursor >= total) {
    state.updatedAt = now();
    return {
      continued: false,
      tracks: [],
      reason: 'pool_exhausted',
      continuePool: buildPoolView(state),
    };
  }

  const excludeSet = normalizeExcludeSet(excludeIds);
  const picked = [];
  const pickedKeys = new Set();

  const advanceCursor = () => {
    const track = state.tracks[state.cursor];
    state.cursor += 1;
    if (state.loop && state.cursor >= total) {
      state.cursor = 0;
      if (state.shuffle) shuffleTracks(state.tracks, random);
    }
    return track;
  };

  // 第一轮：优先挑当前队列尚未出现过的不重复曲目。
  // 循环模式下记录每次成功入批后的游标与曲目顺序快照，扫尾空扫结束时回滚到最后一次命中位置，
  // 防止尾批不足 batchSize 时游标多推整圈导致下一轮循环立即重放刚听完的尾批曲目。
  let committedCursor = state.cursor;
  let committedTracks = state.loop && state.shuffle ? [...state.tracks] : null;
  const maxFirstPass = state.loop ? total : (total - state.cursor);
  for (let scanned = 0; scanned < maxFirstPass && picked.length < wantCount; scanned += 1) {
    if (state.cursor >= total) break;
    const track = advanceCursor();
    const key = continueTrackKey(track);
    if (key && pickedKeys.has(key)) continue;
    if (matchesExclude(track, excludeSet)) continue;
    if (key) pickedKeys.add(key);
    picked.push(track);
    if (state.loop) {
      committedCursor = state.cursor;
      if (state.shuffle) committedTracks = [...state.tracks];
    }
  }
  if (state.loop) {
    state.cursor = committedCursor;
    if (state.shuffle && committedTracks) state.tracks = committedTracks;
  }

  // 第二轮：仅当循环续播开启且池内全部曲目均在排除名单中时，开启新一轮循环，
  // 并在池内存在多首不同曲目时避免与刚播完的队尾曲目首尾连放。
  if (picked.length === 0 && state.loop) {
    const uniqueKeys = new Set(state.tracks.map(continueTrackKey).filter(Boolean));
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

  state.updatedAt = now();
  if (!picked.length) {
    return {
      continued: false,
      tracks: [],
      reason: 'pool_exhausted',
      continuePool: buildPoolView(state),
    };
  }

  const queuedAt = new Date(state.updatedAt).toISOString();
  state.lastContinuedAt = queuedAt;
  state.continuedCount += picked.length;
  const items = picked.map(track => ({
    ...track,
    audioUrl: null,
    source: 'continue-pool',
    queuedAt,
  }));
  return {
    continued: true,
    tracks: items,
    reason: '',
    continuePool: buildPoolView(state),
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

export function continueFromPool(runtime, { db, random = Math.random } = {}) {
  const current = runtime.continuePool;
  if (!continuePoolView(runtime)?.active) return false;
  // 先落盘，再同步切换 runtime；并发结束请求之间没有 await 窗口。
  const pool = { ...current, tracks: [...current.tracks] };
  const items = [];
  const queuedAt = new Date().toISOString();
  while (items.length < pool.batchSize) {
    if (pool.cursor >= pool.tracks.length) {
      if (!pool.loop) break;
      pool.cursor = 0;
      if (pool.shuffle) shuffleTracks(pool.tracks, random);
    }
    items.push({ ...pool.tracks[pool.cursor++], audioUrl: null, source: 'continue-pool', queuedAt });
  }
  // cursor 始终指向下一首；整轮用完时立即准备下一轮。
  if (pool.loop && pool.cursor === pool.tracks.length) {
    pool.cursor = 0;
    if (pool.shuffle) shuffleTracks(pool.tracks, random);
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
  });
  return true;
}
