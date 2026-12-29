// 运行时播放队列与进度快照：持久化到 prefs 表，避免服务端重启误清在播队列。
// 不在这里 import db.js，测试可直接注入内存 prefs。

export const RUNTIME_SNAPSHOT_KEY = 'runtime_snapshot';
export const RUNTIME_SNAPSHOT_MAX_TRACKS = 200;
export const RUNTIME_AUTOPLAY_RESUME_MS = 15 * 60 * 1000;
export const RUNTIME_AUDIO_URL_TTL_MS = 30 * 60 * 1000;

const TRACK_FIELDS = [
  'title',
  'artist',
  'album',
  'duration',
  'provider',
  'id',
  'kugouId',
  'audioUrl',
  'audioQuality',
  'comment',
  'source',
  'queuedAt',
  'cover',
  'reason',
  'isTts',
];

function sanitizeTrack(track, { clearAudioUrl = false } = {}) {
  if (!track || typeof track !== 'object' || Array.isArray(track)) return null;
  const item = {};
  for (const field of TRACK_FIELDS) {
    const val = track[field];
    if (val === undefined) continue;
    const t = typeof val;
    if (val === null || t === 'string' || t === 'number' || t === 'boolean') {
      item[field] = val;
    }
  }
  if (clearAudioUrl && !item.isTts && (item.kugouId || item.id)) {
    item.audioUrl = null;
  }
  return item;
}

function sanitizeAgent(agent) {
  if (!agent || typeof agent !== 'object' || Array.isArray(agent)) return null;
  const id = typeof agent.id === 'string' ? agent.id : null;
  const name = typeof agent.name === 'string' ? agent.name : null;
  const updatedAt = typeof agent.updatedAt === 'string' ? agent.updatedAt : null;
  if (!id && !name) return null;
  return { id, name, ...(updatedAt ? { updatedAt } : {}) };
}

function structuralSignature(snapshot) {
  if (!snapshot) return '';
  const firstKey = snapshot.queue[0]?.kugouId || snapshot.queue[0]?.id || snapshot.queue[0]?.title || '';
  const lastTrack = snapshot.queue[snapshot.queue.length - 1];
  const lastKey = lastTrack?.kugouId || lastTrack?.id || lastTrack?.title || '';
  return [
    snapshot.queue.length,
    snapshot.index,
    snapshot.queueOffset,
    snapshot.paused ? '1' : '0',
    snapshot.trackEnded ? '1' : '0',
    snapshot.queueSource || '',
    snapshot.queuedAt || '',
    snapshot.lastSay || '',
    firstKey,
    lastKey,
  ].join('|');
}

export function serializeRuntimeSnapshot(runtime, {
  now = Date.now,
  maxTracks = RUNTIME_SNAPSHOT_MAX_TRACKS,
} = {}) {
  if (!runtime || typeof runtime !== 'object') return null;
  if (!Array.isArray(runtime.queue) || runtime.queue.length === 0) return null;
  const limit = Number.isInteger(maxTracks) && maxTracks > 0 ? maxTracks : RUNTIME_SNAPSHOT_MAX_TRACKS;

  const rawQueue = runtime.queue;
  const rawIndex = Number.isFinite(runtime.index) ? Math.trunc(runtime.index) : 0;
  const clampedIndex = Math.max(0, Math.min(rawIndex, rawQueue.length - 1));
  const baseOffset = Number.isSafeInteger(runtime.queueOffset) && runtime.queueOffset >= 0
    ? runtime.queueOffset
    : 0;

  let start = 0;
  let end = rawQueue.length;
  if (rawQueue.length > limit) {
    start = Math.max(0, Math.min(clampedIndex, rawQueue.length - limit));
    end = start + limit;
  }

  const queue = [];
  for (let i = start; i < end; i += 1) {
    const clean = sanitizeTrack(rawQueue[i]);
    if (clean) queue.push(clean);
  }
  if (!queue.length) return null;

  const index = Math.max(0, Math.min(clampedIndex - start, queue.length - 1));
  const queueOffset = baseOffset + start;
  const currentTime = Number.isFinite(runtime.currentTime) ? Math.max(0, runtime.currentTime) : 0;
  const duration = Number.isFinite(runtime.duration) ? Math.max(0, runtime.duration) : 0;

  return {
    version: 1,
    savedAt: now(),
    queue,
    index,
    queueOffset,
    paused: Boolean(runtime.paused),
    trackEnded: Boolean(runtime.trackEnded),
    queueSource: typeof runtime.queueSource === 'string' && runtime.queueSource ? runtime.queueSource : null,
    currentTime,
    duration,
    lastSay: typeof runtime.lastSay === 'string' ? runtime.lastSay : '',
    lastReason: typeof runtime.lastReason === 'string' ? runtime.lastReason : '',
    queuedAt: typeof runtime.queuedAt === 'string' && runtime.queuedAt ? runtime.queuedAt : null,
    queuedSource: typeof runtime.queuedSource === 'string' ? runtime.queuedSource : '',
    activeAgent: sanitizeAgent(runtime.activeAgent),
  };
}

