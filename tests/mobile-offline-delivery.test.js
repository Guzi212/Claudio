import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  createClientInbox,
  DEFAULT_INBOX_TTL_MS,
  normalizeClientDelivery,
} from '../server/client-inbox.js';
import { createApp } from '../server/app.js';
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
    const playerSrc = fs.readFileSync('./pwa/views/player.js', 'utf8');
    const appSrc = fs.readFileSync('./pwa/app.js', 'utf8');
    expect(playerSrc).toContain('waitKeepalive.start()');
    expect(playerSrc).toContain('waitKeepalive.stop({ pause: false })');
    expect(playerSrc).toContain('standaloneDirectStateReceived');
    // bootCurrent 在 await r.json() 之后再次检查，避免桌面 /api/now 覆盖重连补发的手机队列
    const bootIdx = playerSrc.indexOf('async function bootCurrent(');
    const bootBody = playerSrc.slice(bootIdx);
    const jsonIdx = bootBody.indexOf('await r.json()');
    const guardAfterJson = bootBody.indexOf('standaloneDirectStateReceived', jsonIdx);
    expect(jsonIdx).toBeGreaterThan(-1);
    expect(guardAfterJson).toBeGreaterThan(jsonIdx);
    // app.js 切回前台时对半开连接发 ping 探活
    expect(appSrc).toContain("type: 'ping'");
    expect(appSrc).toContain("evt.type === 'pong'");
  });
});
