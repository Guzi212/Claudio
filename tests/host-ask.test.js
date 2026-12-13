import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  mountHostAskRoutes,
  buildHostPrompt,
  resolveClientOrigin,
  resolveWebhookSecret,
} from '../server/api/host-ask.js';
import { mountControlRoute } from '../server/api/control.js';
import { mountExternalQueueRoutes } from '../server/api/external-queue.js';
import { createApp } from '../server/app.js';
import { createStreamRegistry } from '../server/runtime-events.js';
import { mountSessionRoute } from '../server/session.js';
import {
  detectStandaloneMobile,
  detectClientKind,
  detectClientOrigin,
} from '../pwa/mobile-mode.js';

function mockApp() {
  const routes = {};
  return {
    routes,
    post(path, fn) { routes[`POST ${path}`] = fn; },
    get(path, fn) { routes[`GET ${path}`] = fn; },
  };
}

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(data) { this.body = data; return this; },
  };
  return res;
}

describe('POST /api/host/ask & /api/host/reply', () => {
  it('空消息返回 400', async () => {
    const app = mockApp();
    mountHostAskRoutes(app, { getSecret: () => 'secret-1234567890abcdef' });
    const res = mockRes();
    await app.routes['POST /api/host/ask']({ body: { message: '   ' }, socket: {} }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.ok).toBe(false);
  });

  it('仅向本机 claudio 助手投递并附带 targetClientId 定向提示', async () => {
    const calls = [];
    const fakeFetch = vi.fn(async (url, opts) => {
      calls.push({ url, opts });
      return { ok: true, status: 200 };
    });
    const app = mockApp();
    mountHostAskRoutes(app, {
      fetch: fakeFetch,
      getSecret: () => 'secret-1234567890abcdef',
      webhookBase: 'http://127.0.0.1:18790',
    });
    const res = mockRes();
    await app.routes['POST /api/host/ask']({
      body: {
        message: '换点轻松的晚间 R&B',
        clientId: 'mobile-phone-001',
        standalone: true,
        nowPlaying: { title: '晴天', artist: '周杰伦' },
      },
      socket: { remoteAddress: '198.51.100.10' },
    }, res);

    expect(res.statusCode).toBe(202);
    expect(res.body.ok).toBe(true);
    expect(res.body.clientOrigin).toBe('mobile');
    expect(res.body.source).toBe('Claudio手机端');
    expect(res.body.targetClientId).toBe('mobile-phone-001');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://127.0.0.1:18790/webhook/assistant/claudio');
    expect(calls[0].opts.headers.Authorization).toBe('Bearer secret-1234567890abcdef');
    const payload = JSON.parse(calls[0].opts.body);
    expect(payload.source).toBe('Claudio手机端');
    expect(payload.text).toContain('来自 Claudio 手机播放页对话框的指令');
    expect(payload.text).toContain('手机当前曲目：晴天 - 周杰伦');
    expect(payload.text).toContain('换点轻松的晚间 R&B');
    expect(payload.text).toContain('targetClientId');
    expect(payload.text).toContain('mobile-phone-001');
  });

  it('桌面端显式发送标记为 Claudio桌面端（desktop）且不附带手机定向提示', async () => {
    const calls = [];
    const fakeFetch = vi.fn(async (url, opts) => {
      calls.push({ url, opts });
      return { ok: true, status: 200 };
    });
    const app = mockApp();
    mountHostAskRoutes(app, {
      fetch: fakeFetch,
      getSecret: () => 'secret-1234567890abcdef',
      webhookBase: 'http://127.0.0.1:18790',
    });
    const res = mockRes();
    await app.routes['POST /api/host/ask']({
      body: {
        message: '玩MC了',
        clientId: 'desktop-win-001',
        clientKind: 'electron',
        clientOrigin: 'desktop',
        standalone: false,
        nowPlaying: { title: 'My Jinji', artist: '落日飞车' },
      },
      socket: { remoteAddress: '127.0.0.1' },
    }, res);

    expect(res.statusCode).toBe(202);
    expect(res.body.ok).toBe(true);
    expect(res.body.clientOrigin).toBe('desktop');
    expect(res.body.source).toBe('Claudio桌面端');
    expect(res.body.targetClientId).toBeNull();
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(calls[0].opts.body);
    expect(payload.source).toBe('Claudio桌面端');
    expect(payload.text).toContain('桌面端');
    expect(payload.text).toContain('desktop');
    expect(payload.text).toContain('桌面当前曲目：My Jinji - 落日飞车');
    expect(payload.text).toContain('玩MC了');
    expect(payload.text).not.toContain('手机');
    expect(payload.text).not.toContain('targetClientId');
  });

  it('桌面端旧缓存缺省与冲突字段保护：通过 WS clientInfo 兜底且 electron 绝不误判为手机', async () => {
    const calls = [];
    const fakeFetch = vi.fn(async (_url, opts) => {
      calls.push(JSON.parse(opts.body));
      return { ok: true, status: 200 };
    });
    const app = mockApp();
    mountHostAskRoutes(app, {
      fetch: fakeFetch,
      getSecret: () => 'secret-1234567890abcdef',
      getClientInfo: id => (id === 'desktop-ws-1' ? { clientId: id, kind: 'electron', standalone: false, claimed: false } : null),
    });

    const fallbackRes = mockRes();
    await app.routes['POST /api/host/ask']({
      body: {
        message: '放点轻音乐',
        clientId: 'desktop-ws-1',
        nowPlaying: { title: '走马', artist: '陈粒' },
      },
      socket: {},
    }, fallbackRes);
    expect(fallbackRes.statusCode).toBe(202);
    expect(fallbackRes.body.clientOrigin).toBe('desktop');
    expect(fallbackRes.body.source).toBe('Claudio桌面端');
    expect(fallbackRes.body.targetClientId).toBeNull();
    expect(calls[0].source).toBe('Claudio桌面端');
    expect(calls[0].text).not.toContain('手机');
    expect(calls[0].text).not.toContain('targetClientId');

    const conflictRes = mockRes();
    await app.routes['POST /api/host/ask']({
      body: {
        message: '换首歌',
        clientId: 'desktop-ws-1',
        clientKind: 'electron',
        standalone: true,
      },
      socket: {},
    }, conflictRes);
    expect(conflictRes.statusCode).toBe(202);
    expect(conflictRes.body.clientOrigin).toBe('desktop');
    expect(conflictRes.body.source).toBe('Claudio桌面端');
    expect(conflictRes.body.targetClientId).toBeNull();
    expect(calls[1].source).toBe('Claudio桌面端');
    expect(calls[1].text).not.toContain('手机');
    expect(calls[1].text).not.toContain('targetClientId');
  });

  it('网页非独立端发送标记为 Claudio网页端（web）且无手机定向', async () => {
    const calls = [];
    const fakeFetch = vi.fn(async (_url, opts) => {
      calls.push(JSON.parse(opts.body));
      return { ok: true, status: 200 };
    });
    const app = mockApp();
    mountHostAskRoutes(app, {
      fetch: fakeFetch,
      getSecret: () => 'secret-1234567890abcdef',
    });
    const res = mockRes();
    await app.routes['POST /api/host/ask']({
      body: {
        message: '切下一首',
        clientId: 'web-browser-1',
        clientKind: 'pwa',
        clientOrigin: 'web',
        standalone: false,
      },
      socket: {},
    }, res);

    expect(res.statusCode).toBe(202);
    expect(res.body.clientOrigin).toBe('web');
    expect(res.body.source).toBe('Claudio网页端');
    expect(res.body.targetClientId).toBeNull();
    expect(calls[0].source).toBe('Claudio网页端');
    expect(calls[0].text).toContain('网页端');
    expect(calls[0].text).toContain('web');
    expect(calls[0].text).not.toContain('手机');
    expect(calls[0].text).not.toContain('targetClientId');
  });

  it('来源未知、未注册 clientId、非法 origin 或字符串 standalone="false" 时不瞎猜成手机', async () => {
    const calls = [];
    const fakeFetch = vi.fn(async (_url, opts) => {
      calls.push(JSON.parse(opts.body));
      return { ok: true, status: 200 };
    });
    const app = mockApp();
    mountHostAskRoutes(app, {
      fetch: fakeFetch,
      getSecret: () => 'secret-1234567890abcdef',
      rateMax: 10,
    });

    for (const body of [
      { message: '来首歌' },
      { message: '再来一首', clientId: 'unregistered-id-1' },
      { message: '第三首', clientOrigin: 'foo', standalone: 'false' },
    ]) {
      const res = mockRes();
      await app.routes['POST /api/host/ask']({ body, socket: {} }, res);
      expect(res.statusCode).toBe(202);
      expect(res.body.clientOrigin).toBe('unknown');
      expect(res.body.source).toBe('Claudio');
      expect(res.body.targetClientId).toBeNull();
    }

    expect(calls).toHaveLength(3);
    for (const payload of calls) {
      expect(payload.source).toBe('Claudio');
      expect(payload.text).toContain('来源端未知');
      expect(payload.text).not.toContain('手机');
      expect(payload.text).not.toContain('targetClientId');
    }

    expect(resolveClientOrigin({ clientOrigin: 'foo', standalone: 'false' })).toEqual({
      origin: 'unknown',
      standalone: false,
      source: 'Claudio',
    });
  });

  it('超过单分钟限频返回 429 与 Retry-After', async () => {
    let nowMs = 1_000_000;
    const fakeFetch = vi.fn(async () => ({ ok: true, status: 200 }));
    const app = mockApp();
    mountHostAskRoutes(app, {
      fetch: fakeFetch,
      getSecret: () => 'secret-1234567890abcdef',
      rateMax: 2,
      rateWindowMs: 60_000,
      now: () => nowMs,
    });
    for (let i = 0; i < 2; i++) {
      const r = mockRes();
      await app.routes['POST /api/host/ask']({ body: { message: `msg ${i}`, clientId: 'phone-rate' }, socket: {} }, r);
      expect(r.statusCode).toBe(202);
    }
    const blocked = mockRes();
    await app.routes['POST /api/host/ask']({ body: { message: 'msg 3', clientId: 'phone-rate' }, socket: {} }, blocked);
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(fakeFetch).toHaveBeenCalledTimes(2);
  });

  it('POST /api/host/reply 定向发给手机且不广播到电脑', () => {
    const sent = [];
    const broadcasted = [];
    const app = mockApp();
    mountHostAskRoutes(app, {
      sendToClient: (id, evt) => { sent.push({ id, evt }); return 1; },
      broadcast: evt => broadcasted.push(evt),
    });
    const res = mockRes();
    app.routes['POST /api/host/reply']({ body: { targetClientId: 'phone-1234', text: '收到，这就切歌' } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.delivered).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].id).toBe('phone-1234');
    expect(sent[0].evt.type).toBe('host-reply');
    expect(broadcasted).toHaveLength(0);
  });

  it('buildHostPrompt 携带当前曲目与定向要求', () => {
    const prompt = buildHostPrompt({
      message: '下一首',
      clientId: 'phone-abc',
      standalone: true,
      nowPlaying: { title: '就是爱你', artist: '陶喆' },
    });
    expect(prompt).toContain('就是爱你 - 陶喆');
    expect(prompt).toContain('"targetClientId": "phone-abc"');
  });

  it('resolveWebhookSecret 未配置环境变量时返回空，不读取硬编码本机路径，支持通用环境变量与外部 .env 文件', () => {
    expect(resolveWebhookSecret({})).toBe('');
    expect(resolveWebhookSecret({ CLAUDIO_HOST_WEBHOOK_SECRET: 'direct-secret' })).toBe('direct-secret');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-host-ask-'));
    const envPath = path.join(tmpDir, '.env');
    try {
      fs.writeFileSync(envPath, 'WEBHOOK_SECRET="file-secret-123"\n', 'utf8');
      expect(resolveWebhookSecret({ CLAUDIO_HOST_WEBHOOK_ENV_PATH: envPath })).toBe('file-secret-123');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('前端 bindHostAskForm 仅在 /api/host/ask 成功后才展示「已发给主持人」，避免失败时状态矛盾', () => {
    const playerSrc = fs.readFileSync(path.resolve('pwa/views/player.js'), 'utf8');
    const start = playerSrc.indexOf('function bindHostAskForm()');
    const end = playerSrc.indexOf('export function applyRuntime(', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const fnBody = playerSrc.slice(start, end);
    const fetchIdx = fnBody.indexOf("fetch('/api/host/ask'");
    const sentMsgIdx = fnBody.indexOf('已发给主持人，正在为你处理…');
    expect(fetchIdx).toBeGreaterThan(-1);
    expect(sentMsgIdx).toBeGreaterThan(fetchIdx);
    expect(fnBody).toContain("buttonText: '发送中…'");
  });
});

describe('定向手机推歌/播控与独立播放选举', () => {
  it('/api/queue/external 带 targetClientId 时只推给目标手机，不改电脑队列', async () => {
    const desktopQueue = [{ title: 'Desktop Song', artist: 'PC', kugouId: 'pc1' }];
    const runtime = { queue: [...desktopQueue], index: 0, paused: true, volume: 20 };
    const sent = [];
    const broadcasted = [];
    const app = mockApp();
    mountExternalQueueRoutes(app, {
      runtime,
      broadcast: evt => broadcasted.push(evt),
      sendToClient: (id, evt) => { sent.push({ id, evt }); return 1; },
      resolveTrack: vi.fn(async want => ({
        title: want.title,
        artist: want.artist || 'Artist',
        kugouId: 'h-phone',
        upstreamUrl: 'http://fs.kugou.com/a.mp3',
        audioQuality: '128',
      })),
      synthesize: vi.fn(async () => null),
      db: { addPlay: vi.fn() },
    });

    const res = mockRes();
    await app.routes['POST /api/queue/external']({
      body: {
        targetClientId: 'phone-solo-1',
        mode: 'replace',
        say: '手机换上新歌啦',
        tracks: [{ title: '爱爱爱', artist: '方大同' }],
      },
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.queue.targetClientId).toBe('phone-solo-1');
    expect(res.body.queue.delivered).toBe(1);
    expect(runtime.queue).toEqual(desktopQueue);
    expect(runtime.paused).toBe(true);
    expect(broadcasted).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].id).toBe('phone-solo-1');
    expect(sent[0].evt.type).toBe('external-queue');
    expect(sent[0].evt.tracks[0].title).toBe('爱爱爱');
  });

  it('/api/control 带 targetClientId 时只控制目标手机，不改电脑状态', () => {
    const runtime = { queue: [{ title: 'A' }], index: 0, paused: false, volume: 25 };
    const sent = [];
    const broadcasted = [];
    const app = mockApp();
    mountControlRoute(app, {
      runtime,
      broadcast: evt => broadcasted.push(evt),
      sendToClient: (id, evt) => { sent.push({ id, evt }); return 1; },
    });

    const res = mockRes();
    app.routes['POST /api/control']({
      body: { targetClientId: 'phone-solo-1', command: 'pause', say: '帮你暂停了' },
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.delivered).toBe(1);
    expect(runtime.paused).toBe(false);
    expect(broadcasted).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].evt).toMatchObject({ type: 'client-control', command: 'pause', say: '帮你暂停了' });
  });

  it('standalone 手机连接不参与全局 leader 选举且可被 clientsForId 精准找到', () => {
    const reg = createStreamRegistry();
    const wsDesktop = { id: 'd' };
    const wsPhone = { id: 'p' };
    reg.connect(wsDesktop);
    reg.identify(wsDesktop, { clientId: 'desk-1', kind: 'electron' });
    reg.connect(wsPhone);
    const leader = reg.identify(wsPhone, { clientId: 'phone-1', kind: 'pwa', standalone: true });

    expect(leader.clientId).toBe('desk-1');
    expect(reg.clientsForId('phone-1')).toEqual([wsPhone]);
    expect(reg.snapshot().listeners.find(l => l.clientId === 'phone-1')?.standalone).toBe(true);
  });

  it('反代带 X-Forwarded-Proto: https 时 session cookie 自动带 Secure', () => {
    const app = mockApp();
    mountSessionRoute(app);
    const res = mockRes();
    app.routes['POST /api/session']({
      headers: { 'x-forwarded-proto': 'https' },
      socket: { encrypted: false },
    }, res);
    expect(res.headers['set-cookie']).toContain('HttpOnly');
    expect(res.headers['set-cookie']).toContain('SameSite=Strict');
    expect(res.headers['set-cookie']).toContain('Secure');
  });

  it('detectStandaloneMobile 自动识别手机 UA 且不误判桌面端', () => {
    expect(detectStandaloneMobile({
      navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15' },
      location: { search: '' },
    })).toBe(true);
    expect(detectStandaloneMobile({
      claudioDesktop: { isDesktop: true },
      navigator: { userAgent: 'Mozilla/5.0 (iPhone)' },
      location: { search: '' },
    })).toBe(false);
    expect(detectStandaloneMobile({
      navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0' },
      location: { search: '' },
      innerWidth: 1440,
    })).toBe(false);
    expect(detectStandaloneMobile({
      navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0)' },
      location: { search: '?mode=standalone' },
    })).toBe(true);
  });

  it('detectClientKind 与 detectClientOrigin 准确区分桌面、手机、网页与未知环境', () => {
    const electronWin = {
      claudioDesktop: { isDesktop: true },
      navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/45.0.0' },
      location: { search: '' },
    };
    const iphoneWin = {
      navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
      location: { search: '' },
    };
    const browserWin = {
      navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0' },
      location: { search: '' },
      innerWidth: 1440,
    };

    expect(detectClientKind(electronWin)).toBe('electron');
    expect(detectClientOrigin(electronWin)).toBe('desktop');
    expect(detectClientKind(iphoneWin)).toBe('pwa');
    expect(detectClientOrigin(iphoneWin)).toBe('mobile');
    expect(detectClientKind(browserWin)).toBe('pwa');
    expect(detectClientOrigin(browserWin)).toBe('web');
    expect(detectClientKind(null)).toBe('pwa');
    expect(detectClientOrigin(null)).toBe('unknown');
  });
});

