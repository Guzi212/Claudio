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
};
