import { dbApi } from '../db.js';

const SENSITIVE_KV_RE = /(?:cookie|token|t1|vip_token|MUSIC_U|musickey|refresh_key|refresh_token|password|secret)\s*[=:]\s*(?:"[^"]*"|'[^']*'|[^;\s,&"']+)/gi;

const TRANSIENT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNABORTED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'ERR_SOCKET_CLOSED',
]);

const LEGACY_DIRECT_TRANSIENT_SEGMENT_RES = [
  /^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ECONNABORTED|ENOTFOUND|EHOSTUNREACH|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|ERR_SOCKET_CLOSED)$/i,
  /^(?:connect|read|write|getaddrinfo|shutdown)\s+(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ECONNABORTED|ENOTFOUND|EHOSTUNREACH|EPIPE)(?:\s+[^\s;]+(?:\s+-\s+Local\s+\([^)]+\))?)?$/i,
  /^socket hang up$/i,
  /^timeout of \d+ms exceeded$/i,
  /^connect timeout(?: error)?$/i,
  /^(?:kugou|netease|qq)\s+api not running$/i,
  /^(?:酷狗|网易云|QQ\s*音乐)\s*API\s*服务未启动（[^）]+无法连接）$/i,
];

export function isDirectTransientErrorMessage(message) {
  if (typeof message !== 'string') return false;
  const trimmed = message.trim();
  if (!trimmed) return false;
  const segments = trimmed.split(';').map(s => s.trim()).filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every(seg => LEGACY_DIRECT_TRANSIENT_SEGMENT_RES.some(re => re.test(seg)));
}

export function extractErrorMessage(err) {
  if (err == null) return '';
  if (typeof err === 'string') return err.trim();
  if (typeof err.message === 'string' && err.message.trim()) return err.message.trim();
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    const joined = err.errors.map(extractErrorMessage).filter(Boolean).join('; ');
    if (joined) return joined;
  }
  if (typeof err.code === 'string' && err.code.trim()) return err.code.trim();
  return String(err).trim();
}

export function isTransientUpstreamError(errOrMessage, depth = 0) {
  if (errOrMessage == null) return false;
  if (typeof errOrMessage === 'string') return isDirectTransientErrorMessage(errOrMessage);
  if (typeof errOrMessage === 'object') {
    if (errOrMessage.response?.status != null) return false;
    if (depth > 4) return false;
    if (typeof errOrMessage.code === 'string' && TRANSIENT_ERROR_CODES.has(errOrMessage.code.toUpperCase())) {
      return true;
    }
    if (errOrMessage.cause && errOrMessage.cause !== errOrMessage && isTransientUpstreamError(errOrMessage.cause, depth + 1)) {
      return true;
    }
    if (Array.isArray(errOrMessage.errors) && errOrMessage.errors.some(item => isTransientUpstreamError(item, depth + 1))) {
      return true;
    }
    if (typeof errOrMessage.message === 'string' && isDirectTransientErrorMessage(errOrMessage.message)) {
      return true;
    }
    return false;
  }
  return isDirectTransientErrorMessage(String(errOrMessage));
}

export function renewErrorKeys(prefix) {
  const cleanPrefix = String(prefix || '').trim();
  return {
    errorKey: `${cleanPrefix}_last_renew_error`,
    failedAtKey: `${cleanPrefix}_last_renew_failed_at`,
    sourceKey: `${cleanPrefix}_last_renew_error_source`,
  };
}

