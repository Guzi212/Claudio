import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { WebSocket } from 'ws';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  createClientInbox,
  DEFAULT_INBOX_TTL_MS,
  normalizeClientDelivery,
} from '../server/client-inbox.js';
import { createApp } from '../server/app.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');
import {
  buildSilentKeepaliveWavDataUrl,
  createWaitKeepalive,
  getSilentKeepaliveWavDataUrl,
  isPlaceholderAudioSrc,
  SILENT_UNLOCK_WAV,
} from '../pwa/wait-keepalive.js';
import { bindMediaSession } from '../pwa/media-session.js';
import { getClientId } from '../pwa/client-id.js';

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

describe('server/client-inbox 离线信箱单元测试', () => {
  it('离线入箱、按序 drain 并清空（不重复补发）', () => {
    let nowMs = 1_000_000;
    const inbox = createClientInbox({ now: () => nowMs });

    const r1 = inbox.enqueue('phone-1', { type: 'external-queue', mode: 'replace', tracks: [{ title: '晴天' }] });
    const r2 = inbox.enqueue('phone-1', { type: 'host-reply', text: '换好啦' });
    expect(r1).toMatchObject({ queued: true, pending: 1 });
    expect(r2).toMatchObject({ queued: true, pending: 2 });
    expect(inbox.pendingCount('phone-1')).toBe(2);

    const flushed = inbox.drain('phone-1');
    expect(flushed.map(e => e.type)).toEqual(['external-queue', 'host-reply']);
    expect(inbox.pendingCount('phone-1')).toBe(0);
    expect(inbox.drain('phone-1')).toEqual([]);
  });

  it('replace 歌单去重取最新，清理旧队列相关控制，但保留音量与文字回复', () => {
    const inbox = createClientInbox();
    inbox.enqueue('phone-1', { type: 'host-reply', text: '收到' });
    inbox.enqueue('phone-1', { type: 'external-queue', mode: 'replace', tracks: [{ title: '旧歌1' }] });
    inbox.enqueue('phone-1', { type: 'client-control', command: 'pause' });
    inbox.enqueue('phone-1', { type: 'client-control', command: 'volume', value: 45 });
    inbox.enqueue('phone-1', { type: 'external-queue', mode: 'replace', tracks: [{ title: '新歌2' }], say: '最新歌单' });

    const events = inbox.drain('phone-1');
    expect(events.map(e => e.type)).toEqual(['host-reply', 'client-control', 'external-queue']);
    expect(events[1]).toMatchObject({ command: 'volume', value: 45 });
    expect(events[2].tracks.map(t => t.title)).toEqual(['新歌2']);
    expect(events[2].say).toBe('最新歌单');
  });

  it('replace 后紧跟 append 或连续 append 自动合并，避免重连瞬发竞态', () => {
    const inbox = createClientInbox();
    inbox.enqueue('phone-1', { type: 'external-queue', mode: 'replace', tracks: [{ title: 'A' }], say: '先听 A' });
    inbox.enqueue('phone-1', { type: 'external-queue', mode: 'append', tracks: [{ title: 'B' }], say: '再补 B' });

    const events = inbox.drain('phone-1');
    expect(events).toHaveLength(1);
    expect(events[0].mode).toBe('replace');
    expect(events[0].tracks.map(t => t.title)).toEqual(['A', 'B']);
    expect(events[0].say).toBe('再补 B');
  });

  it('音量控制与连续 play/pause 自动折叠为最新一条', () => {
    const inbox = createClientInbox();
    inbox.enqueue('phone-1', { type: 'client-control', command: 'volume', value: 30 });
    inbox.enqueue('phone-1', { type: 'client-control', command: 'volume', value: 60 });
    inbox.enqueue('phone-1', { type: 'client-control', command: 'pause' });
    inbox.enqueue('phone-1', { type: 'client-control', command: 'play' });

    const events = inbox.drain('phone-1');
    expect(events).toEqual([
      { type: 'client-control', command: 'volume', value: 60 },
      { type: 'client-control', command: 'play' },
    ]);
  });

  it('超过 TTL 的离线消息自动过期不再补发，未过期的正常保留', () => {
    let nowMs = 1_000_000;
    const inbox = createClientInbox({ ttlMs: 10 * 60_000, now: () => nowMs });

    inbox.enqueue('phone-1', { type: 'host-reply', text: '旧消息' });
    nowMs += 6 * 60_000;
    inbox.enqueue('phone-1', { type: 'host-reply', text: '新消息' });

    // 推进到第 11 分钟：旧消息已过 10 分钟 TTL，新消息仅过 5 分钟仍有效
    nowMs += 5 * 60_000;
    expect(inbox.pendingCount('phone-1')).toBe(1);
    expect(inbox.drain('phone-1')).toEqual([{ type: 'host-reply', text: '新消息' }]);

    // 默认 TTL 为 15 分钟
    expect(DEFAULT_INBOX_TTL_MS).toBe(15 * 60_000);
  });

  it('单端容量上限、多端容量上限与跨端隔离', () => {
    let nowMs = 1000;
    const inbox = createClientInbox({ maxPerClient: 3, maxClients: 2, now: () => nowMs });

    for (let i = 1; i <= 5; i += 1) {
      nowMs += 10;
      inbox.enqueue('phone-A', { type: 'host-reply', text: `msg-${i}` });
    }
    expect(inbox.peek('phone-A').map(e => e.text)).toEqual(['msg-3', 'msg-4', 'msg-5']);

    nowMs += 10;
    inbox.enqueue('phone-B', { type: 'host-reply', text: 'B-1' });
    expect(inbox.pendingCount('phone-A')).toBe(3);
    expect(inbox.pendingCount('phone-B')).toBe(1);

    // 超过 maxClients=2 时淘汰最久未更新的 phone-A
    nowMs += 10;
    inbox.enqueue('phone-C', { type: 'host-reply', text: 'C-1' });
    expect(inbox.pendingCount('phone-A')).toBe(0);
    expect(inbox.pendingCount('phone-B')).toBe(1);
    expect(inbox.pendingCount('phone-C')).toBe(1);
  });

  it('requeueFront 保留失败未发尾部的原有顺序；normalizeClientDelivery 兼容数字与对象', () => {
    const inbox = createClientInbox();
    inbox.enqueue('phone-1', { type: 'host-reply', text: 'later' });
    inbox.requeueFront('phone-1', [{ type: 'host-reply', text: 'first' }]);
    expect(inbox.drain('phone-1').map(e => e.text)).toEqual(['first', 'later']);

    expect(normalizeClientDelivery(1)).toEqual({ delivered: 1, queued: false, pending: 0 });
    expect(normalizeClientDelivery(0)).toEqual({ delivered: 0, queued: false, pending: 0 });
    expect(normalizeClientDelivery({ delivered: 0, queued: true, pending: 2 })).toEqual({
      delivered: 0,
      queued: true,
      pending: 2,
    });
  });
});