function connectWsClient(url) {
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
      const hit = messages.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex(w => w.resolve === res);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error(`WS waitFor timeout (seen: ${messages.map(m => m.type).join(', ')})`));
        }, timeoutMs);
        waiters.push({ pred, resolve: res, timer });
      });
    }
    ws.once('open', () => resolve({
      ws,
      waitFor,
      send: obj => ws.send(JSON.stringify(obj)),
      close: () => new Promise(res => {
        if (ws.readyState === WebSocket.CLOSED) { res(); return; }
        ws.once('close', () => res());
        ws.close();
      }),
    }));
    ws.once('error', reject);
  });
}

describe('WS clientInfoForId 与真实 createApp() 端到端路由集成', () => {
  const cleanups = [];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'claudio-host-ask-e2e-'));

  afterEach(async () => {
    while (cleanups.length) {
      try { await cleanups.pop()(); } catch { /* ignore */ }
    }
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('createStreamRegistry().clientInfoForId 仅对已 identify 的连接返回真实身份，未 identify 返回 null', () => {
    const reg = createStreamRegistry();
    const anonWs = { id: 'anon' };
    reg.connect(anonWs);
    expect(reg.clientInfoForId('anon-1')).toBeNull();

    const deskWs1 = { id: 'd1' };
    const deskWs2 = { id: 'd2' };
    reg.connect(deskWs1);
    reg.identify(deskWs1, { clientId: 'desk-same', kind: 'pwa', standalone: true });
    reg.connect(deskWs2);
    reg.identify(deskWs2, { clientId: 'desk-same', kind: 'electron', standalone: false });

    expect(reg.clientInfoForId('desk-same')).toEqual({
      clientId: 'desk-same',
      kind: 'electron',
      standalone: false,
      claimed: false,
    });
    expect(reg.clientInfoForId('missing-client')).toBeNull();
  });

  it('真实 createApp() WS identify + POST /api/host/ask 区分桌面端新版、旧版缺省与手机独立端', async () => {
    const webhookPayloads = [];
    const webhookServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        webhookPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise(resolve => webhookServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise(res => webhookServer.close(() => res())));
    const webhookAddr = webhookServer.address();
    const webhookBase = `http://127.0.0.1:${typeof webhookAddr === 'object' && webhookAddr ? webhookAddr.port : 0}`;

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
      wsPingIntervalMs: 60_000,
      hostAsk: {
        webhookBase,
        getSecret: () => 'integration-secret-123456',
      },
    });
    await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      instance.stopBackground();
      for (const client of instance.wss.clients) {
        try { client.terminate(); } catch { /* ignore */ }
      }
      await new Promise(res => instance.wss.close(() => res()));
      await new Promise(res => instance.server.close(() => res()));
    });

    const srvAddr = instance.server.address();
    const port = typeof srvAddr === 'object' && srvAddr ? srvAddr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/stream`;

    const desktop = await connectWsClient(wsUrl);
    cleanups.push(() => desktop.close());
    await desktop.waitFor(m => m.type === 'hello');
    desktop.send({ type: 'identify', clientId: 'desktop-real-1', kind: 'electron', standalone: false });
    await desktop.waitFor(m => m.type === 'leader' && m.leader?.clientId === 'desktop-real-1');

    const phone = await connectWsClient(wsUrl);
    cleanups.push(() => phone.close());
    await phone.waitFor(m => m.type === 'hello');
    phone.send({ type: 'identify', clientId: 'phone-real-1', kind: 'pwa', standalone: true });
    await new Promise(r => setTimeout(r, 30));

    // 1. 桌面端新版请求体
    const deskModern = await fetch(`${baseUrl}/api/host/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: '玩MC了',
        clientId: 'desktop-real-1',
        clientKind: 'electron',
        clientOrigin: 'desktop',
        standalone: false,
        nowPlaying: { title: 'My Jinji', artist: '落日飞车' },
      }),
    }).then(r => r.json());
    expect(deskModern).toMatchObject({
      ok: true,
      clientOrigin: 'desktop',
      source: 'Claudio桌面端',
      targetClientId: null,
    });

    // 2. 桌面端旧版缺省请求体（靠 WS identify 兜底）
    const deskLegacy = await fetch(`${baseUrl}/api/host/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: '切下一首',
        clientId: 'desktop-real-1',
      }),
    }).then(r => r.json());
    expect(deskLegacy).toMatchObject({
      ok: true,
      clientOrigin: 'desktop',
      source: 'Claudio桌面端',
      targetClientId: null,
    });

    // 3. 手机独立端请求
    const mobileAsk = await fetch(`${baseUrl}/api/host/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: '换轻音乐',
        clientId: 'phone-real-1',
        clientKind: 'pwa',
        clientOrigin: 'mobile',
        standalone: true,
      }),
    }).then(r => r.json());
    expect(mobileAsk).toMatchObject({
      ok: true,
      clientOrigin: 'mobile',
      source: 'Claudio手机端',
      targetClientId: 'phone-real-1',
    });

    expect(webhookPayloads).toHaveLength(3);
    expect(webhookPayloads[0].source).toBe('Claudio桌面端');
    expect(webhookPayloads[0].text).toContain('桌面端');
    expect(webhookPayloads[0].text).not.toContain('手机');
    expect(webhookPayloads[0].text).not.toContain('targetClientId');
    expect(webhookPayloads[1].source).toBe('Claudio桌面端');
    expect(webhookPayloads[1].text).not.toContain('手机');
    expect(webhookPayloads[1].text).not.toContain('targetClientId');
    expect(webhookPayloads[2].source).toBe('Claudio手机端');
    expect(webhookPayloads[2].text).toContain('targetClientId');
    expect(webhookPayloads[2].text).toContain('phone-real-1');
  });
});

