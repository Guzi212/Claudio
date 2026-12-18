import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { WebSocket } from 'ws';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');
import { createApp } from '../server/app.js';
import { createClientInbox } from '../server/client-inbox.js';
import {
  CONTINUE_POOL_KEY,
  continueFromPool,
  takeContinueBatchForClient,
} from '../server/continue-pool.js';
import {
  MAX_CONSECUTIVE_AUTO_FAILURES,
  collectExcludeTrackIds,
  findLoopStartIndex,
  parseToggleControlValue,
  planTrackFailure,
  trimStandaloneQueue,
} from '../pwa/playback-recovery.js';

function fakeSong(title, artist = '周杰伦') {
  return {
    provider: 'kugou',
    providerTrackId: `id-${title}`,
    kugouId: `hash-${title}`,
    title,
    artist,
    album: '专辑',
    duration: 210,
    cover: 'https://img.example/cover.jpg',
    upstreamUrl: `https://cdn.kugou.com/${encodeURIComponent(title)}.mp3`,
    audioQuality: '128',
    score: 120,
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

    function waitFor(pred, timeoutMs = 2000) {
      const existing = messages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex(w => w.resolve === res);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error(`Timed out waiting for WS message (seen: ${messages.map(m => m.type).join(', ')})`));
        }, timeoutMs);
        waiters.push({ pred, resolve: res, timer });
      });
    }

    function send(obj) {
      ws.send(JSON.stringify(obj));
    }

    function close() {
      return new Promise(res => {
        if (ws.readyState === WebSocket.CLOSED) { res(); return; }
        ws.once('close', () => res());
        ws.close();
      });
    }

    ws.once('open', () => resolve({ ws, messages, waitFor, send, close }));
    ws.once('error', reject);
  });
}

describe('后端手机独立端续播隔离与专属池单元测试', () => {
  it('按 clientId 从全局续播池拉取不重复曲目，不改写桌面 runtime、全局池游标或 prefs', () => {
    const prefs = new Map();
    const db = {
      getPref: key => prefs.get(key) ?? null,
      setPref: vi.fn((key, value) => prefs.set(key, String(value))),
      delPref: vi.fn(key => prefs.delete(key)),
    };
    const runtime = {
      queue: [{ title: '电脑主歌', artist: 'PC', kugouId: 'pc-1' }],
      index: 0,
      queueOffset: 0,
      paused: false,
      trackEnded: false,
      currentTime: 42,
      duration: 240,
      continuePool: {
        name: '全局池',
        source: 'claudio-dj',
        shuffle: false,
        loop: true,
        batchSize: 2,
        cursor: 0,
        setAt: '2026-12-09T07:00:00.000Z',
        lastContinuedAt: null,
        continuedCount: 0,
        tracks: [
          { title: '池1', artist: 'A', kugouId: 'h-1', cover: '' },
          { title: '池2', artist: 'B', kugouId: 'h-2', cover: '' },
          { title: '池3', artist: 'C', kugouId: 'h-3', cover: '' },
          { title: '池4', artist: 'D', kugouId: 'h-4', cover: '' },
        ],
      },
    };
    const beforeQueue = structuredClone(runtime.queue);
    const beforePool = structuredClone(runtime.continuePool);

    // 手机 A 队列里已有 h-1，应跳过 h-1 拿到 [池2, 池3]
    const rA1 = takeContinueBatchForClient(runtime, 'phone-A', {
      excludeIds: ['h-1'],
      currentTrackId: 'h-1',
    });
    expect(rA1.continued).toBe(true);
    expect(rA1.tracks.map(t => t.kugouId)).toEqual(['h-2', 'h-3']);
    expect(rA1.tracks[0]).toMatchObject({ audioUrl: null, source: 'continue-pool' });

    // 桌面端全局状态与全局续播池零污染
    expect(runtime.queue).toEqual(beforeQueue);
    expect(runtime.index).toBe(0);
    expect(runtime.currentTime).toBe(42);
    expect(runtime.continuePool).toEqual(beforePool);
    expect(db.setPref).not.toHaveBeenCalled();

    // 手机 B 拥有独立游标，从头拿到 [池1, 池2]
    const rB1 = takeContinueBatchForClient(runtime, 'phone-B', { excludeIds: [] });
    expect(rB1.continued).toBe(true);
    expect(rB1.tracks.map(t => t.kugouId)).toEqual(['h-1', 'h-2']);

    // 桌面端自己触发一次全局 continueFromPool 后，手机 A 游标不被重置，继续拿 池4
    runtime.trackEnded = true;
    expect(continueFromPool(runtime, { db })).toBe(true);
    expect(runtime.continuePool.cursor).toBe(2);
    const rA2 = takeContinueBatchForClient(runtime, 'phone-A', {
      excludeIds: ['h-1', 'h-2', 'h-3'],
      currentTrackId: 'h-3',
    });
    expect(rA2.continued).toBe(true);
    expect(rA2.tracks.map(t => t.kugouId)).toEqual(['h-4']);
  });

  it('池内全部曲目都播过时：loop=true 开启新一轮且避免首尾连放同一首；loop=false 返回 pool_exhausted', () => {
    const runtime = {
      queue: [],
      index: 0,
      continuePool: {
        name: '小池',
        source: 'claudio-dj',
        shuffle: false,
        loop: true,
        batchSize: 5,
        cursor: 0,
        setAt: '2026-12-09T07:05:00.000Z',
        lastContinuedAt: null,
        continuedCount: 0,
        tracks: [
          { title: '甲', artist: 'A', kugouId: 'id-a', cover: '' },
          { title: '乙', artist: 'B', kugouId: 'id-b', cover: '' },
          { title: '丙', artist: 'C', kugouId: 'id-c', cover: '' },
        ],
      },
    };

    // 第一批：批大小 5 但池只有 3 首 → 只返回 3 首不重复曲目，绝不在同批内凑重复歌
    const first = takeContinueBatchForClient(runtime, 'phone-1', { excludeIds: [] });
    expect(first.tracks.map(t => t.kugouId)).toEqual(['id-a', 'id-b', 'id-c']);

    // 第二批：3 首均在 excludeIds 中，当前队尾是 id-a → 开启新一轮且首曲避开 id-a
    const second = takeContinueBatchForClient(runtime, 'phone-1', {
      excludeIds: ['id-a', 'id-b', 'id-c'],
      currentTrackId: 'id-a',
    });
    expect(second.continued).toBe(true);
    expect(second.tracks[0].kugouId).not.toBe('id-a');
    expect(new Set(second.tracks.map(t => t.kugouId)).size).toBe(3);

    // 改为 loop=false 的新池：耗尽后返回 pool_exhausted
    runtime.continuePool = {
      ...runtime.continuePool,
      loop: false,
      setAt: '2026-12-09T07:06:00.000Z',
    };
    const once = takeContinueBatchForClient(runtime, 'phone-1', { excludeIds: [] });
    expect(once.continued).toBe(true);
    expect(once.tracks).toHaveLength(3);
    const exhausted = takeContinueBatchForClient(runtime, 'phone-1', { excludeIds: ['id-a', 'id-b', 'id-c'] });
    expect(exhausted).toMatchObject({ continued: false, tracks: [], reason: 'pool_exhausted' });
    expect(exhausted.continuePool.active).toBe(false);
  });

  it('尾批不足 batchSize 时不越圈推进游标，开启新一轮循环从头返回 [T0..T4] 而非立即重放刚听完的 [T7..T9]', () => {
    const tracks = Array.from({ length: 10 }, (_, i) => ({
      title: `曲${i}`,
      artist: `歌手${i}`,
      kugouId: `T${i}`,
      cover: '',
    }));
    const runtime = {
      queue: [],
      index: 0,
      continuePool: {
        name: '十首顺序池',
        source: 'claudio-dj',
        shuffle: false,
        loop: true,
        batchSize: 5,
        cursor: 0,
        setAt: '2026-12-09T08:00:00.000Z',
        lastContinuedAt: null,
        continuedCount: 0,
        tracks,
      },
    };

    const batch1 = takeContinueBatchForClient(runtime, 'phone-seq', {
      excludeIds: ['T0', 'T1'],
      currentTrackId: 'T1',
    });
    expect(batch1.tracks.map(t => t.kugouId)).toEqual(['T2', 'T3', 'T4', 'T5', 'T6']);
    expect(batch1.continuePool.cursor).toBe(7);

    // 第 2 批只剩 [T7, T8, T9]（不足 batchSize=5），扫完后游标必须停在 0，不能多推整圈回到 7
    const batch2 = takeContinueBatchForClient(runtime, 'phone-seq', {
      excludeIds: ['T0', 'T1', 'T2', 'T3', 'T4', 'T5', 'T6'],
      currentTrackId: 'T6',
    });
    expect(batch2.tracks.map(t => t.kugouId)).toEqual(['T7', 'T8', 'T9']);
    expect(batch2.continuePool.cursor).toBe(0);

    // 第 3 批全池均已播过，开启新一轮循环必须从 T0 开始，严禁重放刚听完的 [T7, T8, T9]
    const batch3 = takeContinueBatchForClient(runtime, 'phone-seq', {
      excludeIds: ['T0', 'T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9'],
      currentTrackId: 'T9',
    });
    expect(batch3.continued).toBe(true);
    expect(batch3.tracks.map(t => t.kugouId)).toEqual(['T0', 'T1', 'T2', 'T3', 'T4']);
    expect(batch3.continuePool.cursor).toBe(5);
  });

  it('client-inbox 保留 loop / auto-continue 偏好控制跨 replace 不丢并折叠重复，合并 append 保留开关', () => {
    const inbox = createClientInbox();
    inbox.enqueue('phone-1', { type: 'client-control', command: 'loop', value: false });
    inbox.enqueue('phone-1', { type: 'client-control', command: 'loop', value: true });
    inbox.enqueue('phone-1', { type: 'client-control', command: 'auto-continue', value: false });
    inbox.enqueue('phone-1', { type: 'client-control', command: 'pause' });
    inbox.enqueue('phone-1', { type: 'external-queue', mode: 'replace', tracks: [{ title: 'A' }], autoContinue: true });
    inbox.enqueue('phone-1', { type: 'external-queue', mode: 'append', tracks: [{ title: 'B' }], loop: false });

    const events = inbox.drain('phone-1');
    expect(events).toEqual([
      { type: 'client-control', command: 'loop', value: true },
      { type: 'client-control', command: 'auto-continue', value: false },
      {
        type: 'external-queue',
        mode: 'replace',
        tracks: [{ title: 'A' }, { title: 'B' }],
        autoContinue: true,
        loop: false,
      },
    ]);
  });
});

