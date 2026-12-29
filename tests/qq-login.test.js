import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  REFRESHED_AT_PREF,
  MUSICID_PREF,
  refreshIntervalMs,
  needsRenew,
  renewToken,
  ensureLogin,
  runRefreshTick,
  startAutoRefresh,
  stopAutoRefresh,
} from '../server/services/qq-login.js';
import {
  clearTransientRenewFailure,
  readRenewFailure,
} from '../server/services/renew-status.js';
import { dbApi } from '../server/db.js';
import {
  startQQRelogin,
  checkQQRelogin,
  mountQQReloginRoutes,
} from '../server/api/qq-relogin.js';

const HOUR = 60 * 60 * 1000;

function fakeDb(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getPref: k => (store.has(k) ? store.get(k) : null),
    setPref: vi.fn((k, v) => { store.set(k, String(v)); }),
    _store: store,
  };
}

beforeEach(() => {
  process.env.QQ_API_BASE = 'http://127.0.0.1:33402';
  delete process.env.QQ_REFRESH_INTERVAL_HOURS;
});

afterEach(() => {
  stopAutoRefresh();
  delete process.env.QQ_API_BASE;
  delete process.env.QQ_REFRESH_INTERVAL_HOURS;
});

describe('QQ 扫码接口契约与持久化', () => {
  it('startQQRelogin 支持 qq 与 wx 两种扫码类型', async () => {
    const httpPost = vi.fn(async (_url, params) => ({
      ok: true,
      key: 'qq-key-1',
      type: params.type,
      qrImg: 'data:image/png;base64,QQQR',
    }));
    const qqOut = await startQQRelogin('qq', { httpPost });
    expect(qqOut).toMatchObject({ ok: true, type: 'qq', key: 'qq-key-1' });
    const wxOut = await startQQRelogin('wx', { httpPost });
    expect(wxOut).toMatchObject({ ok: true, type: 'wx' });
  });

  it('checkQQRelogin 在 status=4 登录成功时写入刷新时间戳与 musicid，并标记 savedCookie=true', async () => {
    const db = fakeDb();
    const now = 1_760_000_000_000;
    const httpGet = vi.fn(async () => ({
      ok: true,
      status: 4,
      statusText: '成功',
      loggedIn: true,
      musicid: 123456789,
    }));

    const out = await checkQQRelogin('k1', { httpGet, db, now });
    expect(out).toMatchObject({
      ok: true,
      status: 4,
      loggedIn: true,
      savedCookie: true,
      musicid: 123456789,
    });
    expect(db._store.get(REFRESHED_AT_PREF)).toBe(String(now));
    expect(db._store.get(MUSICID_PREF)).toBe('123456789');
  });

  it('checkQQRelogin 遇到 404 过期二维码归一化为 status=0，不抛 502', async () => {
    const db = fakeDb();
    const httpGet = vi.fn(async () => {
      const err = new Error('Request failed with status code 404');
      err.response = { status: 404, data: { ok: false, error: 'expired' } };
      throw err;
    });
    const out = await checkQQRelogin('expired-key', { httpGet, db });
    expect(out).toEqual({
      ok: true,
      status: 0,
      statusText: '已过期',
      savedCookie: false,
      loggedIn: false,
    });
  });

  it('mountQQReloginRoutes 缺少 QQ_API_BASE 时返回 400', async () => {
    delete process.env.QQ_API_BASE;
    const routes = {};
    mountQQReloginRoutes({
      post: (p, h) => { routes[`POST ${p}`] = h; },
      get: (p, h) => { routes[`GET ${p}`] = h; },
    });
    const res = {
      statusCode: 200,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(o) { this.body = o; return this; },
    };
    await routes['POST /api/qq/relogin/start']({ query: {} }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.ok).toBe(false);
  });
});

