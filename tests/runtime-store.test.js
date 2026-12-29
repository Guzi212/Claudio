import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { WebSocket } from 'ws';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  RUNTIME_AUDIO_URL_TTL_MS,
  RUNTIME_AUTOPLAY_RESUME_MS,
  RUNTIME_SNAPSHOT_KEY,
  RUNTIME_SNAPSHOT_MAX_TRACKS,
  createRuntimeSaver,
  readRuntimeSnapshot,
  serializeRuntimeSnapshot,
} from '../server/runtime-store.js';
import { createApp } from '../server/app.js';
import { CONTINUE_POOL_KEY } from '../server/continue-pool.js';
import { mountPlaylistRoutes } from '../server/api/playlists.js';
import { applyControl, applyProgress } from '../server/playback-control.js';
import { applyRuntimePlayback } from '../server/queue-source.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

function makeMemDb() {
  const prefs = new Map();
  return {
    prefs,
    getPref: key => (prefs.has(key) ? prefs.get(key) : null),
    setPref: vi.fn((key, value) => prefs.set(key, String(value))),
    delPref: vi.fn(key => prefs.delete(key)),
  };
}

function fakeSong(title, artist = 'Max Richter') {
  return {
    provider: 'kugou',
    providerTrackId: `id-${title}`,
    kugouId: `hash-${title}`,
    title,
    artist,
    album: '专辑',
    duration: 240,
    cover: 'https://img.example/cover.jpg',
    upstreamUrl: `https://cdn.kugou.com/${encodeURIComponent(title)}.flac`,
    audioQuality: 'flac',
    score: 120,
  };
}

