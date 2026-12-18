// 播放页主持人对话框中转（桌面端 / 网页端 / 手机独立端）：
// 前端只调同源 POST /api/host/ask（走现有 authMiddleware 鉴权，零前端密钥），
// 后端仅向本机配置的主持人 Webhook 服务单一目标助手投递，
// 按真实发送端标注来源（desktop / mobile / web / unknown），仅手机独立端携带 targetClientId 定向路由。
import fs from 'node:fs';
import { normalizeClientDelivery } from '../client-inbox.js';

const DEFAULT_WEBHOOK_BASE = 'http://127.0.0.1:18790';
const DEFAULT_TARGET_ASSISTANT = 'claudio';
const MAX_MESSAGE_CHARS = 300;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 6;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;

const ORIGIN_META = Object.freeze({
  desktop: Object.freeze({
    origin: 'desktop',
    source: 'Claudio桌面端',
    header: '来自 Claudio 桌面端（desktop）播放页对话框的指令：',
    nowPlayingLabel: '桌面当前曲目',
  }),
  mobile: Object.freeze({
    origin: 'mobile',
    source: 'Claudio手机端',
    header: '来自 Claudio 手机播放页对话框的指令：',
    nowPlayingLabel: '手机当前曲目',
  }),
  web: Object.freeze({
    origin: 'web',
    source: 'Claudio网页端',
    header: '来自 Claudio 网页端（web）播放页对话框的指令：',
    nowPlayingLabel: '当前曲目',
  }),
  unknown: Object.freeze({
    origin: 'unknown',
    source: 'Claudio',
    header: '来自 Claudio 播放页对话框的指令（来源端未知）：',
    nowPlayingLabel: '当前曲目',
  }),
});

function parseOptionalBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  return undefined;
}

export function resolveClientOrigin({ clientOrigin = '', clientKind = '', standalone, wsClient = null } = {}) {
  const rawOrigin = String(clientOrigin ?? '').trim().toLowerCase();
  const rawKind = String(clientKind ?? '').trim().toLowerCase();
  const wsKind = String(wsClient?.kind ?? '').trim().toLowerCase();
  const parsedStandalone = parseOptionalBoolean(standalone);
  const effectiveStandalone = typeof parsedStandalone === 'boolean'
    ? parsedStandalone
    : Boolean(wsClient?.standalone);

  if (rawKind === 'electron' || rawOrigin === 'desktop' || rawOrigin === 'electron' || wsKind === 'electron') {
    return {
      origin: 'desktop',
      standalone: false,
      source: ORIGIN_META.desktop.source,
    };
  }
  if (effectiveStandalone === true) {
    return {
      origin: 'mobile',
      standalone: true,
      source: ORIGIN_META.mobile.source,
    };
  }
  if (rawOrigin === 'web' || rawOrigin === 'browser' || rawKind === 'pwa' || wsKind === 'pwa') {
    return {
      origin: 'web',
      standalone: false,
      source: ORIGIN_META.web.source,
    };
  }
  return {
    origin: 'unknown',
    standalone: false,
    source: ORIGIN_META.unknown.source,
  };
}