describe('QQ 低频续期与防风控保护', () => {
  it('refreshIntervalMs 默认 24h，可由环境变量覆盖', () => {
    expect(refreshIntervalMs()).toBe(24 * HOUR);
    process.env.QQ_REFRESH_INTERVAL_HOURS = '8';
    expect(refreshIntervalMs()).toBe(8 * HOUR);
    expect(needsRenew({ db: fakeDb() })).toBe(true);
  });

  it('未登录或无 refresh_key 时绝不调用 /login/refresh（防风控）', async () => {
    const httpPost = vi.fn();
    const unauthGet = vi.fn(async () => ({ ok: true, loggedIn: false, musicid: 0 }));
    expect(await runRefreshTick({ db: fakeDb(), httpGet: unauthGet, httpPost, log: () => {} })).toEqual({
      ok: false,
      reason: '未登录',
    });
    expect(httpPost).not.toHaveBeenCalled();

    const staticGet = vi.fn(async () => ({
      ok: true,
      loggedIn: true,
      musicid: 88888,
      canRefresh: false,
    }));
    expect(await runRefreshTick({ db: fakeDb(), httpGet: staticGet, httpPost, log: () => {} })).toEqual({
      ok: false,
      reason: '凭证不含 refresh_key，不可刷新',
    });
    expect(httpPost).not.toHaveBeenCalled();
  });

  it('刚扫码的年轻凭证（credentialAgeMs < 24h）不重复调 /login/refresh', async () => {
    const now = 1_760_000_000_000;
    const db = fakeDb();
    const httpPost = vi.fn();
    const httpGet = vi.fn(async () => ({
      ok: true,
      loggedIn: true,
      musicid: 88888,
      canRefresh: true,
      credentialAgeMs: 2 * HOUR,
      expired: false,
    }));

    const out = await runRefreshTick({ db, httpGet, httpPost, log: () => {}, now });
    expect(out).toEqual({ ok: false, reason: '未到续期时间' });
    expect(httpPost).not.toHaveBeenCalled();
    expect(Number(db._store.get(REFRESHED_AT_PREF))).toBe(now - 2 * HOUR);
  });

  it('到点且可刷新时调用一次 /login/refresh 并记录续期时间', async () => {
    const now = 1_760_000_000_000;
    const db = fakeDb({ [REFRESHED_AT_PREF]: String(now - 26 * HOUR) });
    const httpGet = vi.fn(async () => ({
      ok: true,
      loggedIn: true,
      musicid: 99999,
      canRefresh: true,
      credentialAgeMs: 26 * HOUR,
      expired: false,
    }));
    const httpPost = vi.fn(async () => ({
      ok: true,
      loggedIn: true,
      musicid: 99999,
      expiresAt: now + 72 * HOUR,
      keyExpiresIn: 259200,
    }));

    const out = await runRefreshTick({ db, httpGet, httpPost, log: () => {}, now });
    expect(out.ok).toBe(true);
    expect(httpPost).toHaveBeenCalledTimes(1);
    expect(db._store.get(REFRESHED_AT_PREF)).toBe(String(now));
    expect(db._store.get(MUSICID_PREF)).toBe('99999');
  });

  it('runRefreshTick 续期失败记录脱敏错误与时间，扫码重登成功后清空', async () => {
    const now = 1_760_000_000_000;
    const db = fakeDb({ [REFRESHED_AT_PREF]: String(now - 26 * HOUR) });
    const httpGet = vi.fn(async () => ({
      ok: true,
      loggedIn: true,
      musicid: 99999,
      canRefresh: true,
      credentialAgeMs: 26 * HOUR,
      expired: false,
    }));
    const httpPost = vi.fn(async () => ({
      ok: false,
      reason: 'musickey=QQ_SECRET_1 expired',
    }));

    const failOut = await runRefreshTick({ db, httpGet, httpPost, log: () => {}, now });
    expect(failOut.ok).toBe(false);
    expect(db._store.get('qq_last_renew_error')).not.toContain('QQ_SECRET_1');
    expect(db._store.get('qq_last_renew_error')).toContain('[redacted]');
    expect(db._store.get('qq_last_renew_failed_at')).toBe(String(now));

    const qrGet = vi.fn(async () => ({
      ok: true,
      status: 4,
      statusText: '成功',
      loggedIn: true,
      musicid: 99999,
    }));
    await checkQQRelogin('k-reset', { httpGet: qrGet, db, now: now + 1000 });
    expect(db._store.get('qq_last_renew_error')).toBe('');
    expect(db._store.get('qq_last_renew_failed_at')).toBe('');
  });

  it('ensureLogin：未登录时静默降级 unauthenticated；过期时自动触发低频续期', async () => {
    const unauth = await ensureLogin({
      db: fakeDb(),
      httpGet: async () => ({ ok: true, loggedIn: false }),
      httpPost: vi.fn(),
    });
    expect(unauth).toEqual({ ok: false, source: 'unauthenticated' });

    const now = 1_760_000_000_000;
    const db = fakeDb();
    const httpPost = vi.fn(async () => ({ ok: true, musicid: 77777 }));
    const renewed = await ensureLogin({
      db,
      httpGet: async () => ({
        ok: true,
        loggedIn: true,
        musicid: 77777,
        canRefresh: true,
        credentialCreatedAt: now - 30 * HOUR,
        expired: true,
      }),
      httpPost,
      now,
    });
    expect(renewed).toEqual({ ok: true, source: 'renewed' });
    expect(httpPost).toHaveBeenCalledTimes(1);
  });

  it('renewToken 兼容旧版 wrapper 404 不抛异常', async () => {
    const httpPost = vi.fn(async () => {
      const err = new Error('Not Found');
      err.response = { status: 404 };
      throw err;
    });
    const out = await renewToken({ httpPost, db: fakeDb() });
    expect(out.ok).toBe(false);
    expect(out.reason).toContain('/login/refresh');
  });

  it('遇 ECONNREFUSED 时不写 qq_last_renew_error，探活成功后清除残留瞬时错误并保留真实过期错误', async () => {
    const now = 1_760_000_000_000;
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:33402'), { code: 'ECONNREFUSED' });
    const db = fakeDb({ [REFRESHED_AT_PREF]: String(now - 26 * HOUR) });

    const outEnsure = await ensureLogin({ db, httpGet: vi.fn(async () => { throw refused; }), httpPost: vi.fn(), now });
    expect(outEnsure).toEqual({ ok: false, source: null, transient: true });
    expect(db._store.get('qq_last_renew_error')).toBeUndefined();

    const outTick = await runRefreshTick({
      db,
      httpGet: async () => ({ ok: true, loggedIn: true, musicid: 99, canRefresh: true, credentialAgeMs: 26 * HOUR }),
      httpPost: async () => { throw refused; },
      log: () => {},
      now,
    });
    expect(outTick.ok).toBe(false);
    expect(outTick.transient).toBe(true);
    expect(db._store.get('qq_last_renew_error')).toBeUndefined();

    const dbTransient = fakeDb({
      [REFRESHED_AT_PREF]: String(now - 1 * HOUR),
      qq_last_renew_error: 'connect ECONNREFUSED 127.0.0.1:33402',
      qq_last_renew_failed_at: String(now - 10_000),
    });
    await ensureLogin({
      db: dbTransient,
      httpGet: async () => ({ ok: true, loggedIn: true, musicid: 99, canRefresh: true, credentialCreatedAt: now - 1 * HOUR, expired: false }),
      httpPost: vi.fn(),
      now,
    });
    expect(dbTransient._store.get('qq_last_renew_error')).toBe('');

    const dbReal = fakeDb({
      [REFRESHED_AT_PREF]: String(now - 1 * HOUR),
      qq_last_renew_error: '登录鉴权参数无效或已过期',
      qq_last_renew_failed_at: String(now - 10_000),
    });
    await ensureLogin({
      db: dbReal,
      httpGet: async () => ({ ok: true, loggedIn: true, musicid: 99, canRefresh: true, credentialCreatedAt: now - 1 * HOUR, expired: false }),
      httpPost: vi.fn(),
      now,
    });
    expect(dbReal._store.get('qq_last_renew_error')).toBe('登录鉴权参数无效或已过期');
  });

  it('ensureLogin 探活成功但到期续期断连时透传 transient，驱动 startAutoRefresh 最多重试 2 次并可自愈', async () => {
    const now = 1_760_000_000_000;
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:33402'), { code: 'ECONNREFUSED' });
    const aliveStatus = { ok: true, loggedIn: true, musicid: 99, canRefresh: true, credentialCreatedAt: now - 26 * HOUR, expired: false };

    // 1) 首次重试成功
    let statusCalls1 = 0;
    let refreshCalls1 = 0;
    const db1 = fakeDb({ [REFRESHED_AT_PREF]: String(now - 26 * HOUR) });
    const httpGet1 = vi.fn(async () => { statusCalls1 += 1; return aliveStatus; });
    const httpPost1 = vi.fn(async () => {
      refreshCalls1 += 1;
      if (refreshCalls1 === 1) throw refused;
      return { ok: true, musicid: 99 };
    });
    const first1 = await ensureLogin({ db: db1, httpGet: httpGet1, httpPost: httpPost1, now });
    expect(first1).toEqual({ ok: true, source: 'file', transient: true });
    startAutoRefresh({ initialRetry: Boolean(first1.transient), retryDelayMs: 20, db: db1, httpGet: httpGet1, httpPost: httpPost1, now });
    await new Promise(resolve => setTimeout(resolve, 140));
    stopAutoRefresh();
    expect(statusCalls1).toBe(2);
    expect(refreshCalls1).toBe(2);
    expect(db1._store.get(REFRESHED_AT_PREF)).toBe(String(now));
    expect(db1._store.get('qq_last_renew_error')).toBeUndefined();

    // 2) 连续断连上限 2 次重试
    let statusCalls2 = 0;
    let refreshCalls2 = 0;
    const db2 = fakeDb({ [REFRESHED_AT_PREF]: String(now - 26 * HOUR) });
    const httpGet2 = vi.fn(async () => { statusCalls2 += 1; return aliveStatus; });
    const httpPost2 = vi.fn(async () => { refreshCalls2 += 1; throw refused; });
    const first2 = await ensureLogin({ db: db2, httpGet: httpGet2, httpPost: httpPost2, now });
    expect(first2).toEqual({ ok: true, source: 'file', transient: true });
    startAutoRefresh({ initialRetry: Boolean(first2.transient), retryDelayMs: 20, db: db2, httpGet: httpGet2, httpPost: httpPost2, now });
    await new Promise(resolve => setTimeout(resolve, 180));
    stopAutoRefresh();
    expect(statusCalls2).toBe(3);
    expect(refreshCalls2).toBe(3);

    // 3) 未到期不刷新且不触发重试
    let statusCalls3 = 0;
    const httpGet3 = vi.fn(async () => {
      statusCalls3 += 1;
      return { ok: true, loggedIn: true, musicid: 99, canRefresh: true, credentialCreatedAt: now - 1 * HOUR, expired: false };
    });
    const httpPost3 = vi.fn();
    const db3 = fakeDb({ [REFRESHED_AT_PREF]: String(now - 1 * HOUR) });
    const first3 = await ensureLogin({ db: db3, httpGet: httpGet3, httpPost: httpPost3, now });
    expect(first3).toEqual({ ok: true, source: 'file' });
    startAutoRefresh({ initialRetry: Boolean(first3.transient), retryDelayMs: 20, db: db3, httpGet: httpGet3, httpPost: httpPost3, now });
    await new Promise(resolve => setTimeout(resolve, 120));
    stopAutoRefresh();
    expect(statusCalls3).toBe(1);
    expect(httpPost3).not.toHaveBeenCalled();
  });

  it('内存 SQLite：已落库的代理/业务续期失败含连接关键词时完整保留，续期成功后才清空；旧双地址直连断连仍清理', async () => {
    const now = 1_760_000_000_000;
    const prevRefreshed = dbApi.getPref(REFRESHED_AT_PREF);
    const prevMusicid = dbApi.getPref(MUSICID_PREF);
    const prevErr = dbApi.getPref('qq_last_renew_error');
    const prevFailedAt = dbApi.getPref('qq_last_renew_failed_at');
    const prevSource = dbApi.getPref('qq_last_renew_error_source');
    try {
      const clearKey = k => dbApi.delPref(k);
      clearKey('qq_last_renew_error');
      clearKey('qq_last_renew_failed_at');
      clearKey('qq_last_renew_error_source');

      // 1) wrapper 返回 {ok:false, reason:'502 proxy: connect ECONNREFUSED'}
      dbApi.setPref(REFRESHED_AT_PREF, String(now - 26 * HOUR));
      await ensureLogin({
        db: dbApi,
        httpGet: async () => ({ ok: true, loggedIn: true, musicid: 999, canRefresh: true, expired: false }),
        httpPost: async () => ({ ok: false, reason: '502 proxy: connect ECONNREFUSED' }),
        now,
      });
      expect(readRenewFailure('qq', { db: dbApi })).toEqual({
        lastRenewError: '502 proxy: connect ECONNREFUSED',
        lastRenewFailedAt: now,
      });
      expect(clearTransientRenewFailure('qq', { db: dbApi })).toBe(false);
      // 再次探活成功（未到期）仍保留
      dbApi.setPref(REFRESHED_AT_PREF, String(now - 1 * HOUR));
      await ensureLogin({
        db: dbApi,
        httpGet: async () => ({ ok: true, loggedIn: true, musicid: 999, canRefresh: true, expired: false }),
        httpPost: vi.fn(),
        now,
      });
      expect(readRenewFailure('qq', { db: dbApi })).toEqual({
        lastRenewError: '502 proxy: connect ECONNREFUSED',
        lastRenewFailedAt: now,
      });

      // 2) 无 502 前缀但来自 wrapper 确认返回的错误（由来源标记保护）
      dbApi.setPref(REFRESHED_AT_PREF, String(now - 26 * HOUR));
      await ensureLogin({
        db: dbApi,
        httpGet: async () => ({ ok: true, loggedIn: true, musicid: 999, canRefresh: true, expired: false }),
        httpPost: async () => ({ ok: false, reason: 'connect ECONNREFUSED 10.0.0.1:8080' }),
        now: now + 1000,
      });
      expect(clearTransientRenewFailure('qq', { db: dbApi })).toBe(false);
      expect(readRenewFailure('qq', { db: dbApi })).toEqual({
        lastRenewError: 'connect ECONNREFUSED 10.0.0.1:8080',
        lastRenewFailedAt: now + 1000,
      });

      // 真实续期成功后三项（error / failed_at / source）一并清空
      await renewToken({
        db: dbApi,
        httpPost: async () => ({ ok: true, musicid: 999 }),
        now: now + 2000,
      });
      expect(readRenewFailure('qq', { db: dbApi })).toEqual({
        lastRenewError: null,
        lastRenewFailedAt: null,
      });
      expect(dbApi.getPref('qq_last_renew_error_source')).toBeNull();

      // 3) 无来源标记的历史双地址直连报错 → 仍清理
      dbApi.setPref('qq_last_renew_error', 'connect ECONNREFUSED 127.0.0.1:33402; connect ECONNREFUSED ::1:33402');
      dbApi.setPref('qq_last_renew_failed_at', String(now));
      expect(clearTransientRenewFailure('qq', { db: dbApi })).toBe(true);
      expect(readRenewFailure('qq', { db: dbApi })).toEqual({
        lastRenewError: null,
        lastRenewFailedAt: null,
      });

      // 4) 无来源标记的历史代理报错（无 source 键）→ 不清理
      dbApi.setPref('qq_last_renew_error', '502 proxy: connect ECONNREFUSED');
      dbApi.setPref('qq_last_renew_failed_at', String(now));
      expect(clearTransientRenewFailure('qq', { db: dbApi })).toBe(false);
      expect(readRenewFailure('qq', { db: dbApi })).toEqual({
        lastRenewError: '502 proxy: connect ECONNREFUSED',
        lastRenewFailedAt: now,
      });
    } finally {
      const restore = (k, v) => (v == null ? dbApi.delPref(k) : dbApi.setPref(k, v));
      restore(REFRESHED_AT_PREF, prevRefreshed);
      restore(MUSICID_PREF, prevMusicid);
      restore('qq_last_renew_error', prevErr);
      restore('qq_last_renew_failed_at', prevFailedAt);
      restore('qq_last_renew_error_source', prevSource);
    }
  });
});
