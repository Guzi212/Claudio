import express from 'express';
import http from 'node:http';
import https from 'node:https';
import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import axios from 'axios';
import 'dotenv/config';

import { dbApi } from './db.js';
import { ensureLogin, startAutoRefresh, stopAutoRefresh } from './services/kugou-login.js';
import {
  ensureLogin as ensureNeteaseLogin,
  startAutoRefresh as startNeteaseAutoRefresh,
  stopAutoRefresh as stopNeteaseAutoRefresh,
} from './services/netease-login.js';
import {
  ensureLogin as ensureQQLogin,
  startAutoRefresh as startQQAutoRefresh,
  stopAutoRefresh as stopQQAutoRefresh,
} from './services/qq-login.js';
import { applyProgress, readSavedScene } from './playback-control.js';
import { createStreamRegistry, leaderBroadcast, progressBroadcast } from './runtime-events.js';
import { createClientInbox } from './client-inbox.js';
import { continuePoolViewForClient, hydrateClientContinuePools, readContinuePool } from './continue-pool.js';
import { mountContinuePoolRoutes } from './api/continue-pool.js';
import { mountRuntimeRoutes } from './api/runtime.js';
import { readSavedVolume, hasSavedVolume, createVolumeSaver } from './volume-store.js';
import { readRuntimeSnapshot, createRuntimeSaver } from './runtime-store.js';
import { mountTtsRoutes } from './tts.js';
import { mountSettingsRoutes } from './api/settings.js';
import { mountLyricRoute } from './api/lyric.js';
import { mountWeatherRoute } from './api/weather.js';
import { mountTasteRoutes } from './api/taste.js';
import { mountHealthRoute } from './api/health.js';
import { mountKugouReloginRoutes } from './api/kugou-relogin.js';
import { mountNeteaseReloginRoutes } from './api/netease-relogin.js';
import { mountQQReloginRoutes } from './api/qq-relogin.js';
import { mountStudioRoutes } from './api/studio.js';
import { mountTestRoutes } from './api/test.js';
import { mountPlaylistRoutes } from './api/playlists.js';
import { mountExternalQueueRoutes } from './api/external-queue.js';
import { mountHostAskRoutes } from './api/host-ask.js';
import { mountBootRoute } from './api/boot.js';
import { mountChatRoute } from './api/chat.js';
import { mountControlRoute } from './api/control.js';
import { mountPlaysRoutes } from './api/plays.js';
import { mountSearchRoute } from './api/search.js';
import { mountFavoriteRoutes } from './api/favorites.js';
import { mountLikeRoutes } from './api/likes.js';
import { mountKugouImportApiRoute } from './api/kugou-import-api.js';
import { mountUnmatchedRoute } from './api/unmatched.js';
import { mountMemoryRoutes } from './api/memory.js';
import { resolveReadUserFile } from './services/user-files.js';
import { authMiddleware, authorizeUpgrade } from './auth.js';
import { hostGuard } from './host-guard.js';
import { mountSessionRoute } from './session.js';
import { resolveListenHost } from './listen.js';
import { axiosProxyOptions } from './outbound-proxy.js';
import { checkProxyUrl, createRedirectGuard, findProxyBlock, inferProxyContentType, refererForProxyUrl } from './proxy-guard.js';
import { musicService, getMusicProvider, getEnabledProviders } from './services/music.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_INBOX_FLUSH_RETRY_DELAYS_MS = [50, 100, 200, 400, 800];

// 复用上游 CDN TCP 连接，避免 iOS Safari 连续 Range 分段请求每次重新握手。
const proxyHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
const proxyHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });

function proxyEtagFor(target, headers = {}, status = 200) {
  if (headers.etag) return headers.etag;
  let total = '';
  const cr = String(headers['content-range'] || '');
  const m = cr.match(/\/(\d+)\s*$/);
  if (m) total = m[1];
  else if (status === 200 && headers['content-length']) total = String(headers['content-length']);
  const hash = createHash('sha1').update(String(target)).digest('hex').slice(0, 16);
  return total ? `W/"${hash}-${total}"` : `W/"${hash}"`;
}