function clipChars(raw, max) {
  const text = String(raw ?? '').trim();
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

function readSecretFromEnvFile(envPath) {
  try {
    if (!envPath || !fs.existsSync(envPath)) return '';
    const content = fs.readFileSync(envPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const m = line.match(/^WEBHOOK_SECRET\s*=\s*(.*)$/);
      if (!m) continue;
      let val = m[1].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (val) return val;
    }
  } catch { /* ignore */ }
  return '';
}

export function resolveWebhookSecret(env = process.env) {
  const direct = String(env.CLAUDIO_HOST_WEBHOOK_SECRET || env.MIRASIM_WEBHOOK_SECRET || '').trim();
  if (direct) return direct;
  const envFile = String(env.CLAUDIO_HOST_WEBHOOK_ENV_PATH || env.MIRASIM_WEBHOOK_ENV_PATH || '').trim();
  if (!envFile) return '';
  return readSecretFromEnvFile(envFile);
}

export function buildHostPrompt({
  message,
  clientId = '',
  standalone,
  clientKind = '',
  clientOrigin = '',
  wsClient = null,
  nowPlaying = null,
}) {
  const resolved = resolveClientOrigin({ clientOrigin, clientKind, standalone, wsClient });
  const meta = ORIGIN_META[resolved.origin];
  const lines = [
    meta.header,
    `用户原话：${message}`,
  ];
  if (nowPlaying && (nowPlaying.title || nowPlaying.artist)) {
    const label = [nowPlaying.title, nowPlaying.artist].filter(Boolean).join(' - ');
    lines.push(`${meta.nowPlayingLabel}：${label}`);
  }
  if (resolved.origin === 'mobile' && resolved.standalone && clientId) {
    lines.push(
      '',
      `【重要：定向控制当前手机（targetClientId="${clientId}"），不要打断电脑播放】`,
      '- 选歌/换歌请调用 POST http://127.0.0.1:8080/api/queue/external，JSON 必带 "targetClientId": "' + clientId + '"、tracks 和简短 say（会在手机对话框显示）。',
      '- 播放/暂停/切歌/调音量请调用 POST http://127.0.0.1:8080/api/control，JSON 必带 "targetClientId": "' + clientId + '"、command（play/pause/toggle/next/prev/volume）和可选 say。',
      '- 若只需文字回复不改播放，可调用 POST http://127.0.0.1:8080/api/host/reply，JSON 带 "targetClientId": "' + clientId + '" 和 "text"。',
    );
  } else if (resolved.origin === 'desktop') {
    lines.push(
      '',
      '请直接控制电脑主队列与播放：通过本机 http://127.0.0.1:8080/api/queue/external 或 /api/control 响应，并在 say 里给一句简短口播反馈；若只需文字回复，可调用 POST http://127.0.0.1:8080/api/host/reply 传 "text"。',
    );
  } else {
    lines.push(
      '',
      '请按 Claudio 主持人规范通过本机 http://127.0.0.1:8080/api/queue/external 或 /api/control 响应，并在 say 里给一句简短口播反馈；若只需文字回复，可调用 POST http://127.0.0.1:8080/api/host/reply 传 "text"。',
    );
  }
  return lines.join('\n');
}

export function createRateLimiter({ max = RATE_MAX_REQUESTS, windowMs = RATE_WINDOW_MS, now = () => Date.now() } = {}) {
  const buckets = new Map();
  return function check(key) {
    const t = now();
    const list = (buckets.get(key) || []).filter(ts => t - ts < windowMs);
    if (list.length >= max) {
      const oldest = list[0];
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (t - oldest)) / 1000));
      buckets.set(key, list);
      return { ok: false, retryAfterSec };
    }
    list.push(t);
    buckets.set(key, list);
    // 防止 key 无限增长
    if (buckets.size > 500) {
      for (const [k, v] of buckets) {
        if (!v.some(ts => t - ts < windowMs)) buckets.delete(k);
      }
    }
    return { ok: true, retryAfterSec: 0 };
  };
}