describe('服务端真实 HTTP + WebSocket 手机独立续播与定向开关集成测试', () => {
  const activeCleanups = [];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-standalone-continue-'));

  afterEach(async () => {
    while (activeCleanups.length) {
      const fn = activeCleanups.pop();
      try { await fn(); } catch { /* ignore */ }
    }
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  async function startTestServer() {
    const prefs = new Map();
    const db = {
      getPref: key => prefs.get(key) ?? null,
      setPref: (key, value) => prefs.set(key, String(value)),
      delPref: key => prefs.delete(key),
      addPlay: vi.fn(),
      addFeedback: vi.fn(),
      addVolumeObservation: vi.fn(),
    };
    const instance = createApp({
      db,
      rootDir: tmpRoot,
      resolveTrack: vi.fn(async want => fakeSong(want.title, want.artist || '周杰伦')),
      synthesize: vi.fn(async () => null),
      wsPingIntervalMs: 60_000,
    });
    await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
    const addr = instance.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/stream`;

    activeCleanups.push(async () => {
      instance.stopBackground();
      for (const client of instance.wss.clients) {
        try { client.terminate(); } catch { /* ignore */ }
      }
      await new Promise(res => instance.wss.close(() => res()));
      await new Promise(res => instance.server.close(() => res()));
    });

    return { ...instance, baseUrl, wsUrl, prefs };
  }

  async function reqJson(url, method, body) {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  }

  it('POST /api/runtime/continue、专属续播池与定向 loop/auto-continue 开关全链路隔离', async () => {
    const srv = await startTestServer();
    srv.runtime.queue = [{ title: '电脑正在放的歌', artist: 'PC', kugouId: 'pc-1' }];
    srv.runtime.index = 0;
    srv.runtime.paused = false;

    const desktop = await connectWs(srv.wsUrl);
    activeCleanups.push(() => desktop.close());
    await desktop.waitFor(m => m.type === 'hello');
    desktop.send({ type: 'identify', clientId: 'desktop-pc', kind: 'electron' });
    await desktop.waitFor(m => m.type === 'leader' && m.leader?.clientId === 'desktop-pc');

    const phone = await connectWs(srv.wsUrl);
    activeCleanups.push(() => phone.close());
    await phone.waitFor(m => m.type === 'hello');
    phone.send({ type: 'identify', clientId: 'phone-A', kind: 'pwa', standalone: true });
    await new Promise(r => setTimeout(r, 30));

    // 无续播池时返回 empty_pool
    const emptyRes = await reqJson(`${srv.baseUrl}/api/runtime/continue`, 'POST', {
      clientId: 'phone-A',
      excludeIds: ['hash-晴天'],
    });
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body).toMatchObject({ ok: true, continued: false, tracks: [], reason: 'empty_pool' });

    // 缺少 clientId 返回 400
    expect((await reqJson(`${srv.baseUrl}/api/runtime/continue`, 'POST', {})).status).toBe(400);

    // 设置全局续播池
    const globalPool = await reqJson(`${srv.baseUrl}/api/continue-pool`, 'PUT', {
      name: '全局夜听池',
      batchSize: 2,
      tracks: [{ title: '夜曲' }, { title: '稻香' }, { title: '七里香' }],
    });
    expect(globalPool.status).toBe(200);
    expect(srv.prefs.has(CONTINUE_POOL_KEY)).toBe(true);

    // 手机通过 /api/runtime/continue 隔离拉取，不改变电脑播放状态，也不向电脑广播 state
    const desktopStateCountBefore = desktop.messages.filter(m => m.type === 'state').length;
    const pull1 = await reqJson(`${srv.baseUrl}/api/runtime/continue`, 'POST', {
      clientId: 'phone-A',
      excludeIds: ['hash-夜曲'],
      currentTrackId: 'hash-夜曲',
    });
    expect(pull1.status).toBe(200);
    expect(pull1.body.continued).toBe(true);
    expect(pull1.body.tracks.map(t => t.title)).toEqual(['稻香', '七里香']);
    expect(srv.runtime.queue.map(t => t.title)).toEqual(['电脑正在放的歌']);
    expect(srv.runtime.continuePool.cursor).toBe(0);
    expect(srv.runtime.continuePool.continuedCount).toBe(0);
    expect(desktop.messages.filter(m => m.type === 'state').length).toBe(desktopStateCountBefore);

    // 为 phone-A 配置专属续播池，不覆盖全局续播池，且定向推送到 phone-A
    const dedicated = await reqJson(`${srv.baseUrl}/api/continue-pool`, 'PUT', {
      targetClientId: 'phone-A',
      name: '手机专属池',
      batchSize: 1,
      tracks: [{ title: '晴天' }, { title: '枫' }],
    });
    expect(dedicated.status).toBe(200);
    expect(dedicated.body).toMatchObject({ ok: true, targetClientId: 'phone-A', delivered: 1 });
    expect(srv.runtime.continuePool.name).toBe('全局夜听池');
    const poolEvt = await phone.waitFor(m => m.type === 'continue-pool' && m.targetClientId === 'phone-A');
    expect(poolEvt.continuePool.name).toBe('手机专属池');

    const pullDedicated = await reqJson(`${srv.baseUrl}/api/runtime/continue`, 'POST', {
      clientId: 'phone-A',
    });
    expect(pullDedicated.body.tracks.map(t => t.title)).toEqual(['晴天']);

    // 删除手机专属池不删全局池
    const delDedicated = await reqJson(`${srv.baseUrl}/api/continue-pool?targetClientId=phone-A`, 'DELETE');
    expect(delDedicated.status).toBe(200);
    expect(srv.runtime.continuePool.name).toBe('全局夜听池');

    // 定向推歌携带 autoContinue / loop 开关 + 参数校验
    const badEq = await reqJson(`${srv.baseUrl}/api/queue/external`, 'POST', {
      targetClientId: 'phone-A',
      tracks: [{ title: '花海' }],
      loop: 'yes',
    });
    expect(badEq.status).toBe(400);

    const okEq = await reqJson(`${srv.baseUrl}/api/queue/external`, 'POST', {
      targetClientId: 'phone-A',
      tracks: [{ title: '花海' }],
      autoContinue: false,
      loop: true,
    });
    expect(okEq.status).toBe(200);
    expect(okEq.body.queue).toMatchObject({ autoContinue: false, loop: true });
    const eqEvt = await phone.waitFor(m => m.type === 'external-queue' && m.targetClientId === 'phone-A');
    expect(eqEvt).toMatchObject({ autoContinue: false, loop: true });

    // 定向控制支持 loop / auto-continue 开关 + 非法值 400
    expect((await reqJson(`${srv.baseUrl}/api/control`, 'POST', {
      targetClientId: 'phone-A',
      command: 'loop',
      value: 'invalid',
    })).status).toBe(400);

    const ctrlLoop = await reqJson(`${srv.baseUrl}/api/control`, 'POST', {
      targetClientId: 'phone-A',
      command: 'loop',
      value: 'off',
    });
    expect(ctrlLoop.status).toBe(200);
    expect(ctrlLoop.body).toMatchObject({ ok: true, command: 'loop', value: false, delivered: 1 });
    const loopEvt = await phone.waitFor(m => m.type === 'client-control' && m.command === 'loop');
    expect(loopEvt.value).toBe(false);
  });
});

describe('pwa/playback-recovery 独立端纯函数单元测试', () => {
  it('findLoopStartIndex 跳过前导 TTS 曲目并处理空队列/全 TTS 队列', () => {
    expect(findLoopStartIndex([])).toBe(-1);
    expect(findLoopStartIndex([{ title: '播报', isTts: true }])).toBe(-1);
    expect(findLoopStartIndex([
      { title: '播报', isTts: true },
      { title: '第一首', kugouId: 'h1' },
      { title: '第二首', kugouId: 'h2' },
    ])).toBe(1);
    expect(findLoopStartIndex([{ title: '单曲', kugouId: 'h1' }])).toBe(0);
  });

  it('trimStandaloneQueue / collectExcludeTrackIds / parseToggleControlValue 行为正确', () => {
    const q = Array.from({ length: 25 }, (_, i) => ({ title: `歌${i}`, kugouId: `h-${i}` }));
    const trimmed = trimStandaloneQueue(q, 20);
    expect(trimmed.removed).toBe(5);
    expect(trimmed.queue).toHaveLength(20);
    expect(trimmed.queue[0].kugouId).toBe('h-5');

    const ids = collectExcludeTrackIds([
      { title: 'TTS', isTts: true, audioUrl: '/tts/1.mp3' },
      { title: 'A', kugouId: 'h-a' },
      { title: 'A', kugouId: 'h-a' },
      { title: 'B', artist: '歌手B' },
    ]);
    expect(ids).toEqual(['h-a', 't:B\0歌手B']);

    expect(parseToggleControlValue(true, false)).toBe(true);
    expect(parseToggleControlValue('off', true)).toBe(false);
    expect(parseToggleControlValue('toggle', true)).toBe(false);
    expect(parseToggleControlValue(undefined, false)).toBe(true);
    expect(parseToggleControlValue('bad', true)).toBeNull();
  });

  it('planTrackFailure 在手机独立端启用续播/循环时队尾触发 continue-end 并受熔断上限保护', () => {
    expect(planTrackFailure({
      index: 2,
      queueLength: 3,
      standalone: true,
      standaloneContinueEnabled: true,
      consecutiveFailures: 0,
    })).toEqual({ action: 'continue-end', nextFailures: 1 });

    expect(planTrackFailure({
      index: 2,
      queueLength: 3,
      standalone: true,
      standaloneContinueEnabled: true,
      consecutiveFailures: MAX_CONSECUTIVE_AUTO_FAILURES,
    })).toEqual({ action: 'stop', nextFailures: MAX_CONSECUTIVE_AUTO_FAILURES + 1 });
  });
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeFakeClassList(initial = []) {
  const set = new Set(initial);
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
  el.duration = 200;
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

async function mountPlayerHarness({ standalone = true, fetchHandler = null } = {}) {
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
    protocol: 'https:',
    hostname: 'radio.example.test',
    host: 'radio.example.test',
    origin: 'https://radio.example.test',
    href: 'https://radio.example.test/',
    search: standalone ? '?mode=standalone' : '?mode=remote',
  };
  const fakeWindow = {
    location: loc,
    navigator: {
      userAgent: standalone
        ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148'
        : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0',
    },
    innerWidth: standalone ? 390 : 1440,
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
  const sessionStore = new Map();
  const localStore = new Map();
  const storageObj = store => ({
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  });
  const fetchCalls = [];
  const defaultFetch = vi.fn(async (url, init = {}) => {
    fetchCalls.push({ url: String(url), init });
    if (fetchHandler) {
      const custom = await fetchHandler(String(url), init);
      if (custom !== undefined) return custom;
    }
    if (String(url).startsWith('/api/now')) {
      return { ok: true, status: 200, json: async () => ({ queue: [], index: 0, paused: true }) };
    }
    if (String(url).startsWith('/api/music/track-url')) {
      const parsed = new URL(`https://radio.example.test${url}`);
      const hash = parsed.searchParams.get('hash') || 'x';
      const q = parsed.searchParams.get('quality') || '';
      const isCompact = q === '128';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          url: isCompact
            ? `/api/proxy?u=${encodeURIComponent(hash)}-128.mp3`
            : `/api/proxy?u=${encodeURIComponent(hash)}.flac`,
          audioQuality: isCompact ? '128' : 'flac',
        }),
      };
    }
    if (String(url).startsWith('/api/settings') || String(url).startsWith('/api/memory/brief')) {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDocument });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: loc });
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: defaultFetch });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storageObj(sessionStore) });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storageObj(localStore) });
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: class FakeElement {} });

  vi.resetModules();
  const clientMod = await import('../pwa/client-id.js');
  const playerMod = await import('../pwa/views/player.js');
  playerMod.initPlayer();
  await flushMicrotasks();

  function cleanup() {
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
  }

  return {
    audio,
    elements,
    fetchMock: defaultFetch,
    fetchCalls,
    clientId: clientMod.getClientId(),
    player: playerMod,
    cleanup,
  };
}

