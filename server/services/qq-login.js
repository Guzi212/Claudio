// QQ 音乐低频凭证续期与启动登录态自检（实际 Credential 与设备指纹由 scripts/qq-music-server.py 持久化）。
//
// 防风控策略：
// - 默认每 24h（QQ_REFRESH_INTERVAL_HOURS 可调）最多调一次 /login/refresh；
// - 未到间隔、未登录、或凭证无 refresh_key/refresh_token 时完全不触发腾讯侧 LoginServer 请求；
// - 日志与接口全程只记录 musicid 与时间戳，严禁输出 musickey / refresh_key 明文。
import axios from 'axios';
import 'dotenv/config';
import { dbApi } from '../db.js';
import { axiosProxyOptions } from '../outbound-proxy.js';
import {
  clearRenewFailure,
  clearTransientRenewFailure,
  extractErrorMessage,
  isTransientUpstreamError,
  recordRenewFailure,
} from './renew-status.js';

export const REFRESHED_AT_PREF = 'qq_token_refreshed_at';
export const MUSICID_PREF = 'qq_musicid';

const MAX_TRANSIENT_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 15_000;

export function qqBaseUrl() {
  return String(process.env.QQ_API_BASE || '').trim().replace(/\/+$/, '');
}

export function refreshIntervalMs() {
  const h = Number(process.env.QQ_REFRESH_INTERVAL_HOURS);
  const hours = Number.isFinite(h) && h > 0 ? h : 24;
  return hours * 60 * 60 * 1000;
}

function tickMs() {
  const interval = refreshIntervalMs();
  return Math.max(5 * 60 * 1000, Math.min(interval / 4, 6 * 60 * 60 * 1000));
}

async function defaultGet(url, params = {}) {
  const r = await axios.get(url, { params, timeout: 6_000, ...axiosProxyOptions(url) });
  return r.data;
}

async function defaultPost(url, params = {}) {
  const r = await axios.post(url, null, { params, timeout: 8_000, ...axiosProxyOptions(url) });
  return r.data;
}

export function needsRenew({ db = dbApi, now = Date.now(), intervalMs = refreshIntervalMs() } = {}) {
  const last = Number(db.getPref(REFRESHED_AT_PREF)) || 0;
  if (!last) return true;
  return now - last >= intervalMs;
}

export async function fetchQQLoginStatus({ httpGet = defaultGet } = {}) {
  const base = qqBaseUrl();
  if (!base) return { ok: false, loggedIn: false, reason: 'QQ_API_BASE 未配置' };
  try {
    const data = await httpGet(`${base}/login/status`);
    return data && typeof data === 'object' ? data : { ok: false, loggedIn: false };
  } catch (err) {
    return {
      ok: false,
      loggedIn: false,
      ...(isTransientUpstreamError(err) ? { transient: true } : {}),
      reason: extractErrorMessage(err) || 'status check failed',
    };
  }
}

export async function renewToken({
  httpPost = defaultPost,
  db = dbApi,
  now = Date.now(),
} = {}) {
  const base = qqBaseUrl();
  if (!base) return { ok: false, reason: 'QQ_API_BASE 未配置' };

  let data;
  try {
    data = await httpPost(`${base}/login/refresh`);
  } catch (err) {
    const status = err?.response?.status;
    if (status === 404) {
      return { ok: false, reason: 'qq wrapper 尚未支持 /login/refresh（重启 wrapper 后生效）' };
    }
    return {
      ok: false,
      ...(isTransientUpstreamError(err) ? { transient: true } : {}),
      reason: extractErrorMessage(err) || 'refresh failed',
    };
  }

  if (!data?.ok) {
    return { ok: false, reason: data?.reason || data?.error || 'refresh failed' };
  }

  db.setPref(REFRESHED_AT_PREF, String(now));
  if (data.musicid) {
    db.setPref(MUSICID_PREF, String(data.musicid));
  }
  clearRenewFailure('qq', { db });
  return {
    ok: true,
    musicid: Number(data.musicid || 0),
    expiresAt: data.expiresAt ?? null,
    keyExpiresIn: data.keyExpiresIn ?? null,
  };
}

/**
 * 启动时检查 QQ wrapper 当前登录态；若已登录且支持刷新、且凭证年龄超过续期间隔或已过期，则低频刷新一次。
 */