describe('runtime-store 单元测试', () => {
  it('往返保留播放队列、索引、偏移、进度与元数据，并过滤非白名单字段', () => {
    const db = makeMemDb();
    let clock = 1_700_000_000_000;
    const saver = createRuntimeSaver({ db, now: () => clock, minIntervalMs: 5000 });
    const runtime = {
      queue: [
        {
          title: '首曲', artist: 'A', kugouId: 'h1', audioUrl: '/api/proxy?u=1', audioQuality: 'flac',
          source: 'bot', queuedAt: '2026-12-29T12:00:00.000Z', cover: '/c.jpg', reason: '夜间',
          _extraInternal: { secret: true },
        },
        {
          title: '二曲', artist: 'B', kugouId: 'h2', audioUrl: '/api/proxy?u=2', audioQuality: '320',
          source: 'continue-pool',
        },
      ],
      index: 1,
      queueOffset: 5,
      paused: false,
      trackEnded: false,
      queueSource: 'bot',
      currentTime: 87.5,
      duration: 240,
      lastSay: '已为你续播',
      lastReason: '夜间·无词器乐',
      queuedAt: '2026-12-29T12:00:00.000Z',
      queuedSource: 'claudio-dj',
      activeAgent: { id: 'ai-claudio', name: 'Claudio主持人', updatedAt: '2026-12-29T12:00:00.000Z' },
    };
    saver.remember(runtime, { force: true });
    expect(db.setPref).toHaveBeenCalledTimes(1);

    clock += 60_000; // 1 分钟后重启（<= 15 分钟）
    const restored = readRuntimeSnapshot(db, { now: () => clock });
    expect(restored).toMatchObject({
      index: 1,
      queueOffset: 5,
      paused: false,
      trackEnded: false,
      queueSource: 'bot',
      currentTime: 87.5,
      duration: 240,
      lastSay: '已为你续播',
      lastReason: '夜间·无词器乐',
      queuedAt: '2026-12-29T12:00:00.000Z',
      queuedSource: 'claudio-dj',
      activeAgent: { id: 'ai-claudio', name: 'Claudio主持人', updatedAt: '2026-12-29T12:00:00.000Z' },
    });
    expect(restored.queue).toHaveLength(2);
    expect(restored.queue[0]).not.toHaveProperty('_extraInternal');
    expect(restored.queue[0].audioUrl).toBe('/api/proxy?u=1');
  });

  it('超过 200 首时以当前 index 为锚点裁剪并保持 index + queueOffset 绝对位置不变', () => {
    const queue = Array.from({ length: 260 }, (_, i) => ({ title: `曲${i}`, kugouId: `h${i}` }));
    for (const [idx, expectedStart] of [[10, 10], [210, 60], [259, 60]]) {
      const snap = serializeRuntimeSnapshot({ queue, index: idx, queueOffset: 7 }, { now: () => 1_000 });
      expect(snap.queue).toHaveLength(RUNTIME_SNAPSHOT_MAX_TRACKS);
      expect(snap.index + snap.queueOffset).toBe(idx + 7);
      expect(snap.queueOffset).toBe(7 + expectedStart);
      expect(snap.queue[snap.index].kugouId).toBe(`h${idx}`);
    }
  });

  it('超过 15 分钟恢复为暂停态，超过 30 分钟清空非 TTS 可解析直链，队尾已结束也保持暂停', () => {
    const db = makeMemDb();
    const t0 = 1_700_000_000_000;
    const saver = createRuntimeSaver({ db, now: () => t0 });
    saver.remember({
      queue: [
        { title: 'TTS', isTts: true, audioUrl: '/tts/say.mp3' },
        { title: '歌曲', kugouId: 'h1', audioUrl: '/api/proxy?u=old' },
      ],
      index: 1,
      queueOffset: 0,
      paused: false,
      trackEnded: false,
      currentTime: 30,
    }, { force: true });

    const within15m = readRuntimeSnapshot(db, { now: () => t0 + RUNTIME_AUTOPLAY_RESUME_MS });
    expect(within15m.paused).toBe(false);
    expect(within15m.queue[1].audioUrl).toBe('/api/proxy?u=old');

    const over15m = readRuntimeSnapshot(db, { now: () => t0 + RUNTIME_AUTOPLAY_RESUME_MS + 1 });
    expect(over15m.paused).toBe(true);
    expect(over15m.queue[1].audioUrl).toBe('/api/proxy?u=old');

    const over30m = readRuntimeSnapshot(db, { now: () => t0 + RUNTIME_AUDIO_URL_TTL_MS + 1 });
    expect(over30m.paused).toBe(true);
    expect(over30m.queue[0].audioUrl).toBe('/tts/say.mp3');
    expect(over30m.queue[1].audioUrl).toBeNull();

    // 队尾已自然结束 → 恢复时 paused 必须为 true
    saver.remember({
      queue: [{ title: '尾曲', kugouId: 'h-end', audioUrl: '/api/proxy?u=end' }],
      index: 0,
      queueOffset: 0,
      paused: false,
      trackEnded: true,
    }, { force: true });
    expect(readRuntimeSnapshot(db, { now: () => t0 + 1000 }).paused).toBe(true);
  });

  it('损坏、空队列、错版本快照返回 null，且空队列不会覆盖已有有效快照', () => {
    const db = makeMemDb();
    for (const bad of ['{', '{}', '{"version":2,"queue":[{"title":"A"}]}', '{"version":1,"queue":[]}', '{"version":1,"queue":[null]}']) {
      db.prefs.set(RUNTIME_SNAPSHOT_KEY, bad);
      expect(readRuntimeSnapshot(db)).toBeNull();
    }
    const saver = createRuntimeSaver({ db, now: () => 1_700_000_000_000 });
    saver.remember({ queue: [{ title: '有效' }], index: 0, paused: false }, { force: true });
    expect(db.setPref).toHaveBeenCalledTimes(1);
    expect(saver.remember({ queue: [], index: 0, paused: true }, { force: true })).toBeNull();
    expect(db.setPref).toHaveBeenCalledTimes(1);
    expect(readRuntimeSnapshot(db, { now: () => 1_700_000_001_000 }).queue[0].title).toBe('有效');
  });

  it('createRuntimeSaver 对纯进度更新节流，结构变更或 force 立即写，stop 取消挂起定时器', () => {
    const db = makeMemDb();
    let clock = 1_700_000_000_000;
    const scheduled = [];
    const cancelled = [];
    const saver = createRuntimeSaver({
      db,
      now: () => clock,
      minIntervalMs: 5000,
      schedule: (fn, delay) => {
        const handle = { fn, delay };
        scheduled.push(handle);
        return handle;
      },
      cancel: handle => cancelled.push(handle),
    });

    const rt = { queue: [{ title: 'A', kugouId: 'h1' }], index: 0, paused: false, currentTime: 1 };
    saver.remember(rt);
    expect(db.setPref).toHaveBeenCalledTimes(1);

    clock += 1000;
    rt.currentTime = 2;
    saver.remember(rt);
    expect(db.setPref).toHaveBeenCalledTimes(1);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].delay).toBe(4000);

    // 暂停态变化属结构变更 → 立即写并取消挂起定时器
    rt.paused = true;
    saver.remember(rt);
    expect(db.setPref).toHaveBeenCalledTimes(2);
    expect(cancelled).toHaveLength(1);

    // 再次挂起后 stop() → 不再写入
    clock += 1000;
    rt.currentTime = 3;
    saver.remember(rt);
    expect(scheduled).toHaveLength(2);
    saver.stop();
    scheduled[1].fn();
    expect(db.setPref).toHaveBeenCalledTimes(2);
  });
});