describe('server/client-inbox SQLite 持久化单元测试', () => {
  const dirs = [];
  const dbs = [];

  afterEach(() => {
    while (dbs.length) {
      try { dbs.pop().close(); } catch { /* ignore */ }
    }
    while (dirs.length) {
      fs.rmSync(dirs.pop(), { recursive: true, force: true });
    }
  });

  function makeDbFile() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-inbox-sqlite-'));
    dirs.push(dir);
    return path.join(dir, 'state.db');
  }

  function openRawDb(dbPath) {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL');
    dbs.push(db);
    return db;
  }

  it('四类定向事件落盘并在重开库后恢复 pendingCount，drain 后清理且不再重放', () => {
    const dbPath = makeDbFile();
    let nowMs = 1_000_000;

    const db1 = openRawDb(dbPath);
    const inbox1 = createClientInbox({ db: db1, ttlMs: 15 * 60_000, now: () => nowMs });
    inbox1.enqueue('phone-persist', { type: 'external-queue', mode: 'replace', tracks: [{ title: '纯音乐1' }], say: '请慢听' });
    inbox1.enqueue('phone-persist', { type: 'continue-pool', continuePool: { name: '学习池', size: 2 } });
    inbox1.enqueue('phone-persist', { type: 'client-control', command: 'auto-continue', value: true });
    inbox1.enqueue('phone-persist', { type: 'host-reply', text: '祝修改顺利' });
    expect(inbox1.pendingCount('phone-persist')).toBe(4);
    db1.close();

    // 模拟进程重启：时间流逝 1 分钟后打开新实例，pending 不清零
    nowMs += 60_000;
    const db2 = openRawDb(dbPath);
    const inbox2 = createClientInbox({ db: db2, ttlMs: 15 * 60_000, now: () => nowMs });
    expect(inbox2.pendingCount('phone-persist')).toBe(4);
    expect(inbox2.peek('phone-persist').map(e => e.type)).toEqual([
      'external-queue',
      'continue-pool',
      'client-control',
      'host-reply',
    ]);

    const drained = inbox2.drain('phone-persist');
    expect(drained).toHaveLength(4);
    expect(inbox2.pendingCount('phone-persist')).toBe(0);
    expect(db2.prepare('SELECT COUNT(*) AS n FROM client_inbox').get().n).toBe(0);
    db2.close();

    // 第三次重开库：已 drain 的记录不会复活
    const db3 = openRawDb(dbPath);
    const inbox3 = createClientInbox({ db: db3, ttlMs: 15 * 60_000, now: () => nowMs });
    expect(inbox3.pendingCount('phone-persist')).toBe(0);
    expect(inbox3.drain('phone-persist')).toEqual([]);
  });

  it('重启不延长原 TTL：部分过期剔除旧消息并更新库，全部过期在启动时自动清表', () => {
    const dbPath = makeDbFile();
    let nowMs = 1_000_000;
    const ttlMs = 10 * 60_000;

    const db1 = openRawDb(dbPath);
    const inbox1 = createClientInbox({ db: db1, ttlMs, now: () => nowMs });
    inbox1.enqueue('phone-ttl', { type: 'host-reply', text: '旧消息' });
    nowMs += 6 * 60_000;
    inbox1.enqueue('phone-ttl', { type: 'host-reply', text: '新消息' });
    db1.close();

    // 第 11 分钟重启：旧消息过期，新消息仍剩 4 分钟寿命（不会被延寿）
    nowMs += 5 * 60_000;
    const db2 = openRawDb(dbPath);
    const inbox2 = createClientInbox({ db: db2, ttlMs, now: () => nowMs });
    expect(inbox2.pendingCount('phone-ttl')).toBe(1);
    expect(inbox2.peek('phone-ttl')).toEqual([{ type: 'host-reply', text: '新消息' }]);
    const stored = db2.prepare('SELECT items_json FROM client_inbox WHERE client_id = ?').get('phone-ttl');
    expect(JSON.parse(stored.items_json)).toHaveLength(1);
    db2.close();

    // 第 17 分钟再重启：新消息也过期，启动时清掉残留行
    nowMs += 6 * 60_000;
    const db3 = openRawDb(dbPath);
    const inbox3 = createClientInbox({ db: db3, ttlMs, now: () => nowMs });
    expect(inbox3.pendingCount('phone-ttl')).toBe(0);
    expect(db3.prepare('SELECT COUNT(*) AS n FROM client_inbox').get().n).toBe(0);
  });

  it('支持跨重启队列合并、requeueFront 落盘、maxClients 淘汰删库与损坏 JSON 自愈', () => {
    const dbPath = makeDbFile();
    let nowMs = 5_000_000;

    const db1 = openRawDb(dbPath);
    const inbox1 = createClientInbox({ db: db1, maxPerClient: 3, maxClients: 2, now: () => nowMs });
    inbox1.enqueue('phone-merge', { type: 'external-queue', mode: 'replace', tracks: [{ title: 'A' }], say: '先听 A' });
    db1.close();

    // 重启后追加 append，与持久化中的 replace 合并
    nowMs += 1000;
    const db2 = openRawDb(dbPath);
    const inbox2 = createClientInbox({ db: db2, maxPerClient: 3, maxClients: 2, now: () => nowMs });
    inbox2.enqueue('phone-merge', { type: 'external-queue', mode: 'append', tracks: [{ title: 'B' }], say: '补上 B' });
    const merged = inbox2.drain('phone-merge');
    expect(merged).toHaveLength(1);
    expect(merged[0].tracks.map(t => t.title)).toEqual(['A', 'B']);
    expect(merged[0].say).toBe('补上 B');

    // requeueFront 持久化并在下次重启读回
    nowMs += 1000;
    inbox2.requeueFront('phone-merge', [{ type: 'host-reply', text: '未发尾部' }]);
    // 超出 maxClients=2 时同步清理 SQLite 中被淘汰客户端
    nowMs += 1000;
    inbox2.enqueue('phone-B', { type: 'host-reply', text: 'B-1' });
    nowMs += 1000;
    inbox2.enqueue('phone-C', { type: 'host-reply', text: 'C-1' });
    expect(db2.prepare('SELECT client_id FROM client_inbox ORDER BY client_id').all().map(r => r.client_id)).toEqual([
      'phone-B',
      'phone-C',
    ]);
    db2.close();

    // 写入损坏行验证启动容错与自动清理
    const db3 = openRawDb(dbPath);
    db3.prepare('INSERT INTO client_inbox (client_id, items_json, updated_at, expires_at) VALUES (?, ?, ?, ?)')
      .run('corrupt-client', '{not-json', nowMs, nowMs + 60_000);
    db3.prepare('INSERT INTO client_inbox (client_id, items_json, updated_at, expires_at) VALUES (?, ?, ?, ?)')
      .run('   ', '[]', nowMs, nowMs + 60_000);
    const inbox3 = createClientInbox({ db: db3, maxPerClient: 3, maxClients: 2, now: () => nowMs });
    expect(inbox3.pendingCount('phone-B')).toBe(1);
    expect(inbox3.pendingCount('phone-C')).toBe(1);
    expect(db3.prepare('SELECT client_id FROM client_inbox ORDER BY client_id').all().map(r => r.client_id)).toEqual([
      'phone-B',
      'phone-C',
    ]);
  });

  it('数据库已关闭时构造或后续 prune/enqueue 均静默降级为纯内存，不抛错也不刷 warn', () => {
    const dbPath = makeDbFile();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const db1 = openRawDb(dbPath);
      const inbox1 = createClientInbox({ db: db1 });
      db1.close();
      expect(() => inbox1.prune()).not.toThrow();
      expect(inbox1.enqueue('phone-closed', { type: 'host-reply', text: 'still-ok' })).toMatchObject({
        queued: true,
        pending: 1,
      });

      const db2 = openRawDb(dbPath);
      db2.close();
      const inbox2 = createClientInbox({ db: db2 });
      expect(inbox2.enqueue('phone-closed-init', { type: 'host-reply', text: 'ok' })).toMatchObject({
        queued: true,
        pending: 1,
      });
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('双连接写锁下 enqueue / replace / append / 淘汰 / claim / drain / requeueFront 不推进内存状态，解锁后可重试成功，未配置持久化仍正常返回 ok: true', () => {
    const memInbox = createClientInbox({ db: null });
    expect(memInbox.enqueue('phone-mem', { type: 'host-reply', text: 'mem-1' })).toMatchObject({
      ok: true,
      queued: true,
      persisted: false,
      pending: 1,
    });
    expect(memInbox.claim('phone-mem')).toMatchObject({
      ok: true,
      persisted: false,
      events: [{ type: 'host-reply', text: 'mem-1' }],
    });

    const dbPath = makeDbFile();
    let nowMs = 10_000;
    const db1 = openRawDb(dbPath);
    const inbox = createClientInbox({ db: db1, maxPerClient: 5, maxClients: 2, now: () => nowMs });

    nowMs += 100;
    inbox.enqueue('phone-old', { type: 'host-reply', text: 'old-1' });
    nowMs += 100;
    inbox.enqueue('phone-lock', { type: 'host-reply', text: 'reply-keep' });
    nowMs += 100;
    inbox.enqueue('phone-lock', { type: 'external-queue', mode: 'replace', tracks: [{ title: 'R1' }], say: '原歌单' });
    expect(inbox.pendingCount('phone-lock')).toBe(2);

    const lockDb = openRawDb(dbPath);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      lockDb.exec('BEGIN IMMEDIATE');
      try {
        nowMs += 100;
        const blockedNormal = inbox.enqueue('phone-lock', { type: 'host-reply', text: 'blocked' });
        expect(blockedNormal).toMatchObject({ ok: false, queued: false, busy: true });

        const blockedReplace = inbox.enqueue('phone-lock', {
          type: 'external-queue',
          mode: 'replace',
          tracks: [{ title: 'R2' }],
        });
        expect(blockedReplace).toMatchObject({ ok: false, queued: false, busy: true });

        const blockedAppend = inbox.enqueue('phone-lock', {
          type: 'external-queue',
          mode: 'append',
          tracks: [{ title: 'A1' }],
          say: '合并覆盖失败',
        });
        expect(blockedAppend).toMatchObject({ ok: false, queued: false, busy: true });

        const blockedEvict = inbox.enqueue('phone-new', { type: 'host-reply', text: 'evict-trigger' });
        expect(blockedEvict).toMatchObject({ ok: false, queued: false, busy: true });
        expect(inbox.pendingCount('phone-old')).toBe(1);
        expect(inbox.pendingCount('phone-new')).toBe(0);

        const blockedRequeue = inbox.requeueFront('phone-lock', [{ type: 'host-reply', text: 'front-fail' }]);
        expect(blockedRequeue).toMatchObject({ ok: false, requeued: 0, busy: true });

        const blockedClaim = inbox.claim('phone-lock');
        expect(blockedClaim).toMatchObject({ ok: false, events: [], busy: true });
        expect(inbox.drain('phone-lock')).toEqual([]);

        expect(inbox.pendingCount('phone-lock')).toBe(2);
        expect(inbox.peek('phone-lock')).toEqual([
          { type: 'host-reply', text: 'reply-keep' },
          { type: 'external-queue', mode: 'replace', tracks: [{ title: 'R1' }], say: '原歌单' },
        ]);
        expect(db1.prepare('SELECT COUNT(*) AS n FROM client_inbox WHERE client_id = ?').get('phone-lock').n).toBe(1);
      } finally {
        try { lockDb.exec('ROLLBACK'); } catch { /* ignore */ }
      }
    } finally {
      warnSpy.mockRestore();
    }

    // 解锁后重试：requeueFront 与 claim 均写库并更新内存
    const okRequeue = inbox.requeueFront('phone-lock', [{ type: 'host-reply', text: 'front-ok' }]);
    expect(okRequeue).toMatchObject({ ok: true, requeued: 1, pending: 3, persisted: true });

    const okClaim = inbox.claim('phone-lock');
    expect(okClaim.ok).toBe(true);
    expect(okClaim.persisted).toBe(true);
    expect(okClaim.events.map(e => e.type)).toEqual(['host-reply', 'host-reply', 'external-queue']);
    expect(okClaim.events[0].text).toBe('front-ok');
    expect(inbox.pendingCount('phone-lock')).toBe(0);
    expect(db1.prepare('SELECT COUNT(*) AS n FROM client_inbox WHERE client_id = ?').get('phone-lock').n).toBe(0);
    db1.close();

    // 重开库不再重放
    const db2 = openRawDb(dbPath);
    const inbox2 = createClientInbox({ db: db2, now: () => nowMs });
    expect(inbox2.pendingCount('phone-lock')).toBe(0);
    expect(inbox2.claim('phone-lock')).toMatchObject({ ok: true, events: [] });
  });
});