export async function ensureLogin({
  db = dbApi,
  httpGet = defaultGet,
  httpPost = defaultPost,
  now = Date.now(),
} = {}) {
  if (!qqBaseUrl()) {
    return { ok: false, source: null, skipped: true };
  }

  const status = await fetchQQLoginStatus({ httpGet });
  if (status.transient) {
    console.warn('[qq-login] 上游服务暂不可达，跳过本次启动登录检查与续期：', status.reason);
    return { ok: false, source: null, transient: true };
  }
  if (!status.ok || !status.loggedIn) {
    return { ok: false, source: 'unauthenticated' };
  }

  clearTransientRenewFailure('qq', { db });
  if (status.musicid) {
    db.setPref(MUSICID_PREF, String(status.musicid));
  }

  // 若 wrapper 回报了准确的凭证创建时间，同步进 state.db 作为节流基准，防止刚扫码就重启触发刷新
  if (Number(status.credentialCreatedAt) > 0 && !db.getPref(REFRESHED_AT_PREF)) {
    db.setPref(REFRESHED_AT_PREF, String(status.credentialCreatedAt));
  }

  if (status.canRefresh === false) {
    console.log(`[qq-login] OK · 已登录 (musicid=${status.musicid || '?'}) · 无 refresh_key，跳过自动续期`);
    return { ok: true, source: 'static' };
  }

  const shouldRefresh = Boolean(status.expired) || needsRenew({ db, now });
  if (!shouldRefresh) {
    console.log(`[qq-login] OK · 已登录 (musicid=${status.musicid || '?'})`);
    return { ok: true, source: 'file' };
  }

  const renewed = await renewToken({ httpPost, db, now });
  if (renewed.ok) {
    const hours = Math.round(refreshIntervalMs() / 3_600_000);
    console.log(`[qq-login] OK · 凭证已低频续期 (musicid=${renewed.musicid || status.musicid || '?'}, 约每 ${hours}h 一次)`);
    return { ok: true, source: 'renewed' };
  }

  if (renewed.transient) {
    console.warn('[qq-login] 上游服务暂不可达，跳过本次续期错误记录：', renewed.reason);
    return { ok: true, source: 'file', transient: true };
  }
  recordRenewFailure('qq', renewed.reason, { db, now });
  console.warn('[qq-login] 续期未成功（继续使用当前凭证）：', renewed.reason);
  return { ok: true, source: 'file' };
}

export async function runRefreshTick({
  db = dbApi,
  httpGet = defaultGet,
  httpPost = defaultPost,
  log = console.log,
  now = Date.now(),
} = {}) {
  if (!qqBaseUrl()) return { ok: false, reason: 'QQ_API_BASE 未配置' };
  if (!needsRenew({ db, now })) return { ok: false, reason: '未到续期时间' };

  const status = await fetchQQLoginStatus({ httpGet });
  if (status.transient) {
    log('[qq-login] 巡检：上游服务暂不可达，延后重试 ·', status.reason);
    return { ok: false, transient: true, reason: status.reason || '上游服务暂不可达' };
  }
  if (!status.ok || !status.loggedIn) {
    return { ok: false, reason: '未登录' };
  }
  clearTransientRenewFailure('qq', { db });
  if (status.canRefresh === false) {
    return { ok: false, reason: '凭证不含 refresh_key，不可刷新' };
  }
  if (!status.expired && Number.isFinite(status.credentialAgeMs) && status.credentialAgeMs < refreshIntervalMs()) {
    db.setPref(REFRESHED_AT_PREF, String(Math.max(1, now - Number(status.credentialAgeMs))));
    return { ok: false, reason: '未到续期时间' };
  }

  const r = await renewToken({ httpPost, db, now });
  if (r.ok) {
    log(`[qq-login] 巡检：凭证已续期 (musicid=${r.musicid || status.musicid || '?'})`);
  } else if (r.transient) {
    log('[qq-login] 巡检：上游服务暂不可达，延后重试 ·', r.reason);
  } else {
    recordRenewFailure('qq', r.reason, { db, now });
    log('[qq-login] 巡检：续期未成功 ·', r.reason);
  }
  return r;
}

let refreshTimer = null;
let retryTimer = null;
let refreshGeneration = 0;

export function startAutoRefresh(opts = {}) {
  stopAutoRefresh();
  if (!qqBaseUrl()) return null;
  const gen = refreshGeneration;
  const {
    initialRetry = false,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    ...tickOpts
  } = opts;
  const delayMs = Number.isFinite(Number(retryDelayMs)) && Number(retryDelayMs) > 0
    ? Number(retryDelayMs)
    : DEFAULT_RETRY_DELAY_MS;
  let transientRetries = 0;

  const scheduleRetry = mode => {
    if (gen !== refreshGeneration || transientRetries >= MAX_TRANSIENT_RETRIES) return;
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
          console.warn('[qq-login] 短延迟重试异常：', extractErrorMessage(err));
        });
    }, delayMs);
    if (typeof retryTimer.unref === 'function') retryTimer.unref();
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
        console.warn('[qq-login] 巡检异常：', extractErrorMessage(err));
      });
  }, tickMs());
  if (typeof refreshTimer.unref === 'function') refreshTimer.unref();

  if (initialRetry) {
    scheduleRetry('ensure');
  }
  return refreshTimer;
}

export function stopAutoRefresh() {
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

export default {
  REFRESHED_AT_PREF,
  MUSICID_PREF,
  qqBaseUrl,
  refreshIntervalMs,
  needsRenew,
  fetchQQLoginStatus,
  renewToken,
  ensureLogin,
  runRefreshTick,
  startAutoRefresh,
  stopAutoRefresh,
};
