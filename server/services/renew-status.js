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

const TRANSIENT_ERROR_RE = /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ECONNABORTED|ENOTFOUND|EHOSTUNREACH|EPIPE)\b|socket hang up|api not running|服务未启动|无法连接/i;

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
  if (typeof errOrMessage === 'string') return TRANSIENT_ERROR_RE.test(errOrMessage);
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
    if (typeof errOrMessage.message === 'string' && TRANSIENT_ERROR_RE.test(errOrMessage.message)) {
      return true;
    }
    return false;
  }
  return TRANSIENT_ERROR_RE.test(String(errOrMessage));
}

export function renewErrorKeys(prefix) {
  const cleanPrefix = String(prefix || '').trim();
  return {
    errorKey: `${cleanPrefix}_last_renew_error`,
    failedAtKey: `${cleanPrefix}_last_renew_failed_at`,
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

export function recordRenewFailure(prefix, reason, { db = dbApi, now = Date.now() } = {}) {
  if (!db?.setPref) return;
  const { errorKey, failedAtKey } = renewErrorKeys(prefix);
  const text = sanitizeRenewError(reason) || 'renew failed';
  const ts = Number(now);
  const failedAt = Number.isFinite(ts) && ts > 0 ? ts : Date.now();
  db.setPref(errorKey, text);
  db.setPref(failedAtKey, String(failedAt));
}

export function clearRenewFailure(prefix, { db = dbApi } = {}) {
  const { errorKey, failedAtKey } = renewErrorKeys(prefix);
  const hasError = Boolean(db?.getPref?.(errorKey));
  const hasFailedAt = Boolean(db?.getPref?.(failedAtKey));
  if (!hasError && !hasFailedAt) return;

  if (typeof db?.delPref === 'function') {
    if (hasError) db.delPref(errorKey);
    if (hasFailedAt) db.delPref(failedAtKey);
    return;
  }
  if (typeof db?.setPref === 'function') {
    if (hasError) db.setPref(errorKey, '');
    if (hasFailedAt) db.setPref(failedAtKey, '');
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
  if (!lastRenewError || !isTransientUpstreamError(lastRenewError)) return false;
  clearRenewFailure(prefix, { db });
  return true;
}

export default {
  renewErrorKeys,
  sanitizeRenewError,
  extractErrorMessage,
  isTransientUpstreamError,
  recordRenewFailure,
  clearRenewFailure,
  clearTransientRenewFailure,
  readRenewFailure,
};