function openSqliteTestDb(dbPath) {
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA busy_timeout = 5000');
  raw.exec('CREATE TABLE IF NOT EXISTS prefs (key TEXT PRIMARY KEY, value TEXT)');
  const getPrefStmt = raw.prepare('SELECT value FROM prefs WHERE key = ?');
  const setPrefStmt = raw.prepare(
    'INSERT INTO prefs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  );
  const delPrefStmt = raw.prepare('DELETE FROM prefs WHERE key = ?');
  return {
    raw,
    getPref: key => {
      const row = getPrefStmt.get(key);
      return row ? row.value : null;
    },
    setPref: (key, value) => setPrefStmt.run(key, value == null ? null : String(value)),
    delPref: key => delPrefStmt.run(key),
    addPlay: vi.fn(),
    addFeedback: vi.fn(() => 1),
    addVolumeObservation: vi.fn(),
    close: () => raw.close(),
  };
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    const waiters = [];
    ws.on('message', raw => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w.pred(msg)) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(msg);
        }
      }
    });
    const waitFor = (pred, timeoutMs = 3000) => {
      const hit = messages.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex(w => w.resolve === res);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error(`Timed out waiting for WS message (seen: ${messages.map(m => m.type).join(', ')})`));
        }, timeoutMs);
        waiters.push({ pred, resolve: res, timer });
      });
    };
    const send = obj => ws.send(JSON.stringify(obj));
    const close = () => new Promise(res => {
      if (ws.readyState === WebSocket.CLOSED) { res(); return; }
      ws.once('close', () => res());
      ws.close();
    });
    ws.once('open', () => resolve({ ws, messages, waitFor, send, close }));
    ws.once('error', reject);
  });
}

function makeFakeClassList() {
  const set = new Set();
  return {
    add: (...names) => names.forEach(n => set.add(n)),
    remove: (...names) => names.forEach(n => set.delete(n)),
    toggle: (name, force) => {
      if (force === undefined) {
        if (set.has(name)) { set.delete(name); return false; }
        set.add(name);
        return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return Boolean(force);
    },
    contains: name => set.has(name),
  };
}

function makeFakeElement(tag = 'DIV', id = '') {
  const listeners = new Map();
  const attrs = new Map();
  return {
    tagName: tag.toUpperCase(),
    id,
    hidden: false,
    disabled: false,
    textContent: '',
    value: '',
    innerHTML: '',
    dataset: {},
    classList: makeFakeClassList(),
    style: { setProperty: vi.fn() },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event.type) || [])]) fn(event);
      return true;
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    querySelectorAll: () => [],
    closest: () => null,
    append: () => {},
  };
}