function triggerAudioEnded(audio) {
  audio.ended = true;
  audio.paused = true;
  audio.dispatchEvent({ type: 'pause', target: audio });
  audio.dispatchEvent({ type: 'ended', target: audio });
}

describe('player.js 手机独立端队尾自动续播与兜底列表循环行为测试', () => {
  const cleanups = [];
  afterEach(() => {
    while (cleanups.length) {
      try { cleanups.pop()(); } catch { /* ignore */ }
    }
  });

  it('队尾自然播完时向 /api/runtime/continue 隔离拉取续播曲目，不发 /api/runtime/state 且自动起播', async () => {
    let continueReq = null;
    const h = await mountPlayerHarness({
      standalone: true,
      fetchHandler: async (url, init) => {
        if (url === '/api/runtime/continue') {
          continueReq = JSON.parse(init.body);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              continued: true,
              tracks: [
                { title: '续播曲一', artist: '歌手C', kugouId: 'h-next-1', audioUrl: null, source: 'continue-pool' },
                { title: '续播曲二', artist: '歌手D', kugouId: 'h-next-2', audioUrl: null, source: 'continue-pool' },
              ],
              continuePool: { name: '午间池', size: 14, remaining: 12, active: true },
            }),
          };
        }
        return undefined;
      },
    });
    cleanups.push(h.cleanup);

    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'replace',
      tracks: [
        { title: '定向曲一', artist: '歌手A', kugouId: 'h-1', audioUrl: '/api/proxy?u=1.mp3', audioQuality: '128' },
      ],
    });
    await flushMicrotasks();
    expect(h.elements.get('np-title').textContent).toBe('定向曲一');

    // 最后一首自然播完
    triggerAudioEnded(h.audio);
    await flushMicrotasks(12);

    expect(continueReq).toMatchObject({
      clientId: h.clientId,
      excludeIds: ['h-1'],
      currentTrackId: 'h-1',
    });
    // 绝不向电脑端全局 /api/runtime/state 写入状态
    expect(h.fetchCalls.some(c => c.url === '/api/runtime/state')).toBe(false);
    // 懒解析新曲直链时必须带 sync=0，不覆盖电脑队列
    expect(h.fetchCalls.some(c => c.url.includes('/api/music/track-url') && c.url.includes('sync=0'))).toBe(true);
    expect(h.elements.get('np-title').textContent).toBe('续播曲一');
    expect(h.audio.paused).toBe(false);
    expect(h.audio.src).toContain('h-next-1');
  });

  it('无续播池或接口失败时自动降级本地列表循环，跳过前导 TTS 回到第一首真实歌曲续播', async () => {
    const h = await mountPlayerHarness({
      standalone: true,
      fetchHandler: async url => {
        if (url === '/api/runtime/continue') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, continued: false, tracks: [], reason: 'empty_pool', continuePool: null }),
          };
        }
        return undefined;
      },
    });
    cleanups.push(h.cleanup);

    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'replace',
      tracks: [
        { title: '🔊 开场白', artist: 'Claudio', audioUrl: '/tts/intro.mp3', isTts: true },
        { title: '晴天', artist: '周杰伦', kugouId: 'h-qt', audioUrl: '/api/proxy?u=qt.mp3', audioQuality: '128' },
        { title: '稻香', artist: '周杰伦', kugouId: 'h-dx', audioUrl: '/api/proxy?u=dx.mp3', audioQuality: '128' },
      ],
    });
    await flushMicrotasks();

    // 切到队尾曲《稻香》
    h.player.applyClientControl({ targetClientId: h.clientId, command: 'jump', value: 2 });
    await flushMicrotasks();
    expect(h.elements.get('np-title').textContent).toBe('稻香');
    expect(h.elements.get('queue-count').textContent).toBe('列表循环');

    // 队尾播完 → 续播池为空 → 自动跳过 TTS 回到《晴天》循环播放
    triggerAudioEnded(h.audio);
    await flushMicrotasks(12);
    expect(h.elements.get('np-title').textContent).toBe('晴天');
    expect(h.audio.src).toBe('/api/proxy?u=qt.mp3');
    expect(h.audio.paused).toBe(false);
  });

  it('续播接口网络异常、单曲循环与手动切到队尾 next 均能兜底循环；关闭双开关后停播', async () => {
    const h = await mountPlayerHarness({
      standalone: true,
      fetchHandler: async url => {
        if (url === '/api/runtime/continue') {
          throw new Error('network down');
        }
        return undefined;
      },
    });
    cleanups.push(h.cleanup);

    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'replace',
      tracks: [
        { title: '单曲循环测试', artist: '周杰伦', kugouId: 'h-only', audioUrl: '/api/proxy?u=only.mp3', audioQuality: '128' },
      ],
    });
    await flushMicrotasks();
    const playsAfterStart = h.audio.play.mock.calls.length;

    // 手动在队尾按下一首（含锁屏/耳机 Media Session next）→ 续播失败 → 本地单曲重播
    h.audio.currentTime = 123;
    h.player.applyClientControl({ targetClientId: h.clientId, command: 'next' });
    await flushMicrotasks(12);
    expect(h.audio.play.mock.calls.length).toBeGreaterThan(playsAfterStart);
    expect(h.audio.currentTime).toBe(0);
    expect(h.audio.paused).toBe(false);

    // 经定向控制关闭 auto-continue 与 loop 后，队尾播完不再发起续播也不循环，正常停播
    const continueCountBefore = h.fetchCalls.filter(c => c.url === '/api/runtime/continue').length;
    h.player.applyClientControl({ targetClientId: h.clientId, command: 'auto-continue', value: false });
    h.player.applyClientControl({ targetClientId: h.clientId, command: 'loop', value: false });
    const playsBeforeStop = h.audio.play.mock.calls.length;

    triggerAudioEnded(h.audio);
    await flushMicrotasks(12);
    expect(h.fetchCalls.filter(c => c.url === '/api/runtime/continue').length).toBe(continueCountBefore);
    expect(h.audio.play.mock.calls.length).toBe(playsBeforeStop);
    expect(h.audio.paused).toBe(true);
  });

  it('续播请求在途期间主持人推来新 replace 歌单时，丢弃迟到的旧续播批次不覆盖新歌单', async () => {
    const deferred = createDeferred();
    const h = await mountPlayerHarness({
      standalone: true,
      fetchHandler: async url => {
        if (url === '/api/runtime/continue') {
          return deferred.promise;
        }
        return undefined;
      },
    });
    cleanups.push(h.cleanup);

    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'replace',
      tracks: [{ title: '旧歌', artist: 'A', kugouId: 'h-old', audioUrl: '/api/proxy?u=old.mp3', audioQuality: '128' }],
    });
    await flushMicrotasks();

    // 触发队尾续播（请求挂起中）
    triggerAudioEnded(h.audio);
    await flushMicrotasks(4);

    // 期间主持人推送全新定向歌单
    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'replace',
      tracks: [{ title: '新定向歌', artist: 'B', kugouId: 'h-new', audioUrl: '/api/proxy?u=new.mp3', audioQuality: '128' }],
    });
    await flushMicrotasks();
    expect(h.elements.get('np-title').textContent).toBe('新定向歌');

    // 旧续播响应迟到到达 → 必须被丢弃，保持新定向歌播放
    deferred.resolve({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        continued: true,
        tracks: [{ title: '过期续播曲', artist: 'C', kugouId: 'h-stale', audioUrl: '/api/proxy?u=stale.mp3' }],
      }),
    });
    await flushMicrotasks(12);
    expect(h.elements.get('np-title').textContent).toBe('新定向歌');
    expect(h.audio.src).toBe('/api/proxy?u=new.mp3');
  });

  it('远程独立端续播懒解析曲目统一走 quality=128&sync=0，且首曲播完在同一 ended 同步帧内命中 _remoteAudioUrl 切第 2 首', async () => {
    const h = await mountPlayerHarness({
      standalone: true,
      fetchHandler: async url => {
        if (url === '/api/runtime/continue') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              continued: true,
              tracks: [
                { title: '懒曲一', artist: '歌手A', kugouId: 'h-lazy-1', audioUrl: null, source: 'continue-pool' },
                { title: '懒曲二', artist: '歌手B', kugouId: 'h-lazy-2', audioUrl: null, source: 'continue-pool' },
              ],
              continuePool: { name: '午间池', size: 10, remaining: 8, setAt: '2026-12-09T08:00:00.000Z', loop: true, shuffle: false, active: true },
            }),
          };
        }
        return undefined;
      },
    });
    cleanups.push(h.cleanup);

    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'replace',
      tracks: [
        { title: '起点曲', artist: '歌手0', kugouId: 'h-0', audioUrl: '/api/proxy?u=0-128.mp3', audioQuality: '128' },
      ],
    });
    // 等待队尾预取批次与《懒曲一》128k 直链预热完成
    await flushMicrotasks(16);

    // 桌面端广播未变更定义的 continuePool 时，不得清空手机已预热的队尾批次
    const continueCallsBeforeBroadcast = h.fetchCalls.filter(c => c.url === '/api/runtime/continue').length;
    h.player.applyRuntime({
      continuePool: { name: '午间池', size: 10, remaining: 5, setAt: '2026-12-09T08:00:00.000Z', loop: true, shuffle: false, active: true },
      queue: [{ title: '电脑曲', artist: 'PC', kugouId: 'pc-1' }],
    });
    await flushMicrotasks(4);
    expect(h.fetchCalls.filter(c => c.url === '/api/runtime/continue').length).toBe(continueCallsBeforeBroadcast);

    // 触发起点曲 ended：不 await 任何微任务，验证同步帧内直接换 src 并调用 audio.play()
    const playsBeforeTailEnd = h.audio.play.mock.calls.length;
    triggerAudioEnded(h.audio);
    expect(h.elements.get('np-title').textContent).toBe('懒曲一');
    expect(h.audio.src).toBe('/api/proxy?u=h-lazy-1-128.mp3');
    expect(h.audio.paused).toBe(false);
    expect(h.audio.ended).toBe(false);
    expect(h.audio.play.mock.calls.length).toBe(playsBeforeTailEnd + 1);
    // 下一宏任务（模拟 media-session.js setTimeout(..., 0)）仍保持播放态不闪报 paused
    await new Promise(r => setTimeout(r, 0));
    expect(h.audio.paused).toBe(false);
    expect(h.audio.ended).toBe(false);

    // 核对《懒曲一》与预取的《懒曲二》均携带 quality=128&sync=0（绝不误拉无损 .flac）
    h.audio.dispatchEvent({ type: 'playing', target: h.audio });
    await flushMicrotasks(12);
    const trackUrlCalls = h.fetchCalls.filter(c => c.url.startsWith('/api/music/track-url'));
    expect(trackUrlCalls.some(c => c.url.includes('hash=h-lazy-1') && c.url.includes('quality=128') && c.url.includes('sync=0'))).toBe(true);
    expect(trackUrlCalls.some(c => c.url.includes('hash=h-lazy-2') && c.url.includes('quality=128') && c.url.includes('sync=0'))).toBe(true);
    expect(trackUrlCalls.some(c => !c.url.includes('quality=128'))).toBe(false);

    // 《懒曲一》播完切《懒曲二》：必须在 ended 同步帧内直接命中 _remoteAudioUrl，不再发第二次取链请求
    const trackUrlCountBeforeNext = h.fetchCalls.filter(c => c.url.startsWith('/api/music/track-url')).length;
    const playsBeforeSecond = h.audio.play.mock.calls.length;
    triggerAudioEnded(h.audio);
    expect(h.elements.get('np-title').textContent).toBe('懒曲二');
    expect(h.audio.src).toBe('/api/proxy?u=h-lazy-2-128.mp3');
    expect(h.audio.paused).toBe(false);
    expect(h.audio.ended).toBe(false);
    expect(h.audio.play.mock.calls.length).toBe(playsBeforeSecond + 1);
    expect(h.fetchCalls.filter(c => c.url.startsWith('/api/music/track-url')).length).toBe(trackUrlCountBeforeNext);
  });

  it('无续播池降级本地列表循环时，队尾 ended 同样在零 await 同步帧内换源起播且 setTimeout(0) 不闪报 paused', async () => {
    const h = await mountPlayerHarness({
      standalone: true,
      fetchHandler: async url => {
        if (url === '/api/runtime/continue') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, continued: false, tracks: [], reason: 'empty_pool', continuePool: null }),
          };
        }
        return undefined;
      },
    });
    cleanups.push(h.cleanup);

    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'replace',
      tracks: [
        { title: '🔊 开场白', artist: 'Claudio', audioUrl: '/tts/intro.mp3', isTts: true },
        { title: '首曲晴天', artist: '周杰伦', kugouId: 'h-qt-flac', audioUrl: '/api/proxy?u=qt.flac', audioQuality: 'flac' },
        { title: '尾曲稻香', artist: '周杰伦', kugouId: 'h-dx-128', audioUrl: '/api/proxy?u=dx-128.mp3', audioQuality: '128' },
      ],
    });
    await flushMicrotasks(12);

    // 切到队尾曲《尾曲稻香》并等待后台预取确认 empty_pool 且预热《首曲晴天》128k 直链
    h.player.applyClientControl({ targetClientId: h.clientId, command: 'jump', value: 2 });
    await flushMicrotasks(16);

    // 不 await 任何微任务，直接触发队尾 ended 验证零 await 同步循环回《首曲晴天》
    const playsBeforeLoop = h.audio.play.mock.calls.length;
    triggerAudioEnded(h.audio);
    expect(h.elements.get('np-title').textContent).toBe('首曲晴天');
    expect(h.audio.src).toBe('/api/proxy?u=h-qt-flac-128.mp3');
    expect(h.audio.paused).toBe(false);
    expect(h.audio.ended).toBe(false);
    expect(h.audio.play.mock.calls.length).toBe(playsBeforeLoop + 1);

    await new Promise(r => setTimeout(r, 0));
    expect(h.audio.paused).toBe(false);
    expect(h.audio.ended).toBe(false);
  });

  it('非独立桌面模式队尾仍上报 /api/runtime/state，不走独立端 /api/runtime/continue', async () => {
    const h = await mountPlayerHarness({
      standalone: false,
      fetchHandler: async url => {
        if (url === '/api/runtime/state') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, index: 0, queueOffset: 0, paused: true, continued: false, stale: false }),
          };
        }
        return undefined;
      },
    });
    cleanups.push(h.cleanup);

    h.player.applyExternalQueue({
      mode: 'replace',
      tracks: [{ title: '桌面曲', artist: 'A', kugouId: 'h-pc', audioUrl: '/api/proxy?u=pc.mp3', audioQuality: '128' }],
    });
    await flushMicrotasks();

    triggerAudioEnded(h.audio);
    await flushMicrotasks(12);
    expect(h.fetchCalls.some(c => c.url === '/api/runtime/state')).toBe(true);
    expect(h.fetchCalls.some(c => c.url === '/api/runtime/continue')).toBe(false);
  });
});