function makeDomHarness({ isDesktop = false, standalone = false, fetchHandler = null } = {}) {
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

  const makeClassList = () => {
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
  };
  const makeEl = (tag = 'DIV', id = '') => {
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
      classList: makeClassList(),
      style: { setProperty: vi.fn() },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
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
  };

  const audio = makeEl('AUDIO', 'audio');
  let _src = '';
  audio.loop = false;
  audio.muted = false;
  audio.volume = 0.3;
  audio.paused = true;
  audio.ended = false;
  audio.currentTime = 0;
  audio.duration = 200;
  audio.readyState = 4;
  Object.defineProperty(audio, 'src', {
    get: () => _src,
    set: v => {
      _src = v ? String(v) : '';
      if (_src) audio.setAttribute('src', _src);
      else audio.removeAttribute('src');
    },
  });
  audio.load = vi.fn();
  audio.play = vi.fn(() => { audio.paused = false; return Promise.resolve(); });
  audio.pause = vi.fn(() => { audio.paused = true; });

  const elements = new Map([
    ['audio', audio],
    ['now-playing', makeEl('DIV', 'now-playing')],
    ['np-title', makeEl('DIV', 'np-title')],
    ['np-artist', makeEl('DIV', 'np-artist')],
    ['queue-list', makeEl('UL', 'queue-list')],
    ['host-ask-form', makeEl('FORM', 'host-ask-form')],
    ['host-ask-input', makeEl('INPUT', 'host-ask-input')],
    ['host-ask-btn', makeEl('BUTTON', 'host-ask-btn')],
    ['host-line', makeEl('P', 'host-line')],
    ['console-dialog-text', makeEl('DIV', 'console-dialog-text')],
    ['boot-overlay', makeEl('DIV', 'boot-overlay')],
    ['boot-btn', makeEl('BUTTON', 'boot-btn')],
  ]);

  const loc = {
    protocol: 'http:',
    hostname: isDesktop ? '127.0.0.1' : 'radio.example.test',
    host: isDesktop ? '127.0.0.1:8080' : 'radio.example.test',
    origin: isDesktop ? 'http://127.0.0.1:8080' : 'https://radio.example.test',
    href: isDesktop ? 'http://127.0.0.1:8080/' : 'https://radio.example.test/',
    search: standalone ? '?mode=standalone' : '',
  };
  const fakeWindow = {
    ...(isDesktop ? { claudioDesktop: { isDesktop: true } } : {}),
    location: loc,
    navigator: {
      userAgent: standalone
        ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148'
        : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0',
    },
    innerWidth: standalone ? 390 : 1440,
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    dispatchEvent: () => true,
  };
  const fakeDocument = {
    visibilityState: 'visible',
    documentElement: { dataset: {} },
    body: { classList: makeClassList() },
    getElementById: id => elements.get(id) || null,
    querySelector: sel => (sel.startsWith('#') ? elements.get(sel.slice(1)) || null : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const storageObj = store => ({
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  });
  const sessionStore = new Map();
  const localStore = new Map();
  const fetchMock = vi.fn(async (url, opts) => {
    if (fetchHandler) {
      const custom = await fetchHandler(url, opts);
      if (custom !== undefined) return custom;
    }
    if (String(url).startsWith('/api/now')) {
      return { ok: true, status: 200, json: async () => ({ queue: [], index: 0, paused: true }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDocument });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: loc });
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: fetchMock });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storageObj(sessionStore) });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storageObj(localStore) });
  Object.defineProperty(globalThis, 'Element', { configurable: true, value: { prototype: {} } });

  return {
    audio,
    elements,
    fetchMock,
    async mount() {
      vi.resetModules();
      const clientMod = await import('../pwa/client-id.js');
      const playerMod = await import('../pwa/views/player.js');
      playerMod.initPlayer();
      await Promise.resolve();
      return { clientId: clientMod.getClientId(), player: playerMod };
    },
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

describe('pwa/views/player.js 对话框发送端上报与状态收口回归', () => {
  const cleanups = [];
  afterEach(() => {
    while (cleanups.length) {
      try { cleanups.pop()(); } catch { /* ignore */ }
    }
  });

  it('桌面端表单提交携带 clientKind=electron 与 clientOrigin=desktop，收到主队列推歌后释放发送等待状态', async () => {
    const askBodies = [];
    const h = makeDomHarness({
      isDesktop: true,
      standalone: false,
      fetchHandler: async (url, opts) => {
        if (String(url) === '/api/host/ask') {
          askBodies.push(JSON.parse(opts.body));
          return { ok: true, status: 202, json: async () => ({ ok: true, accepted: true }) };
        }
        return undefined;
      },
    });
    cleanups.push(h.cleanup);
    const { clientId, player } = await h.mount();

    h.elements.get('host-ask-input').value = '玩MC了';
    h.elements.get('host-ask-form').dispatchEvent({ type: 'submit', preventDefault: () => {} });
    await new Promise(r => setTimeout(r, 10));

    expect(askBodies).toHaveLength(1);
    expect(askBodies[0]).toMatchObject({
      message: '玩MC了',
      clientId,
      clientKind: 'electron',
      clientOrigin: 'desktop',
      standalone: false,
    });
    expect(h.elements.get('host-ask-btn').disabled).toBe(true);
    expect(h.elements.get('host-line').textContent).toBe('已发给主持人，正在为你处理…');

    player.applyExternalQueue({
      mode: 'replace',
      say: 'MC 歌单来啦',
      tracks: [{
        title: 'Sweden',
        artist: 'C418',
        kugouId: 'k-sweden',
        audioUrl: '/api/proxy?u=sweden.mp3',
        audioQuality: '128',
      }],
    });
    expect(h.elements.get('host-ask-btn').disabled).toBe(false);
    expect(h.elements.get('host-ask-btn').textContent).toBe('发送');
  });

  it('手机独立端提交携带 clientKind=pwa 与 clientOrigin=mobile，且忽略无 targetClientId 的桌面广播文字回复', async () => {
    const askBodies = [];
    const h = makeDomHarness({
      isDesktop: false,
      standalone: true,
      fetchHandler: async (url, opts) => {
        if (String(url) === '/api/host/ask') {
          askBodies.push(JSON.parse(opts.body));
          return { ok: true, status: 202, json: async () => ({ ok: true, accepted: true }) };
        }
        return undefined;
      },
    });
    cleanups.push(h.cleanup);
    const { clientId, player } = await h.mount();

    h.elements.get('host-ask-input').value = '手机来点轻音乐';
    h.elements.get('host-ask-form').dispatchEvent({ type: 'submit', preventDefault: () => {} });
    await new Promise(r => setTimeout(r, 10));

    expect(askBodies).toHaveLength(1);
    expect(askBodies[0]).toMatchObject({
      message: '手机来点轻音乐',
      clientId,
      clientKind: 'pwa',
      clientOrigin: 'mobile',
      standalone: true,
    });
    expect(h.audio.dataset.keepalive).toBe('true');

    // 无 targetClientId 的桌面广播文字回复不得覆盖手机文案或打断等待保活
    player.applyHostReply({ text: '给电脑端的文字回复' });
    expect(h.elements.get('host-line').textContent).toBe('已发给主持人，正在为你处理…');
    expect(h.audio.dataset.keepalive).toBe('true');

    // 携带本机 targetClientId 的回复正常更新并释放等待状态
    player.applyHostReply({ targetClientId: clientId, text: '手机专属歌单来啦' });
    expect(h.elements.get('host-line').textContent).toBe('手机专属歌单来啦');
    expect(h.elements.get('host-ask-btn').disabled).toBe(false);
  });
});