function makeFakeAudio() {
  const el = makeFakeElement('AUDIO', 'audio');
  let _src = '';
  el.loop = false;
  el.muted = false;
  el.volume = 0.3;
  el.paused = true;
  el.ended = false;
  el.currentTime = 0;
  el.duration = 240;
  el.readyState = 4;
  Object.defineProperty(el, 'src', {
    get: () => _src,
    set: v => {
      _src = v ? String(v) : '';
      if (_src) el.setAttribute('src', _src);
      else el.removeAttribute('src');
      el.ended = false;
    },
  });
  const origRemoveAttr = el.removeAttribute.bind(el);
  el.removeAttribute = k => {
    if (k === 'src') _src = '';
    origRemoveAttr(k);
  };
  el.load = vi.fn();
  el.play = vi.fn(() => {
    el.paused = false;
    el.ended = false;
    el.dispatchEvent({ type: 'play', target: el });
    return Promise.resolve();
  });
  el.pause = vi.fn(() => {
    el.paused = true;
    el.dispatchEvent({ type: 'pause', target: el });
  });
  return el;
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

async function waitUntil(pred, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

async function mountDesktopPlayerHarness(fetchHandler) {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    fetch: globalThis.fetch,
    sessionStorage: globalThis.sessionStorage,
    localStorage: globalThis.localStorage,
    Element: globalThis.Element,
    clientId: globalThis.__claudioClientId,
  };
  delete globalThis.__claudioClientId;

  const audio = makeFakeAudio();
  const elements = new Map([
    ['audio', audio],
    ['now-playing', makeFakeElement('DIV', 'now-playing')],
    ['np-title', makeFakeElement('DIV', 'np-title')],
    ['np-artist', makeFakeElement('DIV', 'np-artist')],
    ['queue-list', makeFakeElement('UL', 'queue-list')],
    ['queue-count', makeFakeElement('SPAN', 'queue-count')],
    ['host-line', makeFakeElement('P', 'host-line')],
    ['console-dialog-text', makeFakeElement('DIV', 'console-dialog-text')],
    ['boot-overlay', makeFakeElement('DIV', 'boot-overlay')],
    ['boot-btn', makeFakeElement('BUTTON', 'boot-btn')],
  ]);
  const winListeners = new Map();
  const docListeners = new Map();
  const loc = {
    protocol: 'http:',
    hostname: '127.0.0.1',
    host: '127.0.0.1:8080',
    origin: 'http://127.0.0.1:8080',
    href: 'http://127.0.0.1:8080/',
    search: '',
  };
  const fakeWindow = {
    location: loc,
    claudioDesktop: { isDesktop: true },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/45' },
    innerWidth: 1280,
    matchMedia: () => ({ matches: false }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(winListeners.get(event.type) || [])]) fn(event);
      return true;
    },
  };
  const fakeDocument = {
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    body: { classList: makeFakeClassList() },
    getElementById: id => elements.get(id) || null,
    querySelector: sel => (sel.startsWith('#') ? elements.get(sel.slice(1)) || null : null),
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  const sStore = new Map();
  const lStore = new Map();
  const storageObj = store => ({
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  });

  const wrappedFetch = vi.fn(async (url, init = {}) => {
    const custom = await fetchHandler(String(url), init);
    if (custom !== undefined) return custom;
    if (String(url).startsWith('/api/settings') || String(url).startsWith('/api/memory/brief')) {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDocument });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: loc });
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: wrappedFetch });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storageObj(sStore) });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storageObj(lStore) });
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: class FakeElement {} });

  vi.resetModules();
  const clientMod = await import('../pwa/client-id.js');
  const playerMod = await import('../pwa/views/player.js');
  playerMod.initPlayer();
  await flushMicrotasks();

  return {
    audio,
    elements,
    clientId: clientMod.getClientId(),
    player: playerMod,
    cleanup() {
      const restore = (key, val) => {
        if (val === undefined) delete globalThis[key];
        else Object.defineProperty(globalThis, key, { configurable: true, value: val });
      };
      restore('window', saved.window);
      restore('document', saved.document);
      restore('location', saved.location);
      restore('fetch', saved.fetch);
      restore('sessionStorage', saved.sessionStorage);
      restore('localStorage', saved.localStorage);
      restore('Element', saved.Element);
      if (saved.clientId === undefined) delete globalThis.__claudioClientId;
      else globalThis.__claudioClientId = saved.clientId;
    },
  };
}