describe('player.js 手机独立端专属续播池跨重启预取保护回归测试', () => {
  const activeCleanups = [];
  const tmpDirs = [];

  afterEach(async () => {
    while (activeCleanups.length) {
      const fn = activeCleanups.pop();
      try { await fn(); } catch { /* ignore */ }
    }
    while (tmpDirs.length) {
      fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
    }
  });

  function openSqliteTestDb(dbPath) {
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA journal_mode = WAL');
    raw.exec(`
      CREATE TABLE IF NOT EXISTS prefs (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS plays (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kugou_id TEXT, title TEXT NOT NULL, artist TEXT NOT NULL,
        reason TEXT, source TEXT NOT NULL DEFAULT 'claude',
        quality TEXT NOT NULL DEFAULT 'normal', agent_id TEXT, ts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL, kugou_id TEXT, title TEXT, artist TEXT, ts INTEGER NOT NULL
      );
    `);
    const getPrefStmt = raw.prepare('SELECT value FROM prefs WHERE key = ?');
    const setPrefStmt = raw.prepare(
      'INSERT INTO prefs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    const delPrefStmt = raw.prepare('DELETE FROM prefs WHERE key = ?');
    return {
      raw,
      getPref: key => getPrefStmt.get(key)?.value ?? null,
      setPref: (key, value) => setPrefStmt.run(key, value == null ? null : String(value)),
      delPref: key => delPrefStmt.run(key),
      addPlay: vi.fn(),
      addFeedback: vi.fn(),
      addVolumeObservation: vi.fn(),
      close: () => raw.close(),
    };
  }

  async function startSqliteServer(rootDir, dbPath) {
    const db = openSqliteTestDb(dbPath);
    const instance = createApp({
      db,
      rootDir,
      resolveTrack: vi.fn(async want => fakeSong(want.title, want.artist || '周杰伦')),
      synthesize: vi.fn(async () => null),
      wsPingIntervalMs: 60_000,
    });
    await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
    const addr = instance.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/stream`;

    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      instance.stopBackground();
      for (const client of instance.wss.clients) {
        try { client.terminate(); } catch { /* ignore */ }
      }
      await new Promise(res => instance.wss.close(() => res()));
      await new Promise(res => instance.server.close(() => res()));
      try { db.close(); } catch { /* ignore */ }
    };
    activeCleanups.push(stop);

    return { ...instance, db, baseUrl, wsUrl, stop };
  }

  async function waitUntil(pred, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return;
      await new Promise(r => setTimeout(r, 10));
    }
    throw new Error('waitUntil timed out');
  }

  it.each([1, 5])('P1（batchSize=%i）：队尾预取专属曲目后服务重启重连收到全局 hello.runtime，不清空预取也不跳过 A', async batchSize => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-r2-p1-'));
    tmpDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'state.db');
    const realFetch = globalThis.fetch;

    const srv1 = await startSqliteServer(tmpDir, dbPath);
    let activeSrv = srv1;

    const h = await mountPlayerHarness({
      standalone: true,
      fetchHandler: async (url, init = {}) => {
        if (url === '/api/runtime/continue') {
          return realFetch(`${activeSrv.baseUrl}/api/runtime/continue`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: init.body,
          });
        }
        return undefined;
      },
    });
    activeCleanups.push(h.cleanup);

    const ws1 = await connectWs(srv1.wsUrl);
    activeCleanups.push(() => ws1.close());
    await ws1.waitFor(m => m.type === 'hello');
    ws1.send({ type: 'identify', clientId: h.clientId, kind: 'pwa', standalone: true });
    await new Promise(r => setTimeout(r, 30));

    // 1. 全局池为空，为手机定向配置专属池 [A, B]
    const putRes = await realFetch(`${srv1.baseUrl}/api/continue-pool`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetClientId: h.clientId,
        name: '手机专属池',
        loop: false,
        shuffle: false,
        batchSize,
        tracks: [{ title: 'A' }, { title: 'B' }],
      }),
    });
    expect(putRes.status).toBe(200);
    const poolEvt = await ws1.waitFor(m => m.type === 'continue-pool' && m.targetClientId === h.clientId);
    h.player.applyRuntime({ continuePool: poolEvt.continuePool }, { targetClientId: poolEvt.targetClientId });

    // 2. 定向 replace 推送 1 首 Intro 并喂给播放器
    const eqRes = await realFetch(`${srv1.baseUrl}/api/queue/external`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetClientId: h.clientId,
        mode: 'replace',
        tracks: [{ title: 'Intro', artist: '歌手0' }],
      }),
    });
    expect(eqRes.status).toBe(200);
    const eqEvt = await ws1.waitFor(m => m.type === 'external-queue' && m.targetClientId === h.clientId);
    h.player.applyExternalQueue(eqEvt);

    // 3. 等待 Intro 起播并完成第一次队尾预取（游标推进到 1 或 2）
    const expectedPrefetchTrack = batchSize === 1 ? 'hash-A' : 'hash-A';
    await waitUntil(() =>
      h.fetchCalls.some(c => c.url === '/api/runtime/continue')
      && h.fetchCalls.some(c => c.url.includes(`hash=${expectedPrefetchTrack}`)),
    );
    await flushMicrotasks(8);
    expect(h.fetchCalls.filter(c => c.url === '/api/runtime/continue')).toHaveLength(1);
    const expectedCursorAfterPrefetch = batchSize === 1 ? 1 : 2;
    const midPoolRes = await realFetch(`${srv1.baseUrl}/api/continue-pool?targetClientId=${encodeURIComponent(h.clientId)}`);
    const midPoolBody = await midPoolRes.json();
    expect(midPoolBody.continuePool.cursor).toBe(expectedCursorAfterPrefetch);
    expect(h.audio.paused).toBe(false);

    // 4. 保持播放器页面不变，重启服务并重连 WS，把全局 hello.runtime（continuePool: null）喂给 applyRuntime
    await ws1.close();
    await srv1.stop();

    const srv2 = await startSqliteServer(tmpDir, dbPath);
    activeSrv = srv2;
    const ws2 = await connectWs(srv2.wsUrl);
    activeCleanups.push(() => ws2.close());
    const hello2 = await ws2.waitFor(m => m.type === 'hello');
    ws2.send({ type: 'identify', clientId: h.clientId, kind: 'pwa', standalone: true });
    expect(hello2.runtime.continuePool).toBeNull();

    h.player.applyRuntime(hello2.runtime, { origin: hello2.origin });
    await new Promise(r => setTimeout(r, 40));

    // 重连收到全局 hello 后不得再次调用 /api/runtime/continue，也不得推进服务端游标
    expect(h.fetchCalls.filter(c => c.url === '/api/runtime/continue')).toHaveLength(1);
    const afterReconnectRes = await realFetch(`${srv2.baseUrl}/api/continue-pool?targetClientId=${encodeURIComponent(h.clientId)}`);
    const afterReconnectBody = await afterReconnectRes.json();
    expect(afterReconnectBody.continuePool.cursor).toBe(expectedCursorAfterPrefetch);

    // 5. Intro 自然结束 → 必须立即播放已预取的 A（绝不能跳过 A 或回放 Intro）
    triggerAudioEnded(h.audio);
    expect(h.elements.get('np-title').textContent).toBe('A');
    expect(h.audio.src).toContain('hash-A');

    if (batchSize === 1) {
      await waitUntil(() =>
        h.fetchCalls.filter(c => c.url === '/api/runtime/continue').length === 2
        && h.fetchCalls.some(c => c.url.includes('hash=hash-B')),
      );
      await flushMicrotasks(8);
    } else {
      await flushMicrotasks(8);
      await waitUntil(() => h.fetchCalls.some(c => c.url.includes('hash=hash-B')));
      await flushMicrotasks(8);
    }

    // 6. A 播完 → 接着播放 B，两首均按序播完且只播一次
    triggerAudioEnded(h.audio);
    expect(h.elements.get('np-title').textContent).toBe('B');
    expect(h.audio.src).toContain('hash-B');
  });

  it('P1 边界：仅凭 /api/runtime/continue 的 poolScope=client 也能防全局 hello 覆盖；定向换池/删池生效；沿用全局池响应全局更新', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-r2-scope-'));
    tmpDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'state.db');
    const realFetch = globalThis.fetch;

    const srv = await startSqliteServer(tmpDir, dbPath);
    const h = await mountPlayerHarness({
      standalone: true,
      fetchHandler: async (url, init = {}) => {
        if (url === '/api/runtime/continue') {
          return realFetch(`${srv.baseUrl}/api/runtime/continue`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: init.body,
          });
        }
        return undefined;
      },
    });
    activeCleanups.push(h.cleanup);

    // (a) 模拟页面重载未先收到定向 continue-pool WS 事件：服务端已有专属池 [A, B]
    await realFetch(`${srv.baseUrl}/api/continue-pool`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetClientId: h.clientId,
        name: '专属池1',
        loop: false,
        shuffle: false,
        batchSize: 1,
        tracks: [{ title: 'A' }, { title: 'B' }],
      }),
    });

    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'replace',
      tracks: [{ title: 'Intro1', artist: 'S', kugouId: 'h-intro-1', audioUrl: '/api/proxy?u=intro1.mp3', audioQuality: '128' }],
    });
    await waitUntil(() =>
      h.fetchCalls.filter(c => c.url === '/api/runtime/continue').length === 1
      && h.fetchCalls.some(c => c.url.includes('hash=hash-A')),
    );
    await flushMicrotasks(8);

    // 收到全局 hello（含无关桌面池）仍不清空已预取的专属 A
    h.player.applyRuntime({
      continuePool: { name: '桌面无关池', size: 3, setAt: 'desktop-other', loop: true, shuffle: false, active: true },
      queue: [],
    });
    await new Promise(r => setTimeout(r, 30));
    expect(h.fetchCalls.filter(c => c.url === '/api/runtime/continue')).toHaveLength(1);

    // (b) 定向换池为 [X, Y] → 清空旧预取 A 并重新预取 X；Intro1 结束后播放 X
    const replacePoolRes = await realFetch(`${srv.baseUrl}/api/continue-pool`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetClientId: h.clientId,
        name: '专属池2',
        loop: false,
        shuffle: false,
        batchSize: 1,
        tracks: [{ title: 'X' }, { title: 'Y' }],
      }),
    });
    const replacePoolBody = await replacePoolRes.json();
    h.player.applyRuntime({ continuePool: replacePoolBody.continuePool }, { targetClientId: h.clientId });
    await waitUntil(() =>
      h.fetchCalls.filter(c => c.url === '/api/runtime/continue').length === 2
      && h.fetchCalls.some(c => c.url.includes('hash=hash-X')),
    );
    await flushMicrotasks(8);

    triggerAudioEnded(h.audio);
    expect(h.elements.get('np-title').textContent).toBe('X');
    // X 入列成为队尾并自动预取 Y
    await waitUntil(() =>
      h.fetchCalls.filter(c => c.url === '/api/runtime/continue').length === 3
      && h.fetchCalls.some(c => c.url.includes('hash=hash-Y')),
    );
    await flushMicrotasks(8);

    // 此时后端设置全局池 [G1, G2] 并广播全局 continue-pool（无 targetClientId）：专属池活跃中不得清掉 Y
    const g1Res = await realFetch(`${srv.baseUrl}/api/continue-pool`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '全局池1',
        loop: false,
        shuffle: false,
        batchSize: 1,
        tracks: [{ title: 'G1' }, { title: 'G2' }],
      }),
    });
    const g1Body = await g1Res.json();
    h.player.applyRuntime({ continuePool: g1Body.continuePool });
    await new Promise(r => setTimeout(r, 30));
    expect(h.fetchCalls.filter(c => c.url === '/api/runtime/continue')).toHaveLength(3);

    // 定向删除专属池 → 切回 global 作用域，清空专属预取 Y 并改从全局池预取 G1
    await realFetch(`${srv.baseUrl}/api/continue-pool?targetClientId=${encodeURIComponent(h.clientId)}`, {
      method: 'DELETE',
    });
    h.player.applyRuntime({ continuePool: null }, { targetClientId: h.clientId });
    await waitUntil(() =>
      h.fetchCalls.filter(c => c.url === '/api/runtime/continue').length === 4
      && h.fetchCalls.some(c => c.url.includes('hash=hash-G1')),
    );
    await flushMicrotasks(8);

    // (c) 当前处于 global 作用域，全局更换为 [G3, G4] → 清空 G1 并重新预取 G3
    const g2Res = await realFetch(`${srv.baseUrl}/api/continue-pool`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '全局池2',
        loop: false,
        shuffle: false,
        batchSize: 1,
        tracks: [{ title: 'G3' }, { title: 'G4' }],
      }),
    });
    const g2Body = await g2Res.json();
    h.player.applyRuntime({ continuePool: g2Body.continuePool });
    await waitUntil(() =>
      h.fetchCalls.filter(c => c.url === '/api/runtime/continue').length === 5
      && h.fetchCalls.some(c => c.url.includes('hash=hash-G3')),
    );
    await flushMicrotasks(8);

    triggerAudioEnded(h.audio);
    expect(h.elements.get('np-title').textContent).toBe('G3');
  });
});