export function mountHostAskRoutes(app, deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const sendToClient = typeof deps.sendToClient === 'function' ? deps.sendToClient : () => 0;
  const broadcast = typeof deps.broadcast === 'function' ? deps.broadcast : () => {};
  const getClientInfo = typeof deps.getClientInfo === 'function' ? deps.getClientInfo : () => null;
  const getSecret = typeof deps.getSecret === 'function' ? deps.getSecret : () => resolveWebhookSecret();
  const webhookBase = String(
    deps.webhookBase
      || process.env.CLAUDIO_HOST_WEBHOOK_URL
      || process.env.MIRASIM_WEBHOOK_URL
      || DEFAULT_WEBHOOK_BASE,
  ).replace(/\/+$/, '');
  const targetAssistant = String(
    deps.targetAssistant
      || process.env.CLAUDIO_HOST_WEBHOOK_TARGET
      || DEFAULT_TARGET_ASSISTANT,
  ).trim() || DEFAULT_TARGET_ASSISTANT;
  const checkLimit = createRateLimiter({
    max: deps.rateMax ?? RATE_MAX_REQUESTS,
    windowMs: deps.rateWindowMs ?? RATE_WINDOW_MS,
    now: deps.now,
  });

  app.post('/api/host/ask', async (req, res) => {
    const body = req.body || {};
    const rawMsg = typeof body.message === 'string' ? body.message.trim() : '';
    if (!rawMsg) {
      res.status(400).json({ ok: false, error: '请输入想对主持人说的内容' });
      return;
    }
    const message = clipChars(rawMsg, MAX_MESSAGE_CHARS);
    const rawClientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
    const clientId = CLIENT_ID_RE.test(rawClientId) ? rawClientId : '';
    const standaloneInput = parseOptionalBoolean(body.standalone);
    const wsClient = clientId ? getClientInfo(clientId) : null;
    const rawClientKind = body.clientKind ?? body.kind;
    const resolved = resolveClientOrigin({
      clientOrigin: body.clientOrigin,
      clientKind: rawClientKind,
      standalone: standaloneInput,
      wsClient,
    });
    const targetClientId = resolved.origin === 'mobile' && resolved.standalone && clientId ? clientId : null;
    const nowPlaying = body.nowPlaying && typeof body.nowPlaying === 'object'
      ? {
          title: clipChars(body.nowPlaying.title, 80),
          artist: clipChars(body.nowPlaying.artist, 60),
        }
      : null;

    const rateKey = clientId || req.socket?.remoteAddress || 'anon';
    const limit = checkLimit(rateKey);
    if (!limit.ok) {
      res.setHeader('Retry-After', String(limit.retryAfterSec));
      res.status(429).json({
        ok: false,
        error: `发送太频繁，请 ${limit.retryAfterSec} 秒后再试`,
        retryAfterSec: limit.retryAfterSec,
      });
      return;
    }

    const secret = getSecret();
    if (!secret) {
      res.status(503).json({ ok: false, error: '本机主持人 Webhook 未配置' });
      return;
    }

    const requestId = `host-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const text = buildHostPrompt({
      message,
      clientId,
      standalone: resolved.standalone,
      clientKind: rawClientKind,
      clientOrigin: resolved.origin,
      wsClient,
      nowPlaying,
    });
    const url = `${webhookBase}/webhook/assistant/${encodeURIComponent(targetAssistant)}`;

    try {
      const upstream = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Authorization: `Bearer ${secret}`,
          'X-Webhook-Id': requestId,
        },
        body: JSON.stringify({
          source: resolved.source,
          text,
        }),
      });
      if (!upstream.ok) {
        res.status(502).json({ ok: false, error: `主持人通道返回 HTTP ${upstream.status}` });
        return;
      }
      res.status(202).json({
        ok: true,
        accepted: true,
        requestId,
        clientOrigin: resolved.origin,
        source: resolved.source,
        targetClientId,
      });
    } catch (err) {
      console.error('[host-ask] relay failed:', err.message);
      res.status(502).json({ ok: false, error: '无法连接本机主持人通道' });
    }
  });

  app.post('/api/host/reply', (req, res) => {
    const body = req.body || {};
    const text = clipChars(body.text || body.say, 500);
    if (!text) {
      res.status(400).json({ ok: false, error: 'text 必填' });
      return;
    }
    const rawTarget = typeof body.targetClientId === 'string' ? body.targetClientId.trim() : '';
    const targetClientId = CLIENT_ID_RE.test(rawTarget) ? rawTarget : '';
    const event = {
      type: 'host-reply',
      text,
      ts: Date.now(),
      ...(targetClientId ? { targetClientId } : {}),
    };
    if (targetClientId) {
      const delivery = normalizeClientDelivery(sendToClient(targetClientId, event));
      if (delivery.ok === false) {
        res.status(delivery.busy ? 503 : 500).json({
          ok: false,
          error: '离线暂存写入失败，请稍后重试',
          targetClientId,
          delivered: 0,
          queued: false,
          pending: delivery.pending,
        });
        return;
      }
      res.json({
        ok: true,
        targetClientId,
        delivered: delivery.delivered,
        queued: delivery.queued,
        pending: delivery.pending,
      });
      return;
    }
    broadcast(event);
    res.json({ ok: true, targetClientId: null, delivered: null });
  });
}

export default { mountHostAskRoutes, buildHostPrompt, resolveClientOrigin, createRateLimiter, resolveWebhookSecret };