export function sanitizeRenewError(reason) {
  const raw = String(reason ?? '');
  if (!raw.trim()) return '';
  const cleaned = raw
    .replace(SENSITIVE_KV_RE, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  return chars.length <= 200 ? cleaned : chars.slice(0, 200).join('');
}

export function recordRenewFailure(prefix, reason, { db = dbApi, now = Date.now(), source = 'confirmed' } = {}) {
  if (!db?.setPref) return;
  const { errorKey, failedAtKey, sourceKey } = renewErrorKeys(prefix);
  const text = sanitizeRenewError(reason) || 'renew failed';
  const ts = Number(now);
  const failedAt = Number.isFinite(ts) && ts > 0 ? ts : Date.now();
  const normalizedSource = String(source || 'confirmed').trim() || 'confirmed';
  db.setPref(errorKey, text);
  db.setPref(failedAtKey, String(failedAt));
  db.setPref(sourceKey, normalizedSource);
}

export function clearRenewFailure(prefix, { db = dbApi } = {}) {
  const { errorKey, failedAtKey, sourceKey } = renewErrorKeys(prefix);
  const hasError = Boolean(db?.getPref?.(errorKey));
  const hasFailedAt = Boolean(db?.getPref?.(failedAtKey));
  const hasSource = Boolean(db?.getPref?.(sourceKey));
  if (!hasError && !hasFailedAt && !hasSource) return;

  if (typeof db?.delPref === 'function') {
    if (hasError) db.delPref(errorKey);
    if (hasFailedAt) db.delPref(failedAtKey);
    if (hasSource) db.delPref(sourceKey);
    return;
  }
  if (typeof db?.setPref === 'function') {
    if (hasError) db.setPref(errorKey, '');
    if (hasFailedAt) db.setPref(failedAtKey, '');
    if (hasSource) db.setPref(sourceKey, '');
  }
}

export function readRenewFailure(prefix, { db = dbApi } = {}) {
  const { errorKey, failedAtKey } = renewErrorKeys(prefix);
  const rawErr = db?.getPref?.(errorKey);
  const lastRenewError = typeof rawErr === 'string' && rawErr.trim() ? rawErr.trim() : null;
  if (!lastRenewError) {
    return { lastRenewError: null, lastRenewFailedAt: null };
  }
  const ts = Number(db?.getPref?.(failedAtKey));
  return {
    lastRenewError,
    lastRenewFailedAt: Number.isFinite(ts) && ts > 0 ? ts : null,
  };
}

export function clearTransientRenewFailure(prefix, { db = dbApi } = {}) {
  const { lastRenewError } = readRenewFailure(prefix, { db });
  if (!lastRenewError) return false;
  const { sourceKey } = renewErrorKeys(prefix);
  const source = String(db?.getPref?.(sourceKey) || '').trim().toLowerCase();
  if (source && source !== 'transient') return false;
  if (!isDirectTransientErrorMessage(lastRenewError)) return false;
  clearRenewFailure(prefix, { db });
  return true;
}

export function parseRefreshIntervalMs(rawHours, defaultHours = 24) {
  const h = Number(rawHours);
  const hours = Number.isFinite(h) && h > 0 ? h : defaultHours;
  return hours * 60 * 60 * 1000;
}

export function computeRefreshTickMs(intervalMs) {
  return Math.max(5 * 60 * 1000, Math.min(intervalMs / 4, 6 * 60 * 60 * 1000));
}

export function hasRefreshIntervalElapsed(prefKey, { db = dbApi, now = Date.now(), intervalMs }) {
  const last = Number(db?.getPref?.(prefKey)) || 0;
  if (!last) return true;
  return now - last >= intervalMs;
}

export async function resolveCookieProbeState(cookie, { isAlive = null, probe, httpGet } = {}) {
  if (typeof isAlive !== 'function') {
    return probe(cookie, { httpGet });
  }
  try {
    const verdict = await isAlive(cookie, { httpGet });
    if (verdict === 'alive' || verdict === 'invalid' || verdict === 'unreachable') {
      return verdict;
    }
    return verdict ? 'alive' : 'invalid';
  } catch (err) {
    return isTransientUpstreamError(err) ? 'unreachable' : 'invalid';
  }
}

export function createAutoRefreshController({
  tag,
  isEnabled = () => true,
  getTickMs,
  ensureLogin,
  runRefreshTick,
  maxRetries = 2,
  defaultRetryDelayMs = 15_000,
}) {
  let refreshTimer = null;
  let retryTimer = null;
  let refreshGeneration = 0;

  function stopAutoRefresh() {
    refreshGeneration += 1;
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function startAutoRefresh(opts = {}) {
    stopAutoRefresh();
    if (!isEnabled()) return null;
    const gen = refreshGeneration;
    const {
      initialRetry = false,
      retryDelayMs = defaultRetryDelayMs,
      ...tickOpts
    } = opts;
    const delayMs = Number.isFinite(Number(retryDelayMs)) && Number(retryDelayMs) > 0
      ? Number(retryDelayMs)
      : defaultRetryDelayMs;
    let transientRetries = 0;

    const scheduleRetry = mode => {
      if (gen !== refreshGeneration || transientRetries >= maxRetries) return;
      if (retryTimer) clearTimeout(retryTimer);
      transientRetries += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (gen !== refreshGeneration) return;
        const run = mode === 'ensure' ? ensureLogin(tickOpts) : runRefreshTick(tickOpts);
        run
          .then(res => {
            if (gen !== refreshGeneration) return;
            if (res?.transient) {
              scheduleRetry(mode);
            } else {
              transientRetries = 0;
            }
          })
          .catch(err => {
            console.warn(`[${tag}] 短延迟重试异常：`, extractErrorMessage(err));
          });
      }, delayMs);
      retryTimer.unref?.();
    };

    refreshTimer = setInterval(() => {
      if (gen !== refreshGeneration) return;
      runRefreshTick(tickOpts)
        .then(res => {
          if (gen !== refreshGeneration) return;
          if (res?.transient) {
            scheduleRetry('tick');
          } else {
            transientRetries = 0;
          }
        })
        .catch(err => {
          console.warn(`[${tag}] 巡检异常：`, extractErrorMessage(err));
        });
    }, getTickMs());
    refreshTimer.unref?.();

    if (initialRetry) {
      scheduleRetry('ensure');
    }
    return refreshTimer;
  }

  return { startAutoRefresh, stopAutoRefresh };
}

export default {
  renewErrorKeys,
  sanitizeRenewError,
  extractErrorMessage,
  isDirectTransientErrorMessage,
  isTransientUpstreamError,
  recordRenewFailure,
  clearRenewFailure,
  clearTransientRenewFailure,
  readRenewFailure,
  parseRefreshIntervalMs,
  computeRefreshTickMs,
  hasRefreshIntervalElapsed,
  resolveCookieProbeState,
  createAutoRefreshController,
};