export function readRuntimeSnapshot(db, {
  now = Date.now,
  autoplayResumeMs = RUNTIME_AUTOPLAY_RESUME_MS,
  audioUrlTtlMs = RUNTIME_AUDIO_URL_TTL_MS,
} = {}) {
  if (!db || typeof db.getPref !== 'function') return null;
  let parsed;
  try {
    const raw = db.getPref(RUNTIME_SNAPSHOT_KEY);
    if (!raw) return null;
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.version !== 1 || !Array.isArray(parsed.queue) || parsed.queue.length === 0) return null;
  if (!parsed.queue.every(track => track && typeof track === 'object' && !Array.isArray(track))) return null;

  const savedAt = Number(parsed.savedAt);
  const ageMs = Number.isFinite(savedAt) && savedAt > 0 ? Math.max(0, now() - savedAt) : Infinity;
  const clearAudioUrl = ageMs > audioUrlTtlMs;

  const queue = parsed.queue.map(track => sanitizeTrack(track, { clearAudioUrl })).filter(Boolean);
  if (!queue.length) return null;

  const rawIndex = Number.isInteger(parsed.index) && parsed.index >= 0 ? parsed.index : 0;
  const index = Math.min(rawIndex, queue.length - 1);
  const queueOffset = Number.isSafeInteger(parsed.queueOffset) && parsed.queueOffset >= 0
    ? parsed.queueOffset
    : 0;
  const trackEnded = Boolean(parsed.trackEnded);
  const finished = trackEnded && index >= queue.length - 1;
  const paused = Boolean(parsed.paused) || finished || ageMs > autoplayResumeMs;

  return {
    queue,
    index,
    queueOffset,
    paused,
    trackEnded,
    queueSource: typeof parsed.queueSource === 'string' && parsed.queueSource ? parsed.queueSource : null,
    currentTime: Number.isFinite(parsed.currentTime) ? Math.max(0, parsed.currentTime) : 0,
    duration: Number.isFinite(parsed.duration) ? Math.max(0, parsed.duration) : 0,
    lastSay: typeof parsed.lastSay === 'string' ? parsed.lastSay : '',
    lastReason: typeof parsed.lastReason === 'string' ? parsed.lastReason : '',
    queuedAt: typeof parsed.queuedAt === 'string' && parsed.queuedAt ? parsed.queuedAt : null,
    queuedSource: typeof parsed.queuedSource === 'string' ? parsed.queuedSource : '',
    activeAgent: sanitizeAgent(parsed.activeAgent),
  };
}

export function createRuntimeSaver({
  db,
  now = Date.now,
  minIntervalMs = 5000,
  schedule = (fn, delay) => {
    const handle = setTimeout(fn, delay);
    handle?.unref?.();
    return handle;
  },
  cancel = handle => {
    if (handle != null) clearTimeout(handle);
  },
} = {}) {
  let lastWriteAt = 0;
  let lastStructSig = '';
  let pending = null;
  let timer = null;
  let ticket = 0;

  function clearTimer() {
    if (timer != null) {
      cancel(timer);
      timer = null;
    }
    ticket += 1;
  }

  function write(snapshot) {
    clearTimer();
    if (!snapshot || !db || typeof db.setPref !== 'function') return false;
    try {
      db.setPref(RUNTIME_SNAPSHOT_KEY, JSON.stringify(snapshot));
      lastWriteAt = now();
      lastStructSig = structuralSignature(snapshot);
      pending = null;
      return true;
    } catch (err) {
      console.warn('[runtime-store] save failed:', err?.message || err);
      return false;
    }
  }

  function flush() {
    clearTimer();
    if (!pending) return false;
    const snap = pending;
    pending = null;
    return write(snap);
  }

  function remember(runtime, { force = false } = {}) {
    if (!db || typeof db.setPref !== 'function') return null;
    const snapshot = serializeRuntimeSnapshot(runtime, { now });
    if (!snapshot) return null;

    const sig = structuralSignature(snapshot);
    const structChanged = sig !== lastStructSig;
    const elapsed = lastWriteAt === 0 ? minIntervalMs : now() - lastWriteAt;
    if (force || structChanged || elapsed >= minIntervalMs) {
      write(snapshot);
      return snapshot;
    }

    pending = snapshot;
    if (timer == null) {
      const token = ++ticket;
      timer = schedule(() => {
        if (token !== ticket) return;
        timer = null;
        flush();
      }, Math.max(0, minIntervalMs - elapsed));
    }
    return snapshot;
  }

  function stop() {
    clearTimer();
    pending = null;
  }

  return { remember, flush, stop };
}