describe('服务端真实 HTTP + WebSocket 离线暂存与重连补发集成测试', () => {
  const activeCleanups = [];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-offline-ws-'));

  afterEach(async () => {
    while (activeCleanups.length) {
      const fn = activeCleanups.pop();
      try { await fn(); } catch { /* ignore */ }
    }
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  async function startTestServer(extraOptions = {}) {
    const db = {
      getPref: () => null,
      setPref: () => {},
      delPref: () => {},
      addPlay: vi.fn(),
      addFeedback: vi.fn(),
      addVolumeObservation: vi.fn(),
    };
    const instance = createApp({
      db,
      rootDir: tmpRoot,
      resolveTrack: vi.fn(async want => fakeSong(want.title, want.artist || '周杰伦')),
      synthesize: vi.fn(async () => null),
      wsPingIntervalMs: extraOptions.wsPingIntervalMs ?? 60_000,
      ...extraOptions,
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

    return { ...instance, baseUrl, wsUrl };
  }

  async function postJson(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  it('手机离线期间推送歌单/播控/文字回复 → 暂存不丢包、不干扰桌面与其他手机 → 重连 identify 后自动按序补发并清空', async () => {
    const srv = await startTestServer();
    srv.runtime.queue = [{ title: '电脑正在放的歌', artist: 'PC', kugouId: 'pc-1' }];
    srv.runtime.paused = false;

    // 电脑端与另一台手机 B 在线
    const desktop = await connectWs(srv.wsUrl);
    activeCleanups.push(() => desktop.close());
    await desktop.waitFor(m => m.type === 'hello');
    desktop.send({ type: 'identify', clientId: 'desktop-pc', kind: 'electron' });
    await desktop.waitFor(m => m.type === 'leader' && m.leader?.clientId === 'desktop-pc');

    const phoneB = await connectWs(srv.wsUrl);
    activeCleanups.push(() => phoneB.close());
    await phoneB.waitFor(m => m.type === 'hello');
    phoneB.send({ type: 'identify', clientId: 'phone-B', kind: 'pwa', standalone: true });
    await new Promise(r => setTimeout(r, 30));

    // 手机 A 离线：连续定向推两次 replace 歌单、一次音量控制、一次文字回复
    const q1 = await postJson(`${srv.baseUrl}/api/queue/external`, {
      targetClientId: 'phone-A',
      mode: 'replace',
      say: '旧歌单',
      tracks: [{ title: '旧曲', artist: 'A' }],
    });
    expect(q1.status).toBe(200);
    expect(q1.body.queue).toMatchObject({
      targetClientId: 'phone-A',
      delivered: 0,
      queued: true,
      pending: 1,
    });

    const q2 = await postJson(`${srv.baseUrl}/api/queue/external`, {
      targetClientId: 'phone-A',
      mode: 'replace',
      say: '给你换好了深夜爵士',
      tracks: [{ title: '夜曲', artist: '周杰伦' }, { title: '稻香', artist: '周杰伦' }],
    });
    expect(q2.body.queue).toMatchObject({
      targetClientId: 'phone-A',
      delivered: 0,
      queued: true,
      pending: 1, // 旧 replace 已被去重覆盖
    });

    const ctrl = await postJson(`${srv.baseUrl}/api/control`, {
      targetClientId: 'phone-A',
      command: 'volume',
      value: 55,
    });
    expect(ctrl.status).toBe(200);
    expect(ctrl.body).toMatchObject({
      ok: true,
      targetClientId: 'phone-A',
      delivered: 0,
      queued: true,
      pending: 2,
    });

    const reply = await postJson(`${srv.baseUrl}/api/host/reply`, {
      targetClientId: 'phone-A',
      text: '已为你备好两首夜里听的歌',
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      ok: true,
      targetClientId: 'phone-A',
      delivered: 0,
      queued: true,
      pending: 3,
    });

    // 核验跨端隔离：电脑队列未被改动，电脑与手机 B 均未收到 phone-A 的定向事件
    expect(srv.runtime.queue.map(t => t.title)).toEqual(['电脑正在放的歌']);
    expect(desktop.messages.some(m => m.type === 'external-queue' || m.type === 'host-reply')).toBe(false);
    expect(phoneB.messages.some(m => m.type === 'external-queue' || m.type === 'host-reply')).toBe(false);

    // 手机 A 重连并 identify → 自动按序补发 3 条消息
    const phoneA = await connectWs(srv.wsUrl);
    activeCleanups.push(() => phoneA.close());
    await phoneA.waitFor(m => m.type === 'hello');
    phoneA.send({ type: 'identify', clientId: 'phone-A', kind: 'pwa', standalone: true });

    const eqMsg = await phoneA.waitFor(m => m.type === 'external-queue');
    const ctrlMsg = await phoneA.waitFor(m => m.type === 'client-control');
    const replyMsg = await phoneA.waitFor(m => m.type === 'host-reply');

    expect(eqMsg.tracks.map(t => t.title)).toEqual(['夜曲', '稻香']);
    expect(eqMsg.say).toBe('给你换好了深夜爵士');
    expect(ctrlMsg).toMatchObject({ command: 'volume', value: 55 });
    expect(replyMsg.text).toBe('已为你备好两首夜里听的歌');
    expect(srv.clientInbox.pendingCount('phone-A')).toBe(0);

    // 手机 A 在线时再推送 → 即时送达 delivered=1, queued=false
    const onlinePush = await postJson(`${srv.baseUrl}/api/host/reply`, {
      targetClientId: 'phone-A',
      text: '在线即时消息',
    });
    expect(onlinePush.body).toMatchObject({ delivered: 1, queued: false, pending: 0 });
    const onlineMsg = await phoneA.waitFor(m => m.type === 'host-reply' && m.text === '在线即时消息');
    expect(onlineMsg.text).toBe('在线即时消息');

    // 客户端前台探活 ping → 服务端回复 pong
    phoneA.send({ type: 'ping', ts: Date.now() });
    const pong = await phoneA.waitFor(m => m.type === 'pong');
    expect(typeof pong.ts).toBe('number');

    // 手机 A 断线后再次重连 → 不会重复补发旧消息
    await phoneA.close();
    const phoneA2 = await connectWs(srv.wsUrl);
    activeCleanups.push(() => phoneA2.close());
    await phoneA2.waitFor(m => m.type === 'hello');
    phoneA2.send({ type: 'identify', clientId: 'phone-A', kind: 'pwa', standalone: true });
    await new Promise(r => setTimeout(r, 80));
    expect(phoneA2.messages.some(m => m.type === 'external-queue' || m.type === 'host-reply')).toBe(false);
  });

  it('离线消息超过 TTL 后手机重连不再收到过期歌单', async () => {
    let fakeNow = 2_000_000;
    const srv = await startTestServer({
      inboxTtlMs: 5_000,
      now: () => fakeNow,
    });

    const q = await postJson(`${srv.baseUrl}/api/queue/external`, {
      targetClientId: 'phone-ttl',
      mode: 'replace',
      tracks: [{ title: '过期曲', artist: 'X' }],
    });
    expect(q.body.queue).toMatchObject({ delivered: 0, queued: true, pending: 1 });

    // 时间推进超过 5 秒 TTL
    fakeNow += 6_000;

    const phone = await connectWs(srv.wsUrl);
    activeCleanups.push(() => phone.close());
    await phone.waitFor(m => m.type === 'hello');
    phone.send({ type: 'identify', clientId: 'phone-ttl', kind: 'pwa', standalone: true });
    await new Promise(r => setTimeout(r, 80));
    expect(phone.messages.some(m => m.type === 'external-queue')).toBe(false);
  });

  it('不响应心跳 pong 的半开僵死 WS 会被服务端主动回收，后续定向推歌自动落入离线暂存并在重连后补发', async () => {
    const srv = await startTestServer({ wsPingIntervalMs: 40 });

    const zombie = await new Promise((resolve, reject) => {
      const ws = new WebSocket(srv.wsUrl, { autoPong: false });
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
    activeCleanups.push(() => { try { zombie.terminate(); } catch { /* ignore */ } });
    zombie.send(JSON.stringify({ type: 'identify', clientId: 'phone-zombie', kind: 'pwa', standalone: true }));

    // 等待心跳回收关闭僵死连接
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('zombie ws was not terminated')), 1500);
      zombie.once('close', () => { clearTimeout(timer); resolve(); });
    });

    const pushed = await postJson(`${srv.baseUrl}/api/queue/external`, {
      targetClientId: 'phone-zombie',
      mode: 'replace',
      say: '僵死回收后暂存成功',
      tracks: [{ title: '晴天', artist: '周杰伦' }],
    });
    expect(pushed.status).toBe(200);
    expect(pushed.body.queue).toMatchObject({
      targetClientId: 'phone-zombie',
      delivered: 0,
      queued: true,
      pending: 1,
    });

    const reconnected = await connectWs(srv.wsUrl);
    activeCleanups.push(() => reconnected.close());
    await reconnected.waitFor(m => m.type === 'hello');
    reconnected.send({ type: 'identify', clientId: 'phone-zombie', kind: 'pwa', standalone: true });
    const replay = await reconnected.waitFor(m => m.type === 'external-queue');
    expect(replay.say).toBe('僵死回收后暂存成功');
    expect(replay.tracks.map(t => t.title)).toEqual(['晴天']);
  });
});

describe('服务端重启后 SQLite 离线暂存补发与独立端续播池恢复集成测试', () => {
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

  async function startSqliteServer(rootDir, dbPath, extraOptions = {}) {
    const db = openSqliteTestDb(dbPath);
    const instance = createApp({
      db,
      rootDir,
      resolveTrack: vi.fn(async want => fakeSong(want.title, want.artist || '纯音乐人')),
      synthesize: vi.fn(async () => null),
      wsPingIntervalMs: extraOptions.wsPingIntervalMs ?? 60_000,
      ...extraOptions,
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

  async function reqJson(url, method, body) {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  }

  it('手机离线推送队列/专属续播池/控制/say 后经历多次后端重启，pending 连续累加且重连后按序补发并可继续拉取专属续播池', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-restart-e2e-'));
    tmpDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'state.db');

    // 实例 1：手机离线时推 4 类定向事件
    const srv1 = await startSqliteServer(tmpDir, dbPath);
    const q1 = await reqJson(`${srv1.baseUrl}/api/queue/external`, 'POST', {
      targetClientId: 'phone-restart-1',
      mode: 'replace',
      say: '图书馆纯音乐准备好了',
      tracks: [{ title: '轻风', artist: '钢琴' }],
    });
    expect(q1.status).toBe(200);
    expect(q1.body.queue).toMatchObject({ targetClientId: 'phone-restart-1', delivered: 0, queued: true, pending: 1 });

    const p1 = await reqJson(`${srv1.baseUrl}/api/continue-pool`, 'PUT', {
      targetClientId: 'phone-restart-1',
      name: '手机图书馆池',
      batchSize: 2,
      tracks: [{ title: '池曲1', artist: 'A' }, { title: '池曲2', artist: 'B' }],
    });
    expect(p1.status).toBe(200);
    expect(p1.body).toMatchObject({ ok: true, targetClientId: 'phone-restart-1', delivered: 0, queued: true, pending: 2 });

    const c1 = await reqJson(`${srv1.baseUrl}/api/control`, 'POST', {
      targetClientId: 'phone-restart-1',
      command: 'auto-continue',
      value: true,
    });
    expect(c1.status).toBe(200);
    expect(c1.body).toMatchObject({ ok: true, targetClientId: 'phone-restart-1', delivered: 0, queued: true, pending: 3 });

    const r1 = await reqJson(`${srv1.baseUrl}/api/host/reply`, 'POST', {
      targetClientId: 'phone-restart-1',
      text: '已静音待命',
    });
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({ ok: true, targetClientId: 'phone-restart-1', delivered: 0, queued: true, pending: 4 });
    await srv1.stop();

    // 重启 1（实例 2）：pending 保持 4 不清零，专属续播池仍在，继续推第 5 条变成 pending: 5
    const srv2 = await startSqliteServer(tmpDir, dbPath);
    expect(srv2.clientInbox.pendingCount('phone-restart-1')).toBe(4);
    const poolGet2 = await reqJson(`${srv2.baseUrl}/api/continue-pool?targetClientId=phone-restart-1`, 'GET');
    expect(poolGet2.status).toBe(200);
    expect(poolGet2.body.continuePool).toMatchObject({ name: '手机图书馆池', size: 2 });

    const r2 = await reqJson(`${srv2.baseUrl}/api/host/reply`, 'POST', {
      targetClientId: 'phone-restart-1',
      text: '重启后追加的口播',
    });
    expect(r2.status).toBe(200);
    expect(r2.body).toMatchObject({ ok: true, targetClientId: 'phone-restart-1', delivered: 0, queued: true, pending: 5 });
    await srv2.stop();

    // 重启 2（实例 3）：桌面端先在线（隔离不被污染），手机重连 identify 后按序收到全部 5 条并能继续拉取专属续播池
    const srv3 = await startSqliteServer(tmpDir, dbPath);
    const desktop = await connectWs(srv3.wsUrl);
    activeCleanups.push(() => desktop.close());
    await desktop.waitFor(m => m.type === 'hello');
    desktop.send({ type: 'identify', clientId: 'desktop-pc', kind: 'electron' });
    await desktop.waitFor(m => m.type === 'leader' && m.leader?.clientId === 'desktop-pc');
    expect(srv3.runtime.queue).toEqual([]);
    expect(srv3.runtime.continuePool).toBeNull();

    const phone = await connectWs(srv3.wsUrl);
    activeCleanups.push(() => phone.close());
    await phone.waitFor(m => m.type === 'hello');
    phone.send({ type: 'identify', clientId: 'phone-restart-1', kind: 'pwa', standalone: true });

    const eqMsg = await phone.waitFor(m => m.type === 'external-queue');
    const poolMsg = await phone.waitFor(m => m.type === 'continue-pool');
    const ctrlMsg = await phone.waitFor(m => m.type === 'client-control');
    const replyMsg1 = await phone.waitFor(m => m.type === 'host-reply' && m.text === '已静音待命');
    const replyMsg2 = await phone.waitFor(m => m.type === 'host-reply' && m.text === '重启后追加的口播');

    expect(eqMsg.say).toBe('图书馆纯音乐准备好了');
    expect(eqMsg.tracks.map(t => t.title)).toEqual(['轻风']);
    expect(poolMsg.continuePool.name).toBe('手机图书馆池');
    expect(ctrlMsg).toMatchObject({ command: 'auto-continue', value: true });
    expect(replyMsg1.text).toBe('已静音待命');
    expect(replyMsg2.text).toBe('重启后追加的口播');
    expect(srv3.clientInbox.pendingCount('phone-restart-1')).toBe(0);
    expect(desktop.messages.some(m => m.type === 'external-queue' || m.type === 'continue-pool' || m.type === 'host-reply')).toBe(false);

    const contRes = await reqJson(`${srv3.baseUrl}/api/runtime/continue`, 'POST', {
      clientId: 'phone-restart-1',
      excludeIds: [],
    });
    expect(contRes.status).toBe(200);
    expect(contRes.body.continued).toBe(true);
    expect(contRes.body.tracks.map(t => t.title)).toEqual(['池曲1', '池曲2']);

    await phone.close();
    await desktop.close();
    await srv3.stop();

    // 重启 3（实例 4）：重连不再重复补发，删除专属续播池后重启不再复活
    const srv4 = await startSqliteServer(tmpDir, dbPath);
    const phoneAgain = await connectWs(srv4.wsUrl);
    activeCleanups.push(() => phoneAgain.close());
    await phoneAgain.waitFor(m => m.type === 'hello');
    phoneAgain.send({ type: 'identify', clientId: 'phone-restart-1', kind: 'pwa', standalone: true });
    await new Promise(r => setTimeout(r, 80));
    expect(phoneAgain.messages.some(m => m.type === 'external-queue' || m.type === 'continue-pool' || m.type === 'host-reply')).toBe(false);

    const delPool = await reqJson(`${srv4.baseUrl}/api/continue-pool?targetClientId=phone-restart-1`, 'DELETE');
    expect(delPool.status).toBe(200);
    expect(delPool.body).toEqual({ ok: true, targetClientId: 'phone-restart-1', continuePool: null });
    await phoneAgain.close();
    await srv4.stop();

    const srv5 = await startSqliteServer(tmpDir, dbPath);
    const afterDel = await reqJson(`${srv5.baseUrl}/api/continue-pool?targetClientId=phone-restart-1`, 'GET');
    expect(afterDel.status).toBe(200);
    expect(afterDel.body.continuePool).toBeNull();
    await srv5.stop();
  });

  it('跨重启超过 TTL 后手机重连不再收到过期歌单且数据库记录被清理', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-restart-ttl-'));
    tmpDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'state.db');

    let fakeNow = 2_000_000;
    const srv1 = await startSqliteServer(tmpDir, dbPath, {
      inboxTtlMs: 5_000,
      now: () => fakeNow,
    });
    const pushed = await reqJson(`${srv1.baseUrl}/api/queue/external`, 'POST', {
      targetClientId: 'phone-restart-ttl',
      mode: 'replace',
      tracks: [{ title: '会过期曲', artist: 'X' }],
    });
    expect(pushed.status).toBe(200);
    expect(pushed.body.queue).toMatchObject({ delivered: 0, queued: true, pending: 1 });
    await srv1.stop();

    fakeNow += 6_000;
    const srv2 = await startSqliteServer(tmpDir, dbPath, {
      inboxTtlMs: 5_000,
      now: () => fakeNow,
    });
    const phone = await connectWs(srv2.wsUrl);
    activeCleanups.push(() => phone.close());
    await phone.waitFor(m => m.type === 'hello');
    phone.send({ type: 'identify', clientId: 'phone-restart-ttl', kind: 'pwa', standalone: true });
    await new Promise(r => setTimeout(r, 80));
    expect(phone.messages.some(m => m.type === 'external-queue')).toBe(false);
    expect(srv2.db.raw.prepare('SELECT COUNT(*) AS n FROM client_inbox').get().n).toBe(0);
    await phone.close();
    await srv2.stop();
  });

  function openLockDb(dbPath) {
    const lockRaw = new DatabaseSync(dbPath);
    const cleanup = () => {
      try { lockRaw.exec('ROLLBACK'); } catch { /* ignore */ }
      try { lockRaw.close(); } catch { /* ignore */ }
    };
    activeCleanups.push(cleanup);
    return {
      lock: () => lockRaw.exec('BEGIN IMMEDIATE'),
      unlock: () => { try { lockRaw.exec('ROLLBACK'); } catch { /* ignore */ } },
      close: cleanup,
    };
  }

  it('P1-1：写锁下 identify 不提前发送，解锁有限重试补发一次且重启不重发；超限停发后重连补发一次', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-lock-flush-'));
    tmpDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'state.db');
    const lockDb = openLockDb(dbPath);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      // 场景 A：离线专属池 + next 在写锁下 identify 不发送，解锁后有限重试补发一次，重启不重发
      const srv1 = await startSqliteServer(tmpDir, dbPath, {
        inboxFlushRetryDelaysMs: [20, 40, 80],
      });
      const poolPut = await reqJson(`${srv1.baseUrl}/api/continue-pool`, 'PUT', {
        targetClientId: 'phone-lock-retry',
        name: '锁测试池',
        tracks: [{ title: '锁池1' }, { title: '锁池2' }],
      });
      expect(poolPut.status).toBe(200);
      const ctrlPost = await reqJson(`${srv1.baseUrl}/api/control`, 'POST', {
        targetClientId: 'phone-lock-retry',
        command: 'next',
      });
      expect(ctrlPost.status).toBe(200);
      expect(ctrlPost.body.pending).toBe(2);

      lockDb.lock();
      const phoneA = await connectWs(srv1.wsUrl);
      activeCleanups.push(() => phoneA.close());
      await phoneA.waitFor(m => m.type === 'hello');
      phoneA.send({ type: 'identify', clientId: 'phone-lock-retry', kind: 'pwa', standalone: true });
      await new Promise(r => setTimeout(r, 45));

      // 写锁期间：未收到任何离线消息，内存与数据库均保留 2 条待发
      expect(phoneA.messages.some(m => m.type === 'continue-pool' || m.type === 'client-control')).toBe(false);
      expect(srv1.clientInbox.pendingCount('phone-lock-retry')).toBe(2);
      expect(srv1.db.raw.prepare('SELECT COUNT(*) AS n FROM client_inbox WHERE client_id = ?').get('phone-lock-retry').n).toBe(1);

      // 释放写锁后：有限重试自动补发且仅补发 1 次
      lockDb.unlock();
      const replayedPool = await phoneA.waitFor(m => m.type === 'continue-pool');
      const replayedNext = await phoneA.waitFor(m => m.type === 'client-control' && m.command === 'next');
      expect(replayedPool.continuePool.name).toBe('锁测试池');
      expect(replayedNext.command).toBe('next');
      await new Promise(r => setTimeout(r, 60));
      expect(phoneA.messages.filter(m => m.type === 'client-control' && m.command === 'next')).toHaveLength(1);
      expect(srv1.clientInbox.pendingCount('phone-lock-retry')).toBe(0);
      expect(srv1.db.raw.prepare('SELECT COUNT(*) AS n FROM client_inbox WHERE client_id = ?').get('phone-lock-retry').n).toBe(0);

      await phoneA.close();
      await srv1.stop();

      // 重启后再连：不重发
      const srv2 = await startSqliteServer(tmpDir, dbPath);
      const phoneA2 = await connectWs(srv2.wsUrl);
      activeCleanups.push(() => phoneA2.close());
      await phoneA2.waitFor(m => m.type === 'hello');
      phoneA2.send({ type: 'identify', clientId: 'phone-lock-retry', kind: 'pwa', standalone: true });
      await new Promise(r => setTimeout(r, 80));
      expect(phoneA2.messages.some(m => m.type === 'continue-pool' || m.type === 'client-control')).toBe(false);
      await phoneA2.close();
      await srv2.stop();

      // 场景 B：写锁持续超过重试上限后停止重试，解锁后重连补发一次、再重启不重发
      const srv3 = await startSqliteServer(tmpDir, dbPath, {
        inboxFlushRetryDelaysMs: [15, 25],
      });
      const ctrl2 = await reqJson(`${srv3.baseUrl}/api/control`, 'POST', {
        targetClientId: 'phone-lock-exhaust',
        command: 'next',
      });
      expect(ctrl2.status).toBe(200);
      expect(ctrl2.body.pending).toBe(1);

      lockDb.lock();
      const phoneB1 = await connectWs(srv3.wsUrl);
      activeCleanups.push(() => phoneB1.close());
      await phoneB1.waitFor(m => m.type === 'hello');
      phoneB1.send({ type: 'identify', clientId: 'phone-lock-exhaust', kind: 'pwa', standalone: true });
      await new Promise(r => setTimeout(r, 90));
      expect(phoneB1.messages.some(m => m.type === 'client-control')).toBe(false);
      expect(srv3.clientInbox.pendingCount('phone-lock-exhaust')).toBe(1);

      await phoneB1.close();
      lockDb.unlock();
      await new Promise(r => setTimeout(r, 30));

      const phoneB2 = await connectWs(srv3.wsUrl);
      activeCleanups.push(() => phoneB2.close());
      await phoneB2.waitFor(m => m.type === 'hello');
      phoneB2.send({ type: 'identify', clientId: 'phone-lock-exhaust', kind: 'pwa', standalone: true });
      const nextOnce = await phoneB2.waitFor(m => m.type === 'client-control' && m.command === 'next');
      expect(nextOnce.command).toBe('next');
      expect(srv3.clientInbox.pendingCount('phone-lock-exhaust')).toBe(0);
      await phoneB2.close();
      await srv3.stop();

      const srv4 = await startSqliteServer(tmpDir, dbPath);
      const phoneB3 = await connectWs(srv4.wsUrl);
      activeCleanups.push(() => phoneB3.close());
      await phoneB3.waitFor(m => m.type === 'hello');
      phoneB3.send({ type: 'identify', clientId: 'phone-lock-exhaust', kind: 'pwa', standalone: true });
      await new Promise(r => setTimeout(r, 80));
      expect(phoneB3.messages.some(m => m.type === 'client-control')).toBe(false);
      await phoneB3.close();
      await srv4.stop();
    } finally {
      lockDb.close();
      warnSpy.mockRestore();
    }
  });

  it('P1-1：写锁下 DELETE/PUT 专属池、离线入队/替换及续播推进均返回 503 且不推进内存，解锁重试后状态一致且删除不复活', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-lock-api-'));
    tmpDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'state.db');
    const lockDb = openLockDb(dbPath);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const srv1 = await startSqliteServer(tmpDir, dbPath);
      const putOk = await reqJson(`${srv1.baseUrl}/api/continue-pool`, 'PUT', {
        targetClientId: 'phone-pool-lock',
        name: '原始专属池',
        loop: false,
        batchSize: 1,
        tracks: [{ title: '锁池A' }, { title: '锁池B' }],
      });
      expect(putOk.status).toBe(200);
      const eqOk = await reqJson(`${srv1.baseUrl}/api/queue/external`, 'POST', {
        targetClientId: 'phone-pool-lock',
        mode: 'replace',
        tracks: [{ title: '锁前曲' }],
      });
      expect(eqOk.status).toBe(200);
      const inboxSnapshotBefore = structuredClone(srv1.clientInbox.peek('phone-pool-lock'));

      lockDb.lock();

      const delFail = await reqJson(`${srv1.baseUrl}/api/continue-pool?targetClientId=phone-pool-lock`, 'DELETE');
      expect(delFail.status).toBe(503);
      expect(delFail.body.ok).toBe(false);

      const getAfterDelFail = await reqJson(`${srv1.baseUrl}/api/continue-pool?targetClientId=phone-pool-lock`, 'GET');
      expect(getAfterDelFail.status).toBe(200);
      expect(getAfterDelFail.body.continuePool.tracks.map(t => t.title)).toEqual(['锁池A', '锁池B']);

      const putFail = await reqJson(`${srv1.baseUrl}/api/continue-pool`, 'PUT', {
        targetClientId: 'phone-pool-lock',
        name: '失败替换池',
        tracks: [{ title: '篡改曲' }],
      });
      expect(putFail.status).toBe(503);
      expect(putFail.body.ok).toBe(false);

      const getAfterPutFail = await reqJson(`${srv1.baseUrl}/api/continue-pool?targetClientId=phone-pool-lock`, 'GET');
      expect(getAfterPutFail.body.continuePool).toMatchObject({ name: '原始专属池', size: 2 });
      expect(getAfterPutFail.body.continuePool.tracks.map(t => t.title)).toEqual(['锁池A', '锁池B']);

      const ctrlFail = await reqJson(`${srv1.baseUrl}/api/control`, 'POST', {
        targetClientId: 'phone-pool-lock',
        command: 'next',
      });
      expect(ctrlFail.status).toBe(503);
      expect(ctrlFail.body).toMatchObject({ ok: false, queued: false });

      const replyFail = await reqJson(`${srv1.baseUrl}/api/host/reply`, 'POST', {
        targetClientId: 'phone-pool-lock',
        text: '锁住的回复',
      });
      expect(replyFail.status).toBe(503);
      expect(replyFail.body).toMatchObject({ ok: false, queued: false });

      const eqFail = await reqJson(`${srv1.baseUrl}/api/queue/external`, 'POST', {
        targetClientId: 'phone-pool-lock',
        mode: 'replace',
        tracks: [{ title: '锁住的新歌单' }],
      });
      expect(eqFail.status).toBe(503);
      expect(eqFail.body.ok).toBe(false);
      expect(eqFail.body.queue).toMatchObject({ queued: false, delivered: 0 });
      expect(srv1.clientInbox.peek('phone-pool-lock')).toEqual(inboxSnapshotBefore);

      const contFail = await reqJson(`${srv1.baseUrl}/api/runtime/continue`, 'POST', {
        clientId: 'phone-pool-lock',
      });
      expect(contFail.status).toBe(503);
      expect(contFail.body.ok).toBe(false);
      const getAfterContFail = await reqJson(`${srv1.baseUrl}/api/continue-pool?targetClientId=phone-pool-lock`, 'GET');
      expect(getAfterContFail.body.continuePool).toMatchObject({ cursor: 0, continuedCount: 0 });

      // 解锁后重试续播与删除均成功，且重启不再复活
      lockDb.unlock();
      const contRetry = await reqJson(`${srv1.baseUrl}/api/runtime/continue`, 'POST', {
        clientId: 'phone-pool-lock',
      });
      expect(contRetry.status).toBe(200);
      expect(contRetry.body.continued).toBe(true);
      expect(contRetry.body.tracks.map(t => t.title)).toEqual(['锁池A']);

      const delRetry = await reqJson(`${srv1.baseUrl}/api/continue-pool?targetClientId=phone-pool-lock`, 'DELETE');
      expect(delRetry.status).toBe(200);
      expect(delRetry.body).toEqual({ ok: true, targetClientId: 'phone-pool-lock', continuePool: null });
      await srv1.stop();

      const srv2 = await startSqliteServer(tmpDir, dbPath);
      const getAfterRestart = await reqJson(`${srv2.baseUrl}/api/continue-pool?targetClientId=phone-pool-lock`, 'GET');
      expect(getAfterRestart.status).toBe(200);
      expect(getAfterRestart.body.continuePool).toBeNull();
      await srv2.stop();
    } finally {
      lockDb.close();
      warnSpy.mockRestore();
    }
  });

  it('P1-2：非循环专属池取 A 后重启接 B、耗尽及扫描耗尽后重启仍耗尽，且全局池零污染', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-cursor-seq-'));
    tmpDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'state.db');

    // 场景 A：顺序非循环，仅传 clientId 跨重启推进游标
    const srv1 = await startSqliteServer(tmpDir, dbPath);
    const globalPut = await reqJson(`${srv1.baseUrl}/api/continue-pool`, 'PUT', {
      name: '桌面全局池',
      tracks: [{ title: '全局1' }, { title: '全局2' }],
    });
    expect(globalPut.status).toBe(200);

    const seqPut = await reqJson(`${srv1.baseUrl}/api/continue-pool`, 'PUT', {
      targetClientId: 'phone-cursor-seq',
      name: '顺序非循环专属池',
      loop: false,
      shuffle: false,
      batchSize: 1,
      tracks: [{ title: 'A' }, { title: 'B' }],
    });
    expect(seqPut.status).toBe(200);

    const pull1 = await reqJson(`${srv1.baseUrl}/api/runtime/continue`, 'POST', {
      clientId: 'phone-cursor-seq',
    });
    expect(pull1.status).toBe(200);
    expect(pull1.body.continued).toBe(true);
    expect(pull1.body.tracks.map(t => t.title)).toEqual(['A']);
    expect(pull1.body.continuePool).toMatchObject({
      cursor: 1,
      remaining: 1,
      continuedCount: 1,
      active: true,
      lastContinuedAt: expect.any(String),
    });
    const firstContinuedAt = pull1.body.continuePool.lastContinuedAt;
    expect(srv1.runtime.continuePool).toMatchObject({ cursor: 0, continuedCount: 0 });
    await srv1.stop();

    // 重启 1：继续取到 B，再拉取即 pool_exhausted
    const srv2 = await startSqliteServer(tmpDir, dbPath);
    expect(srv2.runtime.continuePool).toMatchObject({ cursor: 0, continuedCount: 0 });
    const get2 = await reqJson(`${srv2.baseUrl}/api/continue-pool?targetClientId=phone-cursor-seq`, 'GET');
    expect(get2.body.continuePool).toMatchObject({
      cursor: 1,
      remaining: 1,
      continuedCount: 1,
      active: true,
      lastContinuedAt: firstContinuedAt,
    });

    const pull2 = await reqJson(`${srv2.baseUrl}/api/runtime/continue`, 'POST', {
      clientId: 'phone-cursor-seq',
    });
    expect(pull2.status).toBe(200);
    expect(pull2.body.continued).toBe(true);
    expect(pull2.body.tracks.map(t => t.title)).toEqual(['B']);
    expect(pull2.body.continuePool).toMatchObject({
      cursor: 2,
      remaining: 0,
      continuedCount: 2,
      active: false,
      lastContinuedAt: expect.any(String),
    });
    const secondContinuedAt = pull2.body.continuePool.lastContinuedAt;

    const pull3 = await reqJson(`${srv2.baseUrl}/api/runtime/continue`, 'POST', {
      clientId: 'phone-cursor-seq',
    });
    expect(pull3.status).toBe(200);
    expect(pull3.body).toMatchObject({ continued: false, tracks: [], reason: 'pool_exhausted' });
    expect(srv2.runtime.continuePool).toMatchObject({ cursor: 0, continuedCount: 0 });
    await srv2.stop();

    // 重启 2：耗尽后重启仍返回 pool_exhausted，绝不回到第一首 A
    const srv3 = await startSqliteServer(tmpDir, dbPath);
    const pullAfterRestart = await reqJson(`${srv3.baseUrl}/api/runtime/continue`, 'POST', {
      clientId: 'phone-cursor-seq',
    });
    expect(pullAfterRestart.status).toBe(200);
    expect(pullAfterRestart.body).toMatchObject({
      continued: false,
      tracks: [],
      reason: 'pool_exhausted',
      continuePool: {
        cursor: 2,
        remaining: 0,
        continuedCount: 2,
        active: false,
        lastContinuedAt: secondContinuedAt,
      },
    });
    expect(srv3.runtime.continuePool).toMatchObject({ cursor: 0, continuedCount: 0 });

    // 场景 B：扫描后直接耗尽（picked=0, cursor=total）也持久化，重启后不回退
    await reqJson(`${srv3.baseUrl}/api/continue-pool`, 'PUT', {
      targetClientId: 'phone-scan-exhaust',
      loop: false,
      shuffle: false,
      batchSize: 1,
      tracks: [{ title: 'A' }, { title: 'B' }],
    });
    const scanExhaust = await reqJson(`${srv3.baseUrl}/api/runtime/continue`, 'POST', {
      clientId: 'phone-scan-exhaust',
      excludeIds: ['hash-A', 'hash-B'],
    });
    expect(scanExhaust.status).toBe(200);
    expect(scanExhaust.body).toMatchObject({
      continued: false,
      tracks: [],
      reason: 'pool_exhausted',
      continuePool: { cursor: 2, remaining: 0, continuedCount: 0, active: false },
    });
    await srv3.stop();

    const srv4 = await startSqliteServer(tmpDir, dbPath);
    const afterScanRestart = await reqJson(`${srv4.baseUrl}/api/runtime/continue`, 'POST', {
      clientId: 'phone-scan-exhaust',
    });
    expect(afterScanRestart.status).toBe(200);
    expect(afterScanRestart.body).toMatchObject({
      continued: false,
      tracks: [],
      reason: 'pool_exhausted',
      continuePool: { cursor: 2, remaining: 0, continuedCount: 0, active: false },
    });
    await srv4.stop();
  });

  it('P1-2：随机专属池洗牌顺序与循环绕回新顺序跨重启严格保持', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-shuffle-persist-'));
    tmpDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'state.db');

    // 实例 1：使用固定 random = () => 0 打乱顺序
    const srv1 = await startSqliteServer(tmpDir, dbPath, { random: () => 0 });
    await reqJson(`${srv1.baseUrl}/api/continue-pool`, 'PUT', {
      targetClientId: 'phone-shuffle-persist',
      loop: false,
      shuffle: true,
      batchSize: 1,
      tracks: [{ title: 'S1' }, { title: 'S2' }, { title: 'S3' }, { title: 'S4' }],
    });
    const initView = await reqJson(`${srv1.baseUrl}/api/continue-pool?targetClientId=phone-shuffle-persist`, 'GET');
    const expectedOrder = initView.body.continuePool.tracks.map(t => t.title);
    expect(expectedOrder).not.toEqual(['S1', 'S2', 'S3', 'S4']);

    const p1 = await reqJson(`${srv1.baseUrl}/api/runtime/continue`, 'POST', { clientId: 'phone-shuffle-persist' });
    expect(p1.body.tracks.map(t => t.title)).toEqual([expectedOrder[0]]);

    // 循环随机池：取满 3 首触发绕回洗牌形成第 2 轮顺序
    await reqJson(`${srv1.baseUrl}/api/continue-pool`, 'PUT', {
      targetClientId: 'phone-shuffle-loop',
      loop: true,
      shuffle: true,
      batchSize: 1,
      tracks: [{ title: 'R1' }, { title: 'R2' }, { title: 'R3' }],
    });
    for (let i = 0; i < 3; i += 1) {
      const r = await reqJson(`${srv1.baseUrl}/api/runtime/continue`, 'POST', { clientId: 'phone-shuffle-loop' });
      expect(r.body.continued).toBe(true);
    }
    const round2View = await reqJson(`${srv1.baseUrl}/api/continue-pool?targetClientId=phone-shuffle-loop`, 'GET');
    const round2Order = round2View.body.continuePool.tracks.map(t => t.title);
    expect(round2View.body.continuePool.cursor).toBe(0);
    await srv1.stop();

    // 重启后换用不同的 random 函数：已落盘的顺序绝不能被重新洗牌覆盖
    const srv2 = await startSqliteServer(tmpDir, dbPath, { random: () => 0.5 });
    const p2 = await reqJson(`${srv2.baseUrl}/api/runtime/continue`, 'POST', { clientId: 'phone-shuffle-persist' });
    expect(p2.body.tracks.map(t => t.title)).toEqual([expectedOrder[1]]);

    const l1 = await reqJson(`${srv2.baseUrl}/api/runtime/continue`, 'POST', { clientId: 'phone-shuffle-loop' });
    const l2 = await reqJson(`${srv2.baseUrl}/api/runtime/continue`, 'POST', { clientId: 'phone-shuffle-loop' });
    expect([l1.body.tracks[0].title, l2.body.tracks[0].title]).toEqual([round2Order[0], round2Order[1]]);
    await srv2.stop();

    const srv3 = await startSqliteServer(tmpDir, dbPath, { random: () => 0.9 });
    const p3 = await reqJson(`${srv3.baseUrl}/api/runtime/continue`, 'POST', { clientId: 'phone-shuffle-persist' });
    const p4 = await reqJson(`${srv3.baseUrl}/api/runtime/continue`, 'POST', { clientId: 'phone-shuffle-persist' });
    expect(p3.body.tracks.map(t => t.title)).toEqual([expectedOrder[2]]);
    expect(p4.body.tracks.map(t => t.title)).toEqual([expectedOrder[3]]);
    await srv3.stop();

    const srv4 = await startSqliteServer(tmpDir, dbPath);
    const p5 = await reqJson(`${srv4.baseUrl}/api/runtime/continue`, 'POST', { clientId: 'phone-shuffle-persist' });
    expect(p5.body).toMatchObject({ continued: false, tracks: [], reason: 'pool_exhausted' });
    await srv4.stop();
  });

  it('P2：离线专属池变更通知写 client_inbox 失败时事务回滚专属池；补发前按当前权威池校正元数据', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-r2-p2-'));
    tmpDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'state.db');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const srv1 = await startSqliteServer(tmpDir, dbPath);
      const putOne = await reqJson(`${srv1.baseUrl}/api/continue-pool`, 'PUT', {
        targetClientId: 'phone-p2-tx',
        name: 'one',
        tracks: [{ title: '旧曲一' }],
      });
      expect(putOne.status).toBe(200);
      expect(putOne.body).toMatchObject({ ok: true, queued: true, pending: 1 });

      // 仅对 client_inbox 注入写失败（client_continue_pools 仍可写）
      srv1.db.raw.exec(`
        CREATE TRIGGER fail_inbox_insert BEFORE INSERT ON client_inbox
        BEGIN
          SELECT RAISE(ABORT, 'simulated inbox write failure');
        END;
        CREATE TRIGGER fail_inbox_update BEFORE UPDATE ON client_inbox
        BEGIN
          SELECT RAISE(ABORT, 'simulated inbox write failure');
        END;
      `);

      const putTwoFail = await reqJson(`${srv1.baseUrl}/api/continue-pool`, 'PUT', {
        targetClientId: 'phone-p2-tx',
        name: 'two',
        tracks: [{ title: '新曲二' }],
      });
      expect(putTwoFail.status).toBe(500);
      expect(putTwoFail.body.ok).toBe(false);

      const getAfterPutFail = await reqJson(`${srv1.baseUrl}/api/continue-pool?targetClientId=phone-p2-tx`, 'GET');
      expect(getAfterPutFail.body.continuePool).toMatchObject({ name: 'one', size: 1 });
      expect(getAfterPutFail.body.continuePool.tracks.map(t => t.title)).toEqual(['旧曲一']);

      const delFail = await reqJson(`${srv1.baseUrl}/api/continue-pool?targetClientId=phone-p2-tx`, 'DELETE');
      expect(delFail.status).toBe(500);
      expect(delFail.body.ok).toBe(false);

      const getAfterDelFail = await reqJson(`${srv1.baseUrl}/api/continue-pool?targetClientId=phone-p2-tx`, 'GET');
      expect(getAfterDelFail.body.continuePool).toMatchObject({ name: 'one', size: 1 });

      // 移除故障触发器后重试均成功
      srv1.db.raw.exec('DROP TRIGGER fail_inbox_insert; DROP TRIGGER fail_inbox_update;');
      const putTwoOk = await reqJson(`${srv1.baseUrl}/api/continue-pool`, 'PUT', {
        targetClientId: 'phone-p2-tx',
        name: 'two',
        tracks: [{ title: '新曲二' }],
      });
      expect(putTwoOk.status).toBe(200);
      const delOk = await reqJson(`${srv1.baseUrl}/api/continue-pool?targetClientId=phone-p2-tx`, 'DELETE');
      expect(delOk.status).toBe(200);
      await srv1.stop();

      // 纵深防御：若 client_inbox 中存在陈旧 continue-pool，重连补发前按当前权威池校正为 null / live-two
      const futureExp = Date.now() + 600_000;
      const rawDb = openSqliteTestDb(dbPath);
      rawDb.raw.prepare(`
        INSERT INTO client_inbox (client_id, items_json, updated_at, expires_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(client_id) DO UPDATE SET
          items_json = excluded.items_json,
          updated_at = excluded.updated_at,
          expires_at = excluded.expires_at
      `).run(
        'phone-stale-empty',
        JSON.stringify([{
          event: { type: 'continue-pool', targetClientId: 'phone-stale-empty', continuePool: { name: 'stale-one', size: 1 } },
          queuedAt: Date.now(),
          expiresAt: futureExp,
        }]),
        Date.now(),
        futureExp,
      );
      rawDb.close();

      const srv2 = await startSqliteServer(tmpDir, dbPath);
      const phoneEmpty = await connectWs(srv2.wsUrl);
      activeCleanups.push(() => phoneEmpty.close());
      await phoneEmpty.waitFor(m => m.type === 'hello');
      phoneEmpty.send({ type: 'identify', clientId: 'phone-stale-empty', kind: 'pwa', standalone: true });
      const correctedEmpty = await phoneEmpty.waitFor(m => m.type === 'continue-pool');
      expect(correctedEmpty.continuePool).toBeNull();
      await phoneEmpty.close();

      await reqJson(`${srv2.baseUrl}/api/continue-pool`, 'PUT', {
        targetClientId: 'phone-stale-live',
        name: 'live-two',
        tracks: [{ title: '权威曲' }],
      });
      // 手动将信箱里的通知篡改回 stale-one 模拟旧通知残留
      srv2.db.raw.prepare('UPDATE client_inbox SET items_json = ? WHERE client_id = ?').run(
        JSON.stringify([{
          event: { type: 'continue-pool', targetClientId: 'phone-stale-live', continuePool: { name: 'stale-one', size: 1 } },
          queuedAt: Date.now(),
          expiresAt: futureExp,
        }]),
        'phone-stale-live',
      );
      await srv2.stop();

      const srv3 = await startSqliteServer(tmpDir, dbPath);
      const phoneLive = await connectWs(srv3.wsUrl);
      activeCleanups.push(() => phoneLive.close());
      await phoneLive.waitFor(m => m.type === 'hello');
      phoneLive.send({ type: 'identify', clientId: 'phone-stale-live', kind: 'pwa', standalone: true });
      const correctedLive = await phoneLive.waitFor(m => m.type === 'continue-pool');
      expect(correctedLive.continuePool).toMatchObject({ name: 'live-two', size: 1 });
      await phoneLive.close();
      await srv3.stop();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('手机端 PWA 静音保活、Media Session 隔离与 sessionStorage clientId', () => {
  it('buildSilentKeepaliveWavDataUrl 生成合法 8-bit 静音 PCM WAV 且被 isPlaceholderAudioSrc 识别', () => {
    const url = buildSilentKeepaliveWavDataUrl({ durationSec: 1, sampleRate: 8000 });
    expect(url.startsWith('data:audio/wav;base64,')).toBe(true);
    const bytes = Buffer.from(url.slice('data:audio/wav;base64,'.length), 'base64');
    expect(bytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(bytes.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(bytes.length).toBe(44 + 8000);
    // PCM 采样区全为 0x80（绝对静音零点）
    expect(bytes[44]).toBe(0x80);
    expect(bytes[bytes.length - 1]).toBe(0x80);
    expect(isPlaceholderAudioSrc(SILENT_UNLOCK_WAV)).toBe(true);
    expect(isPlaceholderAudioSrc(getSilentKeepaliveWavDataUrl())).toBe(true);
    expect(isPlaceholderAudioSrc('/api/proxy?u=https%3A%2F%2Fcdn.kugou.com%2Fa.mp3')).toBe(false);
  });

  it('waitKeepalive 仅在手机独立端且无真实曲目播放时启动，超时自动释放，收到新歌无缝交棒', async () => {
    const timers = new Map();
    let nextTimerId = 1;
    const setTimer = (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    };
    const clearTimer = id => timers.delete(id);

    const audio = {
      src: '',
      loop: false,
      muted: true,
      paused: true,
      ended: false,
      dataset: {},
      getAttribute(name) { return name === 'src' ? this.src : null; },
      removeAttribute(name) { if (name === 'src') this.src = ''; },
      load: vi.fn(),
      play: vi.fn(() => { audio.paused = false; return Promise.resolve(); }),
      pause: vi.fn(() => { audio.paused = true; }),
    };

    // 桌面端（canActivate=false）不启动
    const desktopKa = createWaitKeepalive({
      getAudio: () => audio,
      canActivate: () => false,
    });
    expect(desktopKa.start()).toBe(false);
    expect(audio.play).not.toHaveBeenCalled();

    // 真实曲目已在播放时不打断
    audio.src = '/api/proxy?u=real.mp3';
    audio.paused = false;
    const playingKa = createWaitKeepalive({
      getAudio: () => audio,
      canActivate: () => true,
      isRealAudioPlaying: () => true,
    });
    expect(playingKa.start()).toBe(false);
    expect(audio.src).toBe('/api/proxy?u=real.mp3');

    // 空闲手机端启动保活
    audio.src = '';
    audio.paused = true;
    const onActivated = vi.fn();
    const mobileKa = createWaitKeepalive({
      getAudio: () => audio,
      canActivate: () => true,
      isRealAudioPlaying: () => false,
      onActivated,
      timeoutMs: 120_000,
      setTimer,
      clearTimer,
    });

    expect(mobileKa.start()).toBe(true);
    expect(mobileKa.isActive()).toBe(true);
    expect(audio.dataset.keepalive).toBe('true');
    expect(audio.loop).toBe(true);
    expect(audio.muted).toBe(false);
    expect(isPlaceholderAudioSrc(audio.src)).toBe(true);
    expect(audio.play).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(onActivated).toHaveBeenCalledTimes(1);
    expect(timers.size).toBe(1);

    // 触发超时自动释放
    const [{ fn: fireTimeout }] = [...timers.values()];
    fireTimeout();
    expect(mobileKa.isActive()).toBe(false);
    expect(audio.loop).toBe(false);
    expect(audio.dataset.keepalive).toBeUndefined();
    expect(audio.paused).toBe(true);
    expect(audio.src).toBe('');
    expect(audio.load).toHaveBeenCalledTimes(1);

    // 再次启动并模拟收到新歌无缝交棒 stop({ pause: false })
    expect(mobileKa.start()).toBe(true);
    mobileKa.stop({ pause: false });
    expect(mobileKa.isActive()).toBe(false);
    expect(audio.loop).toBe(false);
    expect(audio.dataset.keepalive).toBeUndefined();
    expect(audio.pause).toHaveBeenCalledTimes(1); // 交棒不额外调用 pause
  });

  it('waitKeepalive 未激活且真实曲目正在播放时，stop({ pause: true }) 不得误停真实音频或改写 loop', () => {
    const audio = {
      src: '/api/proxy?u=https%3A%2F%2Fcdn.kugou.com%2Freal.mp3',
      loop: true,
      muted: false,
      paused: false,
      ended: false,
      dataset: {},
      getAttribute(name) { return name === 'src' ? this.src : null; },
      removeAttribute: vi.fn(),
      load: vi.fn(),
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(() => { audio.paused = true; }),
    };

    const ka = createWaitKeepalive({
      getAudio: () => audio,
      canActivate: () => false,
    });
    expect(ka.stop({ pause: true })).toBe(false);
    expect(audio.pause).not.toHaveBeenCalled();
    expect(audio.paused).toBe(false);
    expect(audio.loop).toBe(true);
    expect(audio.src).toBe('/api/proxy?u=https%3A%2F%2Fcdn.kugou.com%2Freal.mp3');
    expect(audio.removeAttribute).not.toHaveBeenCalled();
  });

  it('Media Session 忽略 data-keepalive="true" 的静音保活音频，不霸占锁屏播放态', () => {
    const listeners = {};
    const doc = {
      addEventListener(type, fn) {
        listeners[type] = listeners[type] || [];
        listeners[type].push(fn);
      },
    };
    const session = {
      metadata: null,
      playbackState: 'none',
      setActionHandler: vi.fn(),
      setPositionState: vi.fn(),
    };
    bindMediaSession({
      document: doc,
      window: { addEventListener() {} },
      navigator: { mediaSession: session },
      postControl: () => {},
    });

    const keepaliveAudio = {
      tagName: 'AUDIO',
      dataset: { keepalive: 'true' },
      duration: 1,
      currentTime: 0.2,
      playbackRate: 1,
      paused: false,
      ended: false,
    };
    for (const fn of listeners.play || []) fn({ type: 'play', target: keepaliveAudio });
    for (const fn of listeners.loadedmetadata || []) fn({ type: 'loadedmetadata', target: keepaliveAudio });
    expect(session.playbackState).toBe('none');
    expect(session.setPositionState).not.toHaveBeenCalled();

    // 真实曲目正常上报 playing 与进度
    const realAudio = { ...keepaliveAudio, dataset: {}, duration: 200, currentTime: 10 };
    for (const fn of listeners.play || []) fn({ type: 'play', target: realAudio });
    expect(session.playbackState).toBe('playing');
    expect(session.setPositionState).toHaveBeenCalledWith({ duration: 200, playbackRate: 1, position: 10 });
  });

  it('getClientId 经由按标签页隔离的 sessionStorage 在重载后保持同一 ID（不写 localStorage）', () => {
    const store = new Map();
    const origId = globalThis.__claudioClientId;
    const origSession = globalThis.sessionStorage;
    try {
      delete globalThis.__claudioClientId;
      Object.defineProperty(globalThis, 'sessionStorage', {
        configurable: true,
        value: {
          getItem: k => (store.has(k) ? store.get(k) : null),
          setItem: (k, v) => store.set(k, String(v)),
        },
      });
      const first = getClientId();
      expect(first).toBeTruthy();
      expect(store.get('claudio_client_id')).toBe(first);

      // 模拟手机切后台后标签页被系统重载：内存清空但同标签页 sessionStorage 保留
      delete globalThis.__claudioClientId;
      const afterReload = getClientId();
      expect(afterReload).toBe(first);
    } finally {
      if (origId === undefined) delete globalThis.__claudioClientId;
      else globalThis.__claudioClientId = origId;
      if (origSession === undefined) delete globalThis.sessionStorage;
      else Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: origSession });
    }
  });

  it('player.js 与 app.js 具备点歌保活交棒、切回前台探活及防止 /api/now 覆盖手机补发队列的护栏', () => {
    const playerSrc = [
      fs.readFileSync('./pwa/views/player.js', 'utf8'),
      fs.readFileSync('./pwa/player-host.js', 'utf8'),
    ].join('\n');
    const appSrc = fs.readFileSync('./pwa/app.js', 'utf8');
    expect(playerSrc).toContain('waitKeepalive.start()');
    expect(playerSrc).toContain('waitKeepalive.stop({ pause: false })');
    expect(playerSrc).toContain('isStandaloneDirectSession');
    // bootCurrent 在 await r.json() 之后再次检查，避免桌面 /api/now 覆盖重连补发的手机队列
    const bootIdx = playerSrc.indexOf('async function bootCurrent(');
    const bootBody = playerSrc.slice(bootIdx);
    const jsonIdx = bootBody.indexOf('await r.json()');
    const guardAfterJson = bootBody.indexOf('isStandaloneDirectSession', jsonIdx);
    expect(jsonIdx).toBeGreaterThan(-1);
    expect(guardAfterJson).toBeGreaterThan(jsonIdx);
    // app.js 切回前台时对半开连接发 ping 探活
    expect(appSrc).toContain("type: 'ping'");
    expect(appSrc).toContain("evt.type === 'pong'");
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
  const el = {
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
      const list = [...(listeners.get(event.type) || [])];
      for (const fn of list) fn(event);
      return true;
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    querySelectorAll: () => [],
    closest: () => null,
    append: () => {},
  };
  return el;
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
    el.dispatchEvent({ type: 'play', target: el });
    return Promise.resolve();
  });
  el.pause = vi.fn(() => {
    el.paused = true;
    el.dispatchEvent({ type: 'pause', target: el });
  });
  return el;
}

async function mountPlayerHarness({
  standalone = true,
  remoteHost = 'radio.example.test',
  sessionStore = new Map(),
  fetchHandler = null,
} = {}) {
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
    ['host-ask-form', makeFakeElement('FORM', 'host-ask-form')],
    ['host-ask-input', makeFakeElement('INPUT', 'host-ask-input')],
    ['host-ask-btn', makeFakeElement('BUTTON', 'host-ask-btn')],
    ['host-line', makeFakeElement('P', 'host-line')],
    ['console-dialog-text', makeFakeElement('DIV', 'console-dialog-text')],
    ['boot-overlay', makeFakeElement('DIV', 'boot-overlay')],
    ['boot-btn', makeFakeElement('BUTTON', 'boot-btn')],
  ]);

  const winListeners = new Map();
  const docListeners = new Map();
  const loc = {
    protocol: 'https:',
    hostname: remoteHost,
    host: remoteHost,
    origin: `https://${remoteHost}`,
    href: `https://${remoteHost}/`,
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
  const storageObj = store => ({
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  });
  const localStore = new Map();
  const defaultFetch = vi.fn(async url => {
    if (fetchHandler) {
      const custom = await fetchHandler(url);
      if (custom !== undefined) return custom;
    }
    if (String(url).startsWith('/api/now')) {
      return { ok: true, status: 200, json: async () => ({ queue: [], index: 0, paused: true }) };
    }
    if (String(url).startsWith('/api/settings')) {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (String(url).startsWith('/api/memory/brief')) {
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
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: { prototype: {} } });

  vi.resetModules();
  const clientMod = await import('../pwa/client-id.js');
  const playerMod = await import('../pwa/views/player.js');
  playerMod.initPlayer();
  await Promise.resolve();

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
    clientId: clientMod.getClientId(),
    player: playerMod,
    sessionStore,
    cleanup,
  };
}

describe('player.js 播放状态机与手机重连回归测试', () => {
  const cleanups = [];
  afterEach(() => {
    while (cleanups.length) {
      try { cleanups.pop()(); } catch { /* ignore */ }
    }
  });

  it('在播真实曲目收到 mode=append 追加推歌或纯文字 host-reply 时，不中断当前播放', async () => {
    const h = await mountPlayerHarness({ standalone: true });
    cleanups.push(h.cleanup);

    // 首曲命中 128k 缓存直链，立即起播
    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'replace',
      say: '先听晴天',
      tracks: [{
        title: '晴天',
        artist: '周杰伦',
        kugouId: 'h-qingtian',
        audioUrl: '/api/proxy?u=qingtian.mp3',
        audioQuality: '128',
      }],
    });
    await Promise.resolve();
    expect(h.audio.paused).toBe(false);
    expect(h.audio.src).toBe('/api/proxy?u=qingtian.mp3');
    h.audio.pause.mockClear();

    // 追加推歌（mode: 'append'）：不应暂停在播歌曲
    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'append',
      tracks: [{
        title: '七里香',
        artist: '周杰伦',
        kugouId: 'h-qilixiang',
        audioUrl: '/api/proxy?u=qilixiang.mp3',
        audioQuality: '128',
      }],
    });
    expect(h.audio.pause).not.toHaveBeenCalled();
    expect(h.audio.paused).toBe(false);
    expect(h.audio.src).toBe('/api/proxy?u=qingtian.mp3');

    // 纯文字 host-reply：更新文案但不暂停在播歌曲
    h.player.applyHostReply({ targetClientId: h.clientId, text: '帮你把七里香加到队尾啦' });
    expect(h.audio.pause).not.toHaveBeenCalled();
    expect(h.audio.paused).toBe(false);
    expect(h.elements.get('host-line').textContent).toBe('帮你把七里香加到队尾啦');
  });

  it('[external-queue, host-reply] 连续到达：缓存快路径不误停新歌，异步取链在途不掐断保活且完成后无缝起播', async () => {
    const trackResolve = createDeferred();
    const h = await mountPlayerHarness({
      standalone: true,
      fetchHandler: async url => {
        if (String(url).startsWith('/api/host/ask')) {
          return { ok: true, status: 202, json: async () => ({ ok: true, accepted: true }) };
        }
        if (String(url).startsWith('/api/music/track-url')) {
          return trackResolve.promise;
        }
        return undefined;
      },
    });
    cleanups.push(h.cleanup);

    // 1. 模拟用户在空闲手机端提交点歌 → 启动静音保活
    h.elements.get('host-ask-input').value = '来点深夜爵士';
    h.elements.get('host-ask-form').dispatchEvent({ type: 'submit', preventDefault: () => {} });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.audio.dataset.keepalive).toBe('true');
    expect(h.audio.paused).toBe(false);

    // 2. [external-queue(无损，需异步换 128k), host-reply] 连续到达
    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'replace',
      say: '挑好了深夜爵士',
      tracks: [{
        title: '夜曲',
        artist: '周杰伦',
        kugouId: 'h-yequ',
        audioUrl: '/api/proxy?u=yequ.flac',
        audioQuality: 'flac',
      }],
    });
    h.player.applyHostReply({ targetClientId: h.clientId, text: '正在为你加载夜曲' });

    // 异步取链尚未返回时，host-reply 不得提前 pause/清空保活音频
    expect(h.audio.dataset.keepalive).toBe('true');
    expect(h.audio.paused).toBe(false);
    expect(h.elements.get('host-line').textContent).toBe('正在为你加载夜曲');

    // 3. 128k 直链返回后无缝交棒起播真实曲目
    trackResolve.resolve({
      ok: true,
      status: 200,
      json: async () => ({ url: '/api/proxy?u=yequ-128.mp3', audioQuality: '128' }),
    });
    await new Promise(r => setTimeout(r, 20));
    expect(h.audio.dataset.keepalive).toBeUndefined();
    expect(h.audio.src).toBe('/api/proxy?u=yequ-128.mp3');
    expect(h.audio.paused).toBe(false);

    // 4. 缓存快路径起播新歌后再紧跟 host-reply，同样不得误停
    h.audio.pause.mockClear();
    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'replace',
      tracks: [{
        title: '稻香',
        artist: '周杰伦',
        kugouId: 'h-daoxiang',
        audioUrl: '/api/proxy?u=daoxiang-128.mp3',
        audioQuality: '128',
      }],
    });
    h.player.applyHostReply({ targetClientId: h.clientId, text: '已切到稻香' });
    await Promise.resolve();
    expect(h.audio.pause).not.toHaveBeenCalled();
    expect(h.audio.src).toBe('/api/proxy?u=daoxiang-128.mp3');
    expect(h.audio.paused).toBe(false);
  });

  it('首轮 replace 第 0 首异步取链未决期间收到第二轮 replace，不被 claimPlayLoad(0,0) 死锁，第二轮正常起播', async () => {
    const firstResolve = createDeferred();
    const secondResolve = createDeferred();
    const h = await mountPlayerHarness({
      standalone: true,
      fetchHandler: async url => {
        if (String(url).includes('hash=h-first')) return firstResolve.promise;
        if (String(url).includes('hash=h-second')) return secondResolve.promise;
        return undefined;
      },
    });
    cleanups.push(h.cleanup);

    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'replace',
      tracks: [{ title: '旧歌A', artist: 'A', kugouId: 'h-first', audioUrl: '/api/proxy?u=a.flac', audioQuality: 'flac' }],
    });
    // 第一轮还在 await resolveAudioSrc，第二轮 replace 立即到达
    h.player.applyExternalQueue({
      targetClientId: h.clientId,
      mode: 'replace',
      tracks: [{ title: '新歌B', artist: 'B', kugouId: 'h-second', audioUrl: '/api/proxy?u=b.flac', audioQuality: 'flac' }],
    });

    secondResolve.resolve({
      ok: true,
      status: 200,
      json: async () => ({ url: '/api/proxy?u=b-128.mp3', audioQuality: '128' }),
    });
    await new Promise(r => setTimeout(r, 20));
    expect(h.elements.get('np-title').textContent).toBe('新歌B');
    expect(h.audio.src).toBe('/api/proxy?u=b-128.mp3');
    expect(h.audio.paused).toBe(false);

    // 迟到的第一轮直链绝不能覆盖第二轮曲目
    firstResolve.resolve({
      ok: true,
      status: 200,
      json: async () => ({ url: '/api/proxy?u=a-128.mp3', audioQuality: '128' }),
    });
    await new Promise(r => setTimeout(r, 20));
    expect(h.audio.src).toBe('/api/proxy?u=b-128.mp3');
    expect(h.elements.get('np-title').textContent).toBe('新歌B');
  });

  it('手机独立端点歌后模拟后台标签页重载（保留 sessionStorage）：先到桌面 hello / /api/now 不污染本机，随后补发的手机歌单正常起播', async () => {
    const sharedSession = new Map();
    const h1 = await mountPlayerHarness({
      standalone: true,
      sessionStore: sharedSession,
      fetchHandler: async url => {
        if (String(url).startsWith('/api/host/ask')) {
          return { ok: true, status: 202, json: async () => ({ ok: true, accepted: true }) };
        }
        return undefined;
      },
    });
    cleanups.push(h1.cleanup);
    const mobileId = h1.clientId;

    // 1. 手机空队列提交点歌并成功返回 202
    h1.elements.get('host-ask-input').value = '给我放点陶喆';
    h1.elements.get('host-ask-form').dispatchEvent({ type: 'submit', preventDefault: () => {} });
    await new Promise(r => setTimeout(r, 20));
    expect(sharedSession.get('claudio_client_id')).toBe(mobileId);
    expect(sharedSession.get('claudio_standalone_direct')).toBe('1');
    h1.cleanup();
    cleanups.pop();

    // 2. 模拟手机系统回收后重载页面（内存状态归零，仅保留同标签页 sessionStorage）
    const desktopTrackRequests = [];
    const desktopLossless = {
      title: '电脑正在放的无损歌',
      artist: 'PC',
      kugouId: 'h-desktop-flac',
      audioUrl: '/api/proxy?u=pc.flac',
      audioQuality: 'flac',
    };
    const h2 = await mountPlayerHarness({
      standalone: true,
      sessionStore: sharedSession,
      fetchHandler: async url => {
        const s = String(url);
        if (s.startsWith('/api/now')) {
          return { ok: true, status: 200, json: async () => ({ queue: [desktopLossless], index: 0, paused: false, lastSay: '电脑在播' }) };
        }
        if (s.includes('hash=h-desktop-flac')) {
          desktopTrackRequests.push(s);
          return new Promise(() => {}); // 永不返回，模拟慢速桌面无损取链
        }
        if (s.includes('hash=h-mobile-song')) {
          return { ok: true, status: 200, json: async () => ({ url: '/api/proxy?u=mobile-128.mp3', audioQuality: '128' }) };
        }
        return undefined;
      },
    });
    cleanups.push(h2.cleanup);
    expect(h2.clientId).toBe(mobileId);

    // 3. 早于 identify 补发的桌面 hello 与 /api/now 均不得灌入手机端
    h2.player.applyRuntime({ queue: [desktopLossless], index: 0, paused: false, lastSay: '电脑在播' });
    await h2.player.syncFromServer({ silent: true, keepOverlay: true });
    await new Promise(r => setTimeout(r, 20));
    expect(desktopTrackRequests).toHaveLength(0);
    expect(h2.elements.get('np-title').textContent).toBe('');

    // 4. identify 离线补发的手机歌单到达 → 正常绑定并起播
    h2.player.applyExternalQueue({
      targetClientId: mobileId,
      mode: 'replace',
      say: '陶喆安排上啦',
      tracks: [{
        title: '就是爱你',
        artist: '陶喆',
        kugouId: 'h-mobile-song',
        audioUrl: '/api/proxy?u=mobile.flac',
        audioQuality: 'flac',
      }],
    });
    await new Promise(r => setTimeout(r, 30));
    expect(h2.elements.get('np-title').textContent).toBe('就是爱你');
    expect(h2.elements.get('host-line').textContent).toBe('陶喆安排上啦');
    expect(h2.audio.src).toBe('/api/proxy?u=mobile-128.mp3');
    expect(h2.audio.paused).toBe(false);
  });
});