describe('服务端重启快照恢复与桌面端空队列自动续播 E2E', () => {
  const cleanups = [];
  const tmpDirs = [];

  afterEach(async () => {
    while (cleanups.length) {
      try { await cleanups.pop()(); } catch { /* ignore */ }
    }
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    while (tmpDirs.length) {
      try { fs.rmSync(tmpDirs.pop(), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  async function startServer(rootDir, dbPath, extra = {}) {
    const db = openSqliteTestDb(dbPath);
    const instance = createApp({
      db,
      rootDir,
      resolveTrack: vi.fn(async want => fakeSong(want.title, want.artist || 'Max Richter')),
      synthesize: vi.fn(async () => null),
      wsPingIntervalMs: 60_000,
      ...extra,
    });
    await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
    const port = instance.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/stream`;
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      instance.flushRuntime?.();
      instance.stopBackground();
      for (const ws of instance.wss.clients) {
        try { ws.terminate(); } catch { /* ignore */ }
      }
      await new Promise(res => instance.wss.close(() => res()));
      await new Promise(res => instance.server.close(() => res()));
      try { db.close(); } catch { /* ignore */ }
    };
    cleanups.push(stop);
    return { ...instance, db, baseUrl, wsUrl, stop };
  }

  it('推歌并播到第 2 首后重启服务：队列/索引/进度无损恢复，桌面重连不中断播放，队尾仍循环续播', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-rt-restart-'));
    tmpDirs.push(dir);
    const dbPath = path.join(dir, 'state.db');
    const realFetch = globalThis.fetch;

    const srv1 = await startServer(dir, dbPath);
    const eqRes = await realFetch(`${srv1.baseUrl}/api/queue/external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'replace',
        tracks: [{ title: '曲1' }, { title: '曲2' }],
      }),
    });
    expect(eqRes.status).toBe(200);
    const poolRes = await realFetch(`${srv1.baseUrl}/api/continue-pool`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '夜间池',
        loop: true,
        shuffle: false,
        batchSize: 2,
        tracks: [{ title: '池A' }, { title: '池B' }],
      }),
    });
    expect(poolRes.status).toBe(200);

    const ws1 = await connectWs(srv1.wsUrl);
    cleanups.push(() => ws1.close());
    await ws1.waitFor(m => m.type === 'hello');
    ws1.send({ type: 'identify', clientId: 'desk-1', kind: 'electron' });
    await ws1.waitFor(m => m.type === 'leader' && m.leader?.clientId === 'desk-1');
    const progressDone = ws1.waitFor(m => m.type === 'progress' && m.currentTime === 87);
    ws1.send({ type: 'progress', index: 1, queueOffset: 0, currentTime: 87, duration: 240, paused: false, clientId: 'desk-1' });
    await progressDone;
    await ws1.close();
    await srv1.stop();

    // 重启新实例并接入桌面端 harness
    const srv2 = await startServer(dir, dbPath);
    const status = await realFetch(`${srv2.baseUrl}/api/status`).then(r => r.json());
    expect(status).toMatchObject({
      index: 1,
      queueOffset: 0,
      currentTime: 87,
      paused: false,
      continuePool: { active: true, size: 2 },
    });
    expect(status.queue.map(t => t.title)).toEqual(['曲1', '曲2']);

    const ws2 = await connectWs(srv2.wsUrl);
    cleanups.push(() => ws2.close());
    const hello2 = await ws2.waitFor(m => m.type === 'hello');
    expect(hello2.runtime.index).toBe(1);
    expect(hello2.runtime.currentTime).toBe(87);

    // 桌面端已在播第 2 首，重连收到 /api/now（模拟 audioUrl 被 TTL 置空）也不 pause / 不重载 src
    let firstNow = true;
    const h = await mountDesktopPlayerHarness(async (url, init = {}) => {
      if (url === '/api/now') {
        const res = await realFetch(`${srv2.baseUrl}/api/now`);
        const json = await res.json();
        if (!firstNow && json.queue?.[1]) json.queue[1].audioUrl = null;
        firstNow = false;
        return { ok: true, status: 200, json: async () => json };
      }
      if (url === '/api/runtime/state') {
        return realFetch(`${srv2.baseUrl}/api/runtime/state`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: init.body,
        });
      }
      return undefined;
    });
    cleanups.push(h.cleanup);
    await waitUntil(() => !h.audio.paused && h.elements.get('np-title').textContent === '曲2');
    const initialSrc = h.audio.src;
    const pauseCallsBefore = h.audio.pause.mock.calls.length;
    const playCallsBefore = h.audio.play.mock.calls.length;

    await h.player.syncFromServer({ silent: true, keepOverlay: true });
    expect(h.audio.src).toBe(initialSrc);
    expect(h.audio.pause.mock.calls.length).toBe(pauseCallsBefore);
    expect(h.audio.play.mock.calls.length).toBe(playCallsBefore);

    // 队尾自然结束 → 续上 [池A, 池B] 且 loop=true 仍活跃
    const endStateRes = await realFetch(`${srv2.baseUrl}/api/runtime/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index: 1, queueOffset: 0, paused: true, ended: true, clientId: 'desk-1' }),
    }).then(r => r.json());
    expect(endStateRes.continued).toBe(true);
    const afterEnd = await realFetch(`${srv2.baseUrl}/api/status`).then(r => r.json());
    expect(afterEnd.queue.slice(2).map(t => t.title)).toEqual(['池A', '池B']);
    expect(afterEnd.index).toBe(2);
    expect(afterEnd.paused).toBe(false);
    expect(afterEnd.continuePool).toMatchObject({ active: true, cursor: 0, continuedCount: 2 });
  });

  it('无快照冷重启（queue=[] + continuePool.active）：桌面端重连不停死，自动拉起续播恢复播放', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-rt-cold-'));
    tmpDirs.push(dir);
    const dbPath = path.join(dir, 'state.db');
    const realFetch = globalThis.fetch;

    // 只预埋活跃续播池，不留 runtime_snapshot，模拟旧版重启后的空队列现场
    const seedDb = openSqliteTestDb(dbPath);
    seedDb.setPref(CONTINUE_POOL_KEY, JSON.stringify({
      name: '冷重启续播池',
      source: 'claudio-dj',
      shuffle: false,
      loop: true,
      batchSize: 2,
      cursor: 0,
      setAt: '2026-12-29T12:00:00.000Z',
      lastContinuedAt: null,
      continuedCount: 0,
      tracks: [
        { title: '复播A', artist: 'A', kugouId: 'hash-ra', cover: '' },
        { title: '复播B', artist: 'B', kugouId: 'hash-rb', cover: '' },
      ],
    }));
    seedDb.close();

    const srv = await startServer(dir, dbPath);
    const initialStatus = await realFetch(`${srv.baseUrl}/api/status`).then(r => r.json());
    expect(initialStatus.queue).toEqual([]);
    expect(initialStatus.continuePool.active).toBe(true);

    let wsClient = null;
    const h = await mountDesktopPlayerHarness(async (url, init = {}) => {
      if (url === '/api/now') {
        return realFetch(`${srv.baseUrl}/api/now`);
      }
      if (url === '/api/runtime/state') {
        return realFetch(`${srv.baseUrl}/api/runtime/state`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: init.body,
        });
      }
      if (url.startsWith('/api/kugou/track-url') || url.startsWith('/api/music/track-url')) {
        const parsed = new URL(`http://127.0.0.1:8080${url}`);
        const hash = parsed.searchParams.get('hash') || 'x';
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, url: `/api/proxy?u=${encodeURIComponent(hash)}.flac`, audioQuality: 'flac' }),
        };
      }
      return undefined;
    });
    cleanups.push(h.cleanup);

    // 先让桌面端处于正在播放状态，并标记续播池活跃
    h.player.applyRuntime({
      queue: [{ title: '重连前曲目', artist: 'Max', kugouId: 'hash-prev', audioUrl: '/api/proxy?u=prev.flac' }],
      index: 0,
      queueOffset: 0,
      paused: false,
      continuePool: initialStatus.continuePool,
    });
    await waitUntil(() => !h.audio.paused);

    wsClient = await connectWs(srv.wsUrl);
    cleanups.push(() => wsClient.close());
    const hello = await wsClient.waitFor(m => m.type === 'hello');
    expect(hello.runtime.queue).toEqual([]);
    wsClient.send({ type: 'identify', clientId: h.clientId, kind: 'electron' });
    await wsClient.waitFor(m => m.type === 'leader' && m.leader?.clientId === h.clientId);

    // 监听服务端续播后广播出的新 state（不带 origin）
    const continuedEvtPromise = wsClient.waitFor(m => m.type === 'state' && Array.isArray(m.runtime?.queue) && m.runtime.queue.length > 0 && !m.origin);
    const pauseCountBefore = h.audio.pause.mock.calls.length;

    // 模拟 WS 重连收到空队列 hello → 桌面端不得 pause，自动触发续播并切换到复播A
    h.player.applyRuntime(hello.runtime);
    const continuedEvt = await continuedEvtPromise;
    expect(continuedEvt.runtime.queue.map(t => t.title)).toEqual(['复播A', '复播B']);
    expect(continuedEvt.runtime.paused).toBe(false);
    expect(h.audio.pause.mock.calls.length).toBe(pauseCountBefore);

    h.player.applyRuntime(continuedEvt.runtime, { origin: continuedEvt.origin });
    await waitUntil(() => h.elements.get('np-title').textContent === '复播A' && h.audio.src.includes('hash-ra') && !h.audio.paused);
    expect(h.audio.src).toContain('hash-ra');
  });

  it('换曲 replace 后首个 progress 抵达前重启：新曲进度和时长归零；同曲 append 与 pause 保留原位置', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-rt-replace-reset-'));
    tmpDirs.push(dir);
    const dbPath = path.join(dir, 'state.db');
    const realFetch = globalThis.fetch;

    const srv1 = await startServer(dir, dbPath);
    await realFetch(`${srv1.baseUrl}/api/queue/external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'replace',
        tracks: [{ title: '曲1' }, { title: '曲2' }],
      }),
    });

    const ws1 = await connectWs(srv1.wsUrl);
    cleanups.push(() => ws1.close());
    await ws1.waitFor(m => m.type === 'hello');
    ws1.send({ type: 'identify', clientId: 'desk-r1', kind: 'electron' });
    await ws1.waitFor(m => m.type === 'leader' && m.leader?.clientId === 'desk-r1');

    // 第 2 首播放至 87s / 240s
    const p1 = ws1.waitFor(m => m.type === 'progress' && m.currentTime === 87);
    ws1.send({ type: 'progress', index: 1, queueOffset: 0, currentTime: 87, duration: 240, paused: false, clientId: 'desk-r1' });
    await p1;

    // 立即 replace 换为单首 NewTrack，新曲尚未上报 progress 就重启服务
    const repRes = await realFetch(`${srv1.baseUrl}/api/queue/external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'replace',
        tracks: [{ title: 'NewTrack' }],
      }),
    });
    expect(repRes.status).toBe(200);
    await ws1.close();
    await srv1.stop();

    const srv2 = await startServer(dir, dbPath);
    const statusAfterReplace = await realFetch(`${srv2.baseUrl}/api/status`).then(r => r.json());
    expect(statusAfterReplace).toMatchObject({
      index: 0,
      currentTime: 0,
      duration: 0,
      paused: false,
      nowPlaying: { title: 'NewTrack' },
    });
    const ws2 = await connectWs(srv2.wsUrl);
    cleanups.push(() => ws2.close());
    const hello2 = await ws2.waitFor(m => m.type === 'hello');
    expect(hello2.runtime).toMatchObject({
      index: 0,
      currentTime: 0,
      duration: 0,
      paused: false,
    });

    // 同曲 NewTrack 上报 42s / 195s 后 append 并 pause，重启后必须保留位置
    ws2.send({ type: 'identify', clientId: 'desk-r2', kind: 'electron' });
    await ws2.waitFor(m => m.type === 'leader' && m.leader?.clientId === 'desk-r2');
    const p2 = ws2.waitFor(m => m.type === 'progress' && m.currentTime === 42);
    ws2.send({ type: 'progress', index: 0, queueOffset: 0, currentTime: 42, duration: 195, paused: false, clientId: 'desk-r2' });
    await p2;

    const appRes = await realFetch(`${srv2.baseUrl}/api/queue/external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'append',
        tracks: [{ title: 'AppendTrack' }],
      }),
    });
    expect(appRes.status).toBe(200);
    const pauseRes = await realFetch(`${srv2.baseUrl}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'pause' }),
    });
    expect(pauseRes.status).toBe(200);
    await ws2.close();
    await srv2.stop();

    const srv3 = await startServer(dir, dbPath);
    const statusAfterPause = await realFetch(`${srv3.baseUrl}/api/status`).then(r => r.json());
    expect(statusAfterPause).toMatchObject({
      index: 0,
      currentTime: 42,
      duration: 195,
      paused: true,
      nowPlaying: { title: 'NewTrack' },
    });
    expect(statusAfterPause.queue.map(t => t.title)).toEqual(['NewTrack', 'AppendTrack']);

    // 经 HTTP state 切换索引清零旧进度，同索引 pause 保留进度；advance 切换索引同样清零
    const stateSameIdx = await realFetch(`${srv3.baseUrl}/api/runtime/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index: 0, queueOffset: 0, paused: true, ended: false }),
    }).then(r => r.json());
    expect(stateSameIdx.ok).toBe(true);
    expect(await realFetch(`${srv3.baseUrl}/api/status`).then(r => r.json())).toMatchObject({
      index: 0,
      currentTime: 42,
      duration: 195,
    });

    await realFetch(`${srv3.baseUrl}/api/runtime/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ index: 1, queueOffset: 0, paused: false, ended: false }),
    });
    expect(await realFetch(`${srv3.baseUrl}/api/status`).then(r => r.json())).toMatchObject({
      index: 1,
      currentTime: 0,
      duration: 0,
    });
  });

  it('playlists/play、music/play、applyRuntimePlayback、applyControl 与 applyProgress 切曲归零且同曲保留', async () => {
    const routes = {};
    const app = {
      get: (p, h) => { routes[`GET ${p}`] = h; },
      post: (p, h) => { routes[`POST ${p}`] = h; },
    };
    const runtime = {
      queue: [{ title: '旧曲', artist: 'A', kugouId: 'old-1' }],
      index: 0,
      queueOffset: 0,
      paused: false,
      trackEnded: false,
      currentTime: 66,
      duration: 210,
    };
    const onRuntimeChange = vi.fn();
    mountPlaylistRoutes(app, {
      runtime,
      db: { addPlay: vi.fn() },
      broadcast: vi.fn(),
      onRuntimeChange,
      fetchUserPlaylistTracks: vi.fn(async () => ({
        tracks: [{ title: '歌单首曲', artist: 'P', hash: 'pl-1' }, { title: '歌单二曲', artist: 'P', hash: 'pl-2' }],
      })),
    });
    const call = async (key, body) => {
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(val) { this.body = val; return this; },
      };
      await routes[key]({ body }, res);
      return res;
    };

    // 1. 歌单整单替换清零
    await call('POST /api/kugou/playlists/play', { playlist: { listid: '12', name: '测试单' } });
    expect(runtime).toMatchObject({ index: 0, currentTime: 0, duration: 0 });

    // 2. 单曲非空 append 保留当前曲进度与时长
    runtime.currentTime = 33;
    runtime.duration = 180;
    await call('POST /api/music/play', { mode: 'append', track: { hash: 'ap-1', title: '追加曲' } });
    expect(runtime).toMatchObject({ index: 0, currentTime: 33, duration: 180 });

    // 3. 单曲 replace 清零；空队列 append 清零
    await call('POST /api/music/play', { mode: 'replace', track: { hash: 'rep-1', title: '替换曲' } });
    expect(runtime).toMatchObject({ index: 0, currentTime: 0, duration: 0 });
    runtime.queue = [];
    runtime.currentTime = 55;
    runtime.duration = 200;
    await call('POST /api/music/play', { mode: 'append', track: { hash: 'em-1', title: '空队首曲' } });
    expect(runtime).toMatchObject({ index: 0, currentTime: 0, duration: 0 });

    // 4. applyRuntimePlayback 仅在 index 变化时清零
    runtime.queue = [{ title: 'A' }, { title: 'B' }];
    runtime.index = 0;
    runtime.currentTime = 40;
    runtime.duration = 200;
    applyRuntimePlayback(runtime, { index: 0, paused: true, ended: false });
    expect(runtime).toMatchObject({ index: 0, currentTime: 40, duration: 200 });
    applyRuntimePlayback(runtime, { index: 1, paused: false, ended: false });
    expect(runtime).toMatchObject({ index: 1, currentTime: 0, duration: 0 });

    // 5. applyControl next/prev/jump 与队尾重播 restartFromStart 归零 duration
    runtime.currentTime = 50;
    runtime.duration = 200;
    applyControl(runtime, { command: 'prev' });
    expect(runtime).toMatchObject({ index: 0, currentTime: 0, duration: 0 });
    runtime.currentTime = 50;
    runtime.duration = 200;
    applyControl(runtime, { command: 'next' });
    expect(runtime).toMatchObject({ index: 1, currentTime: 0, duration: 0 });
    runtime.currentTime = 50;
    runtime.duration = 200;
    applyControl(runtime, { command: 'jump', value: 0 });
    expect(runtime).toMatchObject({ index: 0, currentTime: 0, duration: 0 });
    runtime.index = 1;
    runtime.trackEnded = true;
    runtime.currentTime = 180;
    runtime.duration = 200;
    applyControl(runtime, { command: 'play' });
    expect(runtime).toMatchObject({ index: 0, currentTime: 0, duration: 0 });

    // 6. applyProgress 切换 index 时若未带 currentTime/duration 则归零，携带则采用新值
    runtime.index = 0;
    runtime.currentTime = 90;
    runtime.duration = 240;
    applyProgress(runtime, { index: 1 });
    expect(runtime).toMatchObject({ index: 1, currentTime: 0, duration: 0 });
    applyProgress(runtime, { index: 0, currentTime: 12, duration: 150 });
    expect(runtime).toMatchObject({ index: 0, currentTime: 12, duration: 150 });
  });
});
