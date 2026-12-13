import { dbApi } from '../db.js';

const SENSITIVE_KV_RE = /(?:cookie|token|t1|vip_token|MUSIC_U|musickey|refresh_key|refresh_token|password|secret)\s*[=:]\s*(?:"[^"]*"|'[^']*'|[^;\s,&"']+)/gi;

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

export default {
  renewErrorKeys,
  sanitizeRenewError,
  recordRenewFailure,
  clearRenewFailure,
  readRenewFailure,
};