export function warnRemovedInternalBrain({ env = process.env, db = dbApi, warn = console.warn } = {}) {
  const candidates = [
    env?.CLAUDIO_BRAIN,
    env?.BRAIN_MODE,
    db?.getPref?.('brain_mode'),
  ];
  const hadInternal = candidates.some(v => String(v || '').trim().toLowerCase() === 'internal');
  if (hadInternal) {
    warn('[claudio] internal 模式已移除，按 external 运行');
  }
  return hadInternal;
}

export function warnRemovedResidentDj({ env = process.env, db = dbApi, warn = console.warn } = {}) {
  const candidates = [
    env?.CLAUDIO_DJ,
    env?.DJ_ENABLED,
    db?.getPref?.('dj_enabled'),
  ];
  const truthy = new Set(['1', 'true', 'on', 'yes']);
  const hadDj = candidates.some(v => truthy.has(String(v || '').trim().toLowerCase()));
  if (hadDj) {
    warn('[claudio] 常驻 DJ 已移除，自动续歌请用续播池或让 Agent 追加');
  }
  return hadDj;
}

export function createApp(options = {}) {
  const db = options.db || dbApi;
  const rootDir = options.rootDir || ROOT;
  const searchDeps = {
    ...(options.search ? { search: options.search } : {}),
    ...(options.multiSearch ? { multiSearch: options.multiSearch } : {}),
  };
  const externalQueueDeps = {
    ...(options.resolveTrack ? { resolveTrack: options.resolveTrack } : {}),
    ...(options.synthesize ? { synthesize: options.synthesize } : {}),
    ...(options.writeTracks ? { writeTracks: options.writeTracks } : {}),
  };
  const continuePoolDeps = {
    ...(options.resolveTrack ? { resolveTrack: options.resolveTrack } : {}),
    ...(options.fetchUserPlaylistTracks ? { fetchUserPlaylistTracks: options.fetchUserPlaylistTracks } : {}),
    ...(typeof options.random === 'function' ? { random: options.random } : {}),
  };

  const app = express();
  // Host 白名单放在静态文件和 JSON 解析之前，对不上直接 403。
  app.use(hostGuard);
  app.use(express.json({ limit: '1mb' }));

  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  const savedRuntime = readRuntimeSnapshot(db, { now: nowFn });

  // 简单运行时状态（in-memory + SQLite 快照恢复）：当前 queue + 索引
  const runtime = {
    queue: savedRuntime?.queue || [],      // [{title, artist, kugouId, audioUrl, ...}]
    index: savedRuntime?.index ?? 0,       // 当前播放索引
    queueOffset: savedRuntime?.queueOffset ?? 0, // 当前队列累计裁掉的头部曲目数
    paused: savedRuntime?.paused ?? false,
    lastSay: savedRuntime?.lastSay || '',
    active: false,  // PWA 是否连着 WS
    queueSource: savedRuntime?.queueSource || null, // bot | playlist
    trackEnded: savedRuntime?.trackEnded ?? false, // 当前这首已自然结束；外部队列要到最后一首结束才算放完
    volume: readSavedVolume(db), // 0-100，prefs 里的上次音量；没有则默认 30
    volumeExplicit: hasSavedVolume(db), // false 表示 30 只是默认值，用户没显式设过
    currentTime: savedRuntime?.currentTime ?? 0,
    duration: savedRuntime?.duration ?? 0,
    lastReason: savedRuntime?.lastReason || '',
    queuedAt: savedRuntime?.queuedAt || null,
    queuedSource: savedRuntime?.queuedSource || '',
    activeAgent: savedRuntime?.activeAgent || null,
    scene: readSavedScene(db),
    continuePool: readContinuePool(db),
  };
  hydrateClientContinuePools(runtime, db);
  const runtimeSaver = createRuntimeSaver({ db, now: nowFn });
  const persistRuntime = (opts = {}) => runtimeSaver.remember(runtime, opts);
  const onRuntimeChange = () => persistRuntime({ force: true });

  const wss = new WebSocketServer({ noServer: true });
  const wsClients = createStreamRegistry();
  const clientInbox = createClientInbox({
    db,
    ttlMs: options.inboxTtlMs,
    maxPerClient: options.inboxMaxPerClient,
    maxClients: options.inboxMaxClients,
    now: options.now,
  });

  const flushRetryDelays = Array.isArray(options.inboxFlushRetryDelaysMs)
    ? options.inboxFlushRetryDelaysMs.filter(ms => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0)
    : DEFAULT_INBOX_FLUSH_RETRY_DELAYS_MS;
  const pendingFlushTimers = new Map();
  const pendingRequeues = new Map();

  function clearFlushTimer(clientId) {
    const entry = pendingFlushTimers.get(clientId);
    if (entry) {
      clearTimeout(entry.timer);
      pendingFlushTimers.delete(clientId);
    }
  }

  function clearRequeueEntry(clientId) {
    const entry = pendingRequeues.get(clientId);
    if (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      pendingRequeues.delete(clientId);
    }
  }

  function clearAllInboxTimers() {
    for (const entry of pendingFlushTimers.values()) clearTimeout(entry.timer);
    pendingFlushTimers.clear();
    for (const entry of pendingRequeues.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    pendingRequeues.clear();
  }

  function retryRequeueFront(clientId, attempt) {
    const entry = pendingRequeues.get(clientId);
    if (!entry) return;
    entry.timer = null;
    const res = clientInbox.requeueFront(clientId, entry.events);
    if (res.ok) {
      pendingRequeues.delete(clientId);
      return;
    }
    if (res.busy && attempt < flushRetryDelays.length) {
      const timer = setTimeout(() => {
        retryRequeueFront(clientId, attempt + 1);
      }, flushRetryDelays[attempt]);
      timer.unref?.();
      entry.timer = timer;
      return;
    }
    pendingRequeues.delete(clientId);
  }

  function scheduleRequeueFront(clientId, events) {
    if (!clientId || !Array.isArray(events) || !events.length) return;
    const existing = pendingRequeues.get(clientId);
    if (existing?.timer) clearTimeout(existing.timer);
    const combined = existing ? [...existing.events, ...events] : events;
    const res = clientInbox.requeueFront(clientId, combined);
    if (res.ok) {
      pendingRequeues.delete(clientId);
      return;
    }
    if (res.busy && flushRetryDelays.length > 0) {
      const timer = setTimeout(() => {
        retryRequeueFront(clientId, 1);
      }, flushRetryDelays[0]);
      timer.unref?.();
      pendingRequeues.set(clientId, { events: combined, timer });
      return;
    }
    pendingRequeues.delete(clientId);
  }

  function broadcast(event) {
    const payload = JSON.stringify(event);
    for (const ws of wsClients.clients()) {
      if (ws.readyState === 1) {
        try { ws.send(payload); } catch { /* ignore */ }
      }
    }
  }

  function sendToClient(clientId, event) {
    const id = typeof clientId === 'string' ? clientId.trim() : '';
    if (!id) return { delivered: 0, queued: false, pending: 0 };

    const openTargets = [];
    for (const ws of wsClients.clientsForId(id)) {
      if (ws.readyState === 1) openTargets.push(ws);
    }

    if (openTargets.length > 0 && (clientInbox.pendingCount(id) > 0 || pendingRequeues.has(id))) {
      flushPendingToClient(id, openTargets[0]);
    }

    if (openTargets.length > 0 && clientInbox.pendingCount(id) === 0 && !pendingRequeues.has(id)) {
      const payload = JSON.stringify(event);
      let delivered = 0;
      for (const ws of openTargets) {
        if (ws.readyState === 1) {
          try {
            ws.send(payload);
            delivered += 1;
          } catch { /* ignore */ }
        }
      }
      if (delivered > 0) {
        return { delivered, queued: false, pending: clientInbox.pendingCount(id) };
      }
    }

    const queued = clientInbox.enqueue(id, event);
    if (queued.ok === false) {
      return {
        ok: false,
        delivered: 0,
        queued: false,
        pending: queued.pending,
        busy: Boolean(queued.busy),
        error: queued.error,
      };
    }
    return { delivered: 0, queued: queued.queued, pending: queued.pending };
  }

  function flushPendingToClient(clientId, ws, attempt = 0) {
    clearFlushTimer(clientId);
    if (!clientId || !ws || ws.readyState !== 1) return 0;

    if (pendingRequeues.has(clientId)) {
      const rq = pendingRequeues.get(clientId);
      const rqRes = clientInbox.requeueFront(clientId, rq.events);
      if (!rqRes.ok) {
        if (rqRes.busy && attempt < flushRetryDelays.length) {
          const timer = setTimeout(() => {
            flushPendingToClient(clientId, ws, attempt + 1);
          }, flushRetryDelays[attempt]);
          timer.unref?.();
          pendingFlushTimers.set(clientId, { timer, ws });
        }
        return 0;
      }
      clearRequeueEntry(clientId);
    }

    const claimed = clientInbox.claim(clientId);
    if (!claimed.ok) {
      if (claimed.busy && attempt < flushRetryDelays.length) {
        const timer = setTimeout(() => {
          flushPendingToClient(clientId, ws, attempt + 1);
        }, flushRetryDelays[attempt]);
        timer.unref?.();
        pendingFlushTimers.set(clientId, { timer, ws });
      }
      return 0;
    }

    const events = claimed.events;
    if (!events.length) return 0;

    let flushed = 0;
    for (let i = 0; i < events.length; i += 1) {
      if (ws.readyState !== 1) {
        scheduleRequeueFront(clientId, events.slice(i));
        break;
      }
      const evt = events[i]?.type === 'continue-pool' && events[i].targetClientId === clientId
        ? {
            ...events[i],
            continuePool: continuePoolViewForClient(runtime, clientId, { db }),
          }
        : events[i];
      try {
        ws.send(JSON.stringify(evt));
        flushed += 1;
      } catch {
        scheduleRequeueFront(clientId, events.slice(i));
        break;
      }
    }
    return flushed;
  }

  // ────────────────────────────────────────────────────────
  // 静态：PWA
  // ────────────────────────────────────────────────────────
  app.use(express.static(path.join(rootDir, 'pwa'), { extensions: ['html'] }));

  // 静态壳层保持公开。/api/* 与 /tts/* 走鉴权。
  // 默认回环放行；CLAUDIO_REQUIRE_TOKEN 打开后回环也要令牌或会话 cookie。
  app.use(authMiddleware);
  mountSessionRoute(app);

  // ────────────────────────────────────────────────────────
  // API
  // ────────────────────────────────────────────────────────

  app.get('/api/health', (req, res) => {
    res.json({ ok: true, ts: Date.now() });
  });

  // stateBroadcast 的回声规则和续播结束处理集中在 runtime 路由。
  mountRuntimeRoutes(app, {
    runtime, broadcast, db, onRuntimeChange,
    ...(typeof options.random === 'function' ? { random: options.random } : {}),
    canReportState: clientId => wsClients.canReportState(clientId),
    statusOptions: () => ({
      listeners: wsClients.size(),
      playback: wsClients.snapshot(),
      brain: 'external',
      provider: getMusicProvider(),
      providers: getEnabledProviders(),
    }),
  });

  app.get('/api/taste', (req, res) => {
    try {
      const taste = resolveReadUserFile(rootDir, 'user/taste.md').content;
      const routines = resolveReadUserFile(rootDir, 'user/routines.md').content;
      res.json({ taste, routines });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  const volumeSaver = createVolumeSaver({ db, initial: runtime.volume });
  const rememberVolume = (value, opts) => volumeSaver.remember(value, opts);
  mountBootRoute(app, { getRuntime: () => runtime });
  mountChatRoute(app, {
    getRuntime: () => runtime,
    broadcast,
    db,
    rememberVolume,
    onRuntimeChange,
  });
  mountControlRoute(app, { getRuntime: () => runtime, broadcast, sendToClient, db, rememberVolume, onRuntimeChange });
  mountPlaysRoutes(app, { getRuntime: () => runtime, broadcast, db });
  mountSearchRoute(app, searchDeps);
  mountFavoriteRoutes(app, { db });
  mountLikeRoutes(app, { db });

  // 音频代理：破酷狗防盗链 + 支持 Range + 适配 iOS Safari CoreMedia 分段流式播放
  // timeout 只覆盖 connect 阶段（10s），body 流式读取不限时（长歌可能 5+ min）。
  app.get('/api/proxy', async (req, res) => {
    const url = req.query.u;
    if (!url) {
      res.status(400).send('missing u');
      return;
    }

    const range = req.headers.range;
    const ac = new AbortController();
    // 客户端中途断开时（用户切歌 / 关页面 / CoreMedia 取消分段）立刻终止上游拉流；
    // 用 res.on('close') + !res.writableEnded 避免误伤已正常读完请求体的 GET。
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    try {
      const target = decodeURIComponent(url);
      // 只替白名单域名（默认 kugou.com / kgimg.com 及其子域）转发，见 server/proxy-guard.js
      const check = checkProxyUrl(target);
      if (!check.ok) {
        console.warn(`[proxy] blocked target host=${check.hostname || '(none)'} reason=${check.reason}`);
        res.status(403).send('forbidden target');
        return;
      }
      const proxyOpts = axiosProxyOptions(target);
      const commonOpts = {
        headers: {
          Referer: refererForProxyUrl(target),
          'User-Agent': req.headers['user-agent'] || 'Mozilla/5.0',
          ...(range ? { Range: range } : {}),
        },
        timeout: 10_000,        // connect / 首字节超时
        timeoutErrorMessage: 'upstream first-byte timeout',
        signal: ac.signal,
        validateStatus: s => s >= 200 && s < 400,
        // 重定向的每一跳都重新判定，跳到白名单外直接中止
        beforeRedirect: createRedirectGuard(),
        // CDN 走 KUGOU_PROXY；目标若是 127.0.0.1 / localhost 则强制直连。
        ...proxyOpts,
        ...(proxyOpts.proxy ? {} : { httpAgent: proxyHttpAgent, httpsAgent: proxyHttpsAgent }),
      };

      const isHead = req.method === 'HEAD';
      const upstream = isHead
        ? await axios.head(target, commonOpts)
        : await axios.get(target, { ...commonOpts, responseType: 'stream' });

      // 兜底：万一某一跳没走 beforeRedirect，最终地址也复查一次
      const finalUrl = upstream.request?.res?.responseUrl;
      if (finalUrl) {
        const finalCheck = checkProxyUrl(finalUrl);
        if (!finalCheck.ok) {
          upstream.data?.destroy?.();
          console.warn(`[proxy] blocked redirect host=${finalCheck.hostname || '(none)'} reason=${finalCheck.reason}`);
          res.status(403).send('forbidden target');
          return;
        }
      }

      const contentType = inferProxyContentType(finalUrl || target, upstream.headers['content-type']);
      if (contentType) res.setHeader('content-type', contentType);
      for (const h of ['content-length', 'content-range', 'last-modified']) {
        const v = upstream.headers[h];
        if (v) res.setHeader(h, v);
      }
      res.setHeader('accept-ranges', upstream.headers['accept-ranges'] || 'bytes');
      res.setHeader('etag', proxyEtagFor(finalUrl || target, upstream.headers, upstream.status));
      res.setHeader('cache-control', 'private, max-age=3600');
      res.status(upstream.status);

      if (isHead) {
        res.end();
        return;
      }

      // 拿到 response 后清掉 axios 的 timeout，body 读取不限时
      if (upstream.request?.socket) {
        upstream.request.socket.setTimeout(0);
      }

      upstream.data.pipe(res);
      upstream.data.on('error', err => {
        if (err.name === 'CanceledError' || err.code === 'ERR_CANCELED') return; // 客户端正常断开
        console.error('[proxy] upstream stream error:', err.message);
        try { res.end(); } catch { /* */ }
      });
    } catch (err) {
      if (err.name === 'CanceledError' || err.code === 'ERR_CANCELED') return;
      const blocked = findProxyBlock(err);
      if (blocked) {
        console.warn(`[proxy] blocked redirect host=${blocked.hostname || '(none)'} reason=${blocked.reason}`);
        if (!res.headersSent) res.status(403).send('forbidden target');
        else try { res.end(); } catch { /* */ }
        return;
      }
      console.error('[proxy] failed:', err.message);
      // 上游明确拒绝的状态（如 416 范围越界）透传给客户端，不吞成 502
      const upstreamStatus = err.response?.status;
      if (!res.headersSent) {
        if (upstreamStatus && upstreamStatus >= 400) {
          const cr = err.response?.headers?.['content-range'];
          if (cr) res.setHeader('content-range', cr);
          res.status(upstreamStatus).send('upstream rejected: ' + upstreamStatus);
        } else {
          res.status(502).send('upstream failed: ' + err.message);
        }
      } else try { res.end(); } catch { /* */ }
    }
  });

  // TTS 路由（/tts/<sha1>.mp3 读 cache/tts/<sha1>.mp3）
  mountTtsRoutes(app);

  // W2/W3 视图依赖的扩展 API
  function applyLiveSettings(applied = []) {
    broadcast({ type: 'settings-updated', applied });
  }

  mountSettingsRoutes(app, { onSettingsSaved: applyLiveSettings });
  mountLyricRoute(app);
  mountWeatherRoute(app);
  mountTasteRoutes(app, { rootDir });
  mountHealthRoute(app);
  mountKugouReloginRoutes(app);
  mountNeteaseReloginRoutes(app);
  mountQQReloginRoutes(app);
  mountStudioRoutes(app, { getRuntime: () => runtime });
  mountTestRoutes(app);
  mountPlaylistRoutes(app, {
    runtime,
    broadcast,
    onRuntimeChange,
    onRuntimeUrlSync: () => persistRuntime(),
  });
  mountExternalQueueRoutes(app, { runtime, broadcast, sendToClient, db, onRuntimeChange, ...externalQueueDeps });
  mountHostAskRoutes(app, {
    broadcast,
    sendToClient,
    getClientInfo: clientId => wsClients.clientInfoForId(clientId),
    ...(options.hostAsk || {}),
  });
  mountContinuePoolRoutes(app, { runtime, broadcast, sendToClient, db, ...continuePoolDeps });
  mountKugouImportApiRoute(app, { rootDir });
  mountUnmatchedRoute(app, { db });
  mountMemoryRoutes(app, { runtime, broadcast, db, rootDir });

  // ────────────────────────────────────────────────────────
  // HTTP server + WS upgrade
  // ────────────────────────────────────────────────────────
  const server = http.createServer(app);

  server.on('upgrade', (req, socket, head) => {
    const decision = authorizeUpgrade(req);
    if (!decision.ok) {
      const statusText = { 401: 'Unauthorized', 403: 'Forbidden' };
      if (decision.status && statusText[decision.status]) {
        socket.write(`HTTP/1.1 ${decision.status} ${statusText[decision.status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      }
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      ws._isAlive = true;
      ws.on('pong', () => { ws._isAlive = true; });
      const { leader } = wsClients.connect(ws);
      runtime.active = true;
      ws.send(JSON.stringify({ type: 'hello', runtime }));
      broadcast(leaderBroadcast(leader));
      ws.on('message', raw => {
        ws._isAlive = true;
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        if (msg?.type === 'ping') {
          if (ws.readyState === 1) {
            try { ws.send(JSON.stringify({ type: 'pong', ts: Date.now() })); } catch { /* ignore */ }
          }
          return;
        }
        if (msg?.type === 'identify') {
          const nextLeader = wsClients.identify(ws, msg);
          broadcast(leaderBroadcast(nextLeader));
          const identifiedId = typeof msg?.clientId === 'string' ? msg.clientId.trim() : '';
          if (identifiedId && ws.readyState === 1) {
            flushPendingToClient(identifiedId, ws);
          }
          return;
        }
        if (msg?.type === 'claim') {
          const nextLeader = wsClients.claim(ws, msg?.want === true || msg?.want === 'true');
          broadcast(leaderBroadcast(nextLeader));
          return;
        }
        if (msg?.type === 'progress') {
          if (!wsClients.isLeader(ws)) return;
          const beforeVol = runtime.volume;
          const beforeIndex = runtime.index;
          const beforePaused = runtime.paused;
          if (!applyProgress(runtime, msg)) return;
          if (runtime.volume !== beforeVol) volumeSaver.remember(runtime.volume);
          persistRuntime({ force: runtime.index !== beforeIndex || runtime.paused !== beforePaused });
          const entry = wsClients.getClient(ws);
          const origin = (typeof msg.clientId === 'string' && msg.clientId.trim()) || entry?.clientId || '';
          broadcast(progressBroadcast(runtime, origin));
        }
      });
      ws.on('close', () => {
        const closedEntry = wsClients.getClient(ws);
        const closedId = closedEntry?.clientId || '';
        if (closedId) {
          const pending = pendingFlushTimers.get(closedId);
          if (pending && pending.ws === ws) {
            clearFlushTimer(closedId);
          }
        }
        const nextLeader = wsClients.disconnect(ws);
        runtime.active = wsClients.size() > 0;
        broadcast(leaderBroadcast(nextLeader));
      });
    });
  });

  // 保活心跳：经 Tailscale DERP / 手机 NAT 代理时，定期 ping 防止空闲 WS 被静默切断；
  // 连续一整轮未收到 pong 的半开僵死连接主动断开，确保后续定向推歌及时落入离线暂存而非丢进黑洞。
  const wsPingIntervalMs = Number.isFinite(options.wsPingIntervalMs) && options.wsPingIntervalMs > 0
    ? options.wsPingIntervalMs
    : 20_000;
  const wsPingTimer = setInterval(() => {
    for (const ws of Array.from(wsClients.clients())) {
      if (ws._isAlive === false) {
        try { ws.terminate(); } catch { /* ignore */ }
        continue;
      }
      if (ws.readyState === 1) {
        ws._isAlive = false;
        try { ws.ping(); } catch { /* ignore */ }
      }
    }
    clientInbox.prune();
  }, wsPingIntervalMs);
  wsPingTimer.unref?.();
  wss.on('close', () => {
    clearInterval(wsPingTimer);
    clearAllInboxTimers();
  });

  function stopBackground() {
    clearInterval(wsPingTimer);
    clearAllInboxTimers();
    runtimeSaver.stop();
  }

  return {
    app,
    server,
    wss,
    runtime,
    broadcast,
    sendToClient,
    clientInbox,
    db,
    flushRuntime: () => runtimeSaver.flush(),
    stopBackground,
  };
}

// ────────────────────────────────────────────────────────
// 启动
// ────────────────────────────────────────────────────────
export async function start() {
  const PORT = Number(process.env.PORT) || 8080;
  const HOST = resolveListenHost();
  const instance = createApp();
  const { server, stopBackground } = instance;

  console.log('[claudio] 启动中...');
  warnRemovedInternalBrain({ db: dbApi });
  warnRemovedResidentDj({ db: dbApi });

  let shuttingDown = false;
  const stopAllBackground = () => {
    shuttingDown = true;
    instance.flushRuntime?.();
    stopAutoRefresh();
    stopNeteaseAutoRefresh();
    stopQQAutoRefresh();
    stopBackground();
  };
  process.on('SIGINT', () => { stopAllBackground(); process.exit(0); });
  process.on('SIGTERM', () => { stopAllBackground(); process.exit(0); });

  await new Promise((resolve, reject) => {
    const onError = err => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(PORT, HOST);
  });

  const shownHost = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
  console.log(`[claudio] listening on ${HOST}:${PORT}`);
  console.log(`[claudio] PWA:    http://${shownHost}:${PORT}/`);
  console.log(`[claudio] health: http://${shownHost}:${PORT}/api/health`);

  const login = await ensureLogin();
  if (!login.ok && login.transient) {
    console.warn('[claudio] 警告：KuGou 上游服务暂不可达，已跳过本次续期报错并安排短延迟重试。');
  } else if (login.ok && login.transient) {
    console.warn('[claudio] 提示：KuGou 当前凭证有效，但到期续期遇上游暂不可达，已安排短延迟重试。');
  } else if (!login.ok) {
    console.warn('[claudio] 警告：KuGou 登录未通过，搜索 / 播放可能受限。可继续启动以便先测试 Chat。');
  }

  if (musicService.providers.netease?.isEnabled?.()) {
    ensureNeteaseLogin()
      .then(async res => {
        if (shuttingDown) return;
        if (res?.transient) {
          console.warn(res.ok
            ? '[netease] 当前凭证有效，但到期续期遇上游暂不可达，已安排短延迟重试'
            : '[netease] 上游服务暂不可达，跳过预热并安排短延迟重试');
          startNeteaseAutoRefresh({ initialRetry: true });
          return;
        }
        startNeteaseAutoRefresh();
        if (res?.ok) return;
        const cookie = await musicService.providers.netease.ensureCookie();
        console.log(cookie
          ? '[netease] 匿名会话已就绪'
          : '[netease] 已启用（使用上游内置匿名会话）');
      })
      .catch(err => {
        console.warn('[netease] 预热跳过:', err.message);
        if (!shuttingDown) startNeteaseAutoRefresh();
      });
  }

  if (musicService.providers.qq?.isEnabled?.()) {
    ensureQQLogin()
      .then(res => {
        if (shuttingDown) return;
        startQQAutoRefresh({ initialRetry: Boolean(res?.transient) });
      })
      .catch(err => {
        console.warn('[qq] 登录态自检跳过:', err.message);
        if (!shuttingDown) startQQAutoRefresh();
      });
  }

  // 后台低频续期：只有在距上次成功续期超过 KUGOU_REFRESH_INTERVAL_HOURS（默认 24h）
  // 时才真正调 /login/token，避免「每次启动都登录」被上游风控。
  if (!shuttingDown) {
    startAutoRefresh({ initialRetry: Boolean(login?.transient) });
  }

  return instance;
}

function isDirectRun(metaUrl = import.meta.url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    const entry = fs.realpathSync(path.resolve(argv1));
    const current = fs.realpathSync(fileURLToPath(metaUrl));
    return process.platform === 'win32'
      ? entry.toLowerCase() === current.toLowerCase()
      : entry === current;
  } catch {
    return path.resolve(argv1) === fileURLToPath(metaUrl);
  }
}

if (isDirectRun()) {
  start().catch(err => {
    console.error('[claudio] 启动失败:', err);
    process.exit(1);
  });
}
