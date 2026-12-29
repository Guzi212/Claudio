import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import {
  COOKIE_PREF,
  REFRESHED_AT_PREF,
  refreshIntervalMs,
  parseNeteaseCookie,
  sanitizeNeteaseCookie,
  hasMusicU,
  startQrLogin,
  checkQrLogin,
  renewToken,
  needsRenew,
  ensureLogin,
  runRefreshTick,
  startAutoRefresh,
  stopAutoRefresh,
} from '../server/services/netease-login.js';
import { mountNeteaseReloginRoutes } from '../server/api/netease-relogin.js';

const HOUR = 60 * 60 * 1000;

function fakeDb(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getPref: k => (store.has(k) ? store.get(k) : null),
    setPref: vi.fn((k, v) => { store.set(k, String(v)); }),
    delPref: vi.fn(k => { store.delete(k); }),
    _store: store,
  };
}

function fakeGet(handlers) {
  return async (url, params) => {
    const u = new URL(url);
    const h = handlers[u.pathname];
    if (!h) throw new Error(`unexpected GET ${u.pathname}`);
    return h(params);
  };
}

beforeEach(() => {
  process.env.NETEASE_API_BASE = 'http://127.0.0.1:33401';
  delete process.env.NETEASE_COOKIE;
  delete process.env.NETEASE_REFRESH_INTERVAL_HOURS;
});

afterEach(() => {
  stopAutoRefresh();
  delete process.env.NETEASE_API_BASE;
  delete process.env.NETEASE_COOKIE;
  delete process.env.NETEASE_REFRESH_INTERVAL_HOURS;
});

describe('netease cookie 清洗与持久化辅助', () => {
  it('过滤上游 Set-Cookie 混入的 Max-Age / Path / Expires / HttpOnly 属性，并在有 MUSIC_U 时剔除匿名 MUSIC_A', () => {
    const raw = 'MUSIC_U=U_SECRET_1; Max-Age=1296000; Expires=Wed, 25 Nov 2026 08:00:00 GMT; Path=/; HttpOnly; __csrf=CSRF_1; MUSIC_A=ANON_OLD';
    const parsed = parseNeteaseCookie(raw);
    expect(parsed).toEqual({
      MUSIC_U: 'U_SECRET_1',
      __csrf: 'CSRF_1',
      MUSIC_A: 'ANON_OLD',
    });

    const sanitized = sanitizeNeteaseCookie(raw);
    expect(sanitized).toEqual({
      MUSIC_U: 'U_SECRET_1',
      __csrf: 'CSRF_1',
    });
    expect(hasMusicU(sanitized)).toBe(true);
    expect(hasMusicU('MUSIC_A=anon_only')).toBe(false);
  });
});

describe('startQrLogin / checkQrLogin', () => {
  it('生成二维码 dataURL 与链接', async () => {
    const httpGet = fakeGet({
      '/login/qr/key': () => ({ data: { data: { unikey: 'UNI_123' } }, cookies: {} }),
      '/login/qr/create': params => ({
        data: {
          data: {
            qrimg: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAUA',
            qrurl: `https://music.163.com/login?codekey=${params.key}`,
          },
        },
        cookies: {},
      }),
    });

    const out = await startQrLogin({ httpGet });
    expect(out).toEqual({
      key: 'UNI_123',
      qrImg: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAUA',
      qrUrl: 'https://music.163.com/login?codekey=UNI_123',
    });
  });

  it('轮询 800/801/802 正确映射统一状态码且不写库', async () => {
    const db = fakeDb();
    for (const [code, expectedStatus] of [[800, 0], [801, 1], [802, 2]]) {
      const httpGet = fakeGet({
        '/login/qr/check': () => ({ data: { code }, cookies: {} }),
      });
      const res = await checkQrLogin('K1', { httpGet, db });
      expect(res.status).toBe(expectedStatus);
      expect(res.savedCookie).toBe(false);
    }
    expect(db.setPref).not.toHaveBeenCalled();
  });

  it('轮询 803 成功提取 MUSIC_U 写入 state.db，且响应体不回传明文 cookie', async () => {
    const db = fakeDb();
    const now = 1_760_000_000_000;
    const httpGet = fakeGet({
      '/login/qr/check': () => ({
        data: {
          code: 803,
          cookie: 'MUSIC_U=MY_MUSIC_U_VAL; Max-Age=1296000; Path=/; HttpOnly; __csrf=CSRF_99',
        },
        cookies: { NMTID: 'NM_1' },
      }),
    });

    const res = await checkQrLogin('K1', { httpGet, db, now });
    expect(res).toEqual({
      status: 4,
      code: 803,
      statusText: '成功',
      savedCookie: true,
      loggedIn: true,
    });
    expect(JSON.stringify(res)).not.toContain('MY_MUSIC_U_VAL');
    expect(db._store.get(COOKIE_PREF)).toBe('MUSIC_U=MY_MUSIC_U_VAL;__csrf=CSRF_99;NMTID=NM_1');
    expect(db._store.get(REFRESHED_AT_PREF)).toBe(String(now));
  });

  it('803 但未返回 MUSIC_U 时不写库，返回 savedCookie=false', async () => {
    const db = fakeDb();
    const httpGet = fakeGet({
      '/login/qr/check': () => ({ data: { code: 803, cookie: '__csrf=ONLY_CSRF' }, cookies: {} }),
    });
    const res = await checkQrLogin('K1', { httpGet, db });
    expect(res).toMatchObject({ status: 4, savedCookie: false, loggedIn: false });
    expect(db.setPref).not.toHaveBeenCalled();
  });
});

describe('netease 低频续期与无凭证降级', () => {
  it('refreshIntervalMs 默认 24h，可由环境变量覆盖', () => {
    expect(refreshIntervalMs()).toBe(24 * HOUR);
    process.env.NETEASE_REFRESH_INTERVAL_HOURS = '12';
    expect(refreshIntervalMs()).toBe(12 * HOUR);
  });

  it('runRefreshTick：无 cookie 或未到续期时间时不触发上游请求', async () => {
    const now = 1_760_000_000_000;
    const httpGet = vi.fn();
    expect(await runRefreshTick({ db: fakeDb(), httpGet, log: () => {}, now })).toEqual({
      ok: false,
      reason: 'cookie 缺失',
    });

    const dbRecent = fakeDb({
      [COOKIE_PREF]: 'MUSIC_U=U1;__csrf=C1',
      [REFRESHED_AT_PREF]: String(now - 2 * HOUR),
    });
    expect(await runRefreshTick({ db: dbRecent, httpGet, log: () => {}, now })).toEqual({
      ok: false,
      reason: '未到续期时间',
    });
    expect(httpGet).not.toHaveBeenCalled();
  });

  it('runRefreshTick：超过间隔时调一次 /login/refresh 并更新 cookie 与时间戳', async () => {
    const now = 1_760_000_000_000;
    const db = fakeDb({
      [COOKIE_PREF]: 'MUSIC_U=OLD_U;__csrf=OLD_C',
      [REFRESHED_AT_PREF]: String(now - 25 * HOUR),
    });
    const httpGet = fakeGet({
      '/login/refresh': () => ({
        data: { code: 200, cookie: 'MUSIC_U=NEW_U; Max-Age=1296000; Path=/' },
        cookies: { __csrf: 'NEW_C' },
      }),
    });

    const out = await runRefreshTick({
      db,
      httpGet,
      isAlive: async () => true,
      log: () => {},
      now,
    });
    expect(out.ok).toBe(true);
    expect(db._store.get(COOKIE_PREF)).toBe('MUSIC_U=NEW_U;__csrf=NEW_C');
    expect(db._store.get(REFRESHED_AT_PREF)).toBe(String(now));
  });

  it('runRefreshTick：续期失败记录脱敏错误与时间，扫码重登后自动清空', async () => {
    const now = 1_760_000_000_000;
    const db = fakeDb({
      [COOKIE_PREF]: 'MUSIC_U=OLD_U;__csrf=OLD_C',
      [REFRESHED_AT_PREF]: String(now - 25 * HOUR),
    });
    const failHttp = fakeGet({
      '/login/refresh': () => {
        throw new Error('502 MUSIC_U=NE_TOK_1 failed');
      },
    });

    const failOut = await runRefreshTick({ db, httpGet: failHttp, isAlive: async () => true, log: () => {}, now });
    expect(failOut.ok).toBe(false);
    expect(db._store.get('netease_last_renew_error')).not.toContain('NE_TOK_1');
    expect(db._store.get('netease_last_renew_error')).toContain('[redacted]');
    expect(db._store.get('netease_last_renew_failed_at')).toBe(String(now));

    const qrHttp = fakeGet({
      '/login/qr/check': () => ({ data: { code: 803, cookie: 'MUSIC_U=FRESH_U' }, cookies: {} }),
    });
    await checkQrLogin('K2', { httpGet: qrHttp, db, now: now + 1000 });
    expect(db._store.get('netease_last_renew_error')).toBeUndefined();
    expect(db._store.get('netease_last_renew_failed_at')).toBeUndefined();
  });

  it('ensureLogin：无凭证时静默降级为 anonymous，不阻断启动；旧凭证失效时尝试 /login/refresh 自愈', async () => {
    const httpGet = vi.fn();
    const anonOut = await ensureLogin({ db: fakeDb(), httpGet, isAlive: async () => false });
    expect(anonOut).toEqual({ ok: false, source: 'anonymous' });
    expect(httpGet).not.toHaveBeenCalled();

    const now = 1_760_000_000_000;
    const db = fakeDb({
      [COOKIE_PREF]: 'MUSIC_U=EXPIRED_U;__csrf=C1',
      [REFRESHED_AT_PREF]: String(now - 48 * HOUR),
    });
    let checks = 0;
    const isAlive = async () => (++checks > 1);
    const refreshHttp = fakeGet({
      '/login/refresh': () => ({
        data: { code: 200, cookie: 'MUSIC_U=RENEWED_U' },
        cookies: {},
      }),
    });

    const healed = await ensureLogin({ db, httpGet: refreshHttp, isAlive, now });
    expect(healed).toEqual({ ok: true, source: 'renewed' });
    expect(db._store.get(COOKIE_PREF)).toContain('MUSIC_U=RENEWED_U');
  });

  it('mountNeteaseReloginRoutes 在未配置 NETEASE_API_BASE 时返回 400', async () => {
    delete process.env.NETEASE_API_BASE;
    const routes = {};
    mountNeteaseReloginRoutes({
      post: (p, h) => { routes[`POST ${p}`] = h; },
      get: (p, h) => { routes[`GET ${p}`] = h; },
    });
    const res = {
      statusCode: 200,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(o) { this.body = o; return this; },
    };
    await routes['POST /api/netease/relogin/start']({}, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.ok).toBe(false);
  });

  it('默认探活遇 AggregateError/ECONNREFUSED 时不调 /login/refresh、不落盘假续期错误、返回 transient:true', async () => {
    const now = 1_760_000_000_000;
    const db = fakeDb({
      [COOKIE_PREF]: 'MUSIC_U=SAVED_U;__csrf=C1',
      [REFRESHED_AT_PREF]: String(now - 48 * HOUR),
    });
    const agg = new AggregateError([
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:33401'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('connect ECONNREFUSED ::1:33401'), { code: 'ECONNREFUSED' }),
    ], '');
    const httpGet = vi.fn(async () => { throw agg; });

    const out = await ensureLogin({ db, httpGet, now });
    expect(out).toEqual({ ok: false, source: null, transient: true });
    expect(httpGet).toHaveBeenCalledTimes(1);
    expect(httpGet.mock.calls[0][0]).toContain('/login/status');
    expect(db._store.get('netease_last_renew_error')).toBeUndefined();
  });

  it('runRefreshTick 到点遇 ECONNREFUSED 时不写 netease_last_renew_error', async () => {
    const now = 1_760_000_000_000;
    const db = fakeDb({
      [COOKIE_PREF]: 'MUSIC_U=OLD_U;__csrf=C1',
      [REFRESHED_AT_PREF]: String(now - 25 * HOUR),
    });
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:33401'), { code: 'ECONNREFUSED' });

    const out1 = await runRefreshTick({ db, httpGet: vi.fn(async () => { throw refused; }), log: () => {}, now });
    expect(out1.ok).toBe(false);
    expect(out1.transient).toBe(true);
    expect(db._store.get('netease_last_renew_error')).toBeUndefined();

    const httpGet = fakeGet({
      '/login/status': () => ({ data: { data: { profile: { userId: 1, nickname: 'N' }, account: { anonimousUser: false } } } }),
      '/login/refresh': () => { throw refused; },
    });
    const out2 = await runRefreshTick({ db, httpGet, log: () => {}, now });
    expect(out2.ok).toBe(false);
    expect(out2.transient).toBe(true);
    expect(db._store.get('netease_last_renew_error')).toBeUndefined();
  });

  it('ensureLogin 探活成功后清除残留 ECONNREFUSED，但保留真实续期错误', async () => {
    const now = 1_760_000_000_000;
    const okGet = fakeGet({
      '/login/status': () => ({ data: { data: { profile: { userId: 1, nickname: 'N' }, account: { anonimousUser: false } } } }),
    });
    const dbTransient = fakeDb({
      [COOKIE_PREF]: 'MUSIC_U=U1;__csrf=C1',
      [REFRESHED_AT_PREF]: String(now - 1 * HOUR),
      netease_last_renew_error: 'connect ECONNREFUSED 127.0.0.1:33401',
      netease_last_renew_failed_at: String(now - 10_000),
    });
    expect(await ensureLogin({ db: dbTransient, httpGet: okGet, now })).toEqual({ ok: true, source: 'db' });
    expect(dbTransient._store.get('netease_last_renew_error')).toBeUndefined();

    const dbReal = fakeDb({
      [COOKIE_PREF]: 'MUSIC_U=U1;__csrf=C1',
      [REFRESHED_AT_PREF]: String(now - 1 * HOUR),
      netease_last_renew_error: '/login/refresh 返回 code=401',
      netease_last_renew_failed_at: String(now - 10_000),
    });
    expect(await ensureLogin({ db: dbReal, httpGet: okGet, now })).toEqual({ ok: true, source: 'db' });
    expect(dbReal._store.get('netease_last_renew_error')).toBe('/login/refresh 返回 code=401');
  });

  it('startAutoRefresh initialRetry 遇瞬时失败最多短延迟重试 2 次并可自愈', async () => {
    const now = 1_760_000_000_000;
    const db = fakeDb({
      [COOKIE_PREF]: 'MUSIC_U=U1;__csrf=C1',
      [REFRESHED_AT_PREF]: String(now - 1 * HOUR),
      netease_last_renew_error: 'connect ECONNREFUSED 127.0.0.1:33401',
      netease_last_renew_failed_at: String(now - 10_000),
    });
    let calls = 0;
    const httpGet = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:33401'), { code: 'ECONNREFUSED' });
      }
      return { data: { data: { profile: { userId: 1, nickname: 'N' }, account: { anonimousUser: false } } } };
    });

    startAutoRefresh({ initialRetry: true, retryDelayMs: 15, db, httpGet, now });
    await new Promise(resolve => setTimeout(resolve, 120));
    stopAutoRefresh();
    expect(calls).toBe(2);
    expect(db._store.get('netease_last_renew_error')).toBeUndefined();

    let downCalls = 0;
    const downGet = vi.fn(async () => {
      downCalls += 1;
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:33401'), { code: 'ECONNREFUSED' });
    });
    startAutoRefresh({ initialRetry: true, retryDelayMs: 15, db: fakeDb({ [COOKIE_PREF]: 'MUSIC_U=U1;__csrf=C1' }), httpGet: downGet, now });
    await new Promise(resolve => setTimeout(resolve, 140));
    stopAutoRefresh();
    expect(downCalls).toBe(2);
  });

  it('真实 HTTP：探活成功但到期续期断连时透传 transient，驱动 startAutoRefresh 最多重试 2 次并在恢复时续期成功', async () => {
    const startServer = handler => new Promise(resolve => {
      const server = http.createServer(handler);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
      });
    });
    const closeServer = server => new Promise(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    const now = 1_760_000_000_000;
    const alivePayload = JSON.stringify({
      data: { profile: { userId: 1, nickname: 'N' }, account: { anonimousUser: false } },
    });

    // 1) 首次重试成功
    let statusCalls1 = 0;
    let refreshCalls1 = 0;
    const srv1 = await startServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/login/status') {
        statusCalls1 += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(alivePayload);
        return;
      }
      if (u.pathname === '/login/refresh') {
        refreshCalls1 += 1;
        if (refreshCalls1 === 1) {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 200, cookie: 'MUSIC_U=RETRY_OK_U' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      process.env.NETEASE_API_BASE = srv1.baseUrl;
      const db = fakeDb({
        [COOKIE_PREF]: 'MUSIC_U=OLD_U;__csrf=C1',
        [REFRESHED_AT_PREF]: String(now - 25 * HOUR),
      });
      const first = await ensureLogin({ db, now });
      expect(first).toEqual({ ok: true, source: 'db', transient: true });
      expect(db._store.get('netease_last_renew_error')).toBeUndefined();

      startAutoRefresh({ initialRetry: Boolean(first.transient), retryDelayMs: 20, db, now });
      await new Promise(resolve => setTimeout(resolve, 140));
      stopAutoRefresh();
      expect(statusCalls1).toBe(2);
      expect(refreshCalls1).toBe(2);
      expect(db._store.get(COOKIE_PREF)).toContain('MUSIC_U=RETRY_OK_U');
      expect(db._store.get(REFRESHED_AT_PREF)).toBe(String(now));
      expect(db._store.get('netease_last_renew_error')).toBeUndefined();
    } finally {
      await closeServer(srv1.server);
    }

    // 2) 连续断连上限：1 次启动 + 2 次短重试 = 3 次探活、3 次续期
    let statusCalls2 = 0;
    let refreshCalls2 = 0;
    const srv2 = await startServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/login/status') {
        statusCalls2 += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(alivePayload);
        return;
      }
      if (u.pathname === '/login/refresh') {
        refreshCalls2 += 1;
        req.socket.destroy();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      process.env.NETEASE_API_BASE = srv2.baseUrl;
      const db = fakeDb({
        [COOKIE_PREF]: 'MUSIC_U=OLD_U;__csrf=C1',
        [REFRESHED_AT_PREF]: String(now - 25 * HOUR),
      });
      const first = await ensureLogin({ db, now });
      expect(first).toEqual({ ok: true, source: 'db', transient: true });

      startAutoRefresh({ initialRetry: Boolean(first.transient), retryDelayMs: 20, db, now });
      await new Promise(resolve => setTimeout(resolve, 180));
      stopAutoRefresh();
      expect(statusCalls2).toBe(3);
      expect(refreshCalls2).toBe(3);
      expect(db._store.get('netease_last_renew_error')).toBeUndefined();
    } finally {
      await closeServer(srv2.server);
    }

    // 3) 未到期不刷新且不触发短重试
    let statusCalls3 = 0;
    let refreshCalls3 = 0;
    const srv3 = await startServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/login/status') {
        statusCalls3 += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(alivePayload);
        return;
      }
      if (u.pathname === '/login/refresh') {
        refreshCalls3 += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 200, cookie: 'MUSIC_U=SHOULD_NOT' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      process.env.NETEASE_API_BASE = srv3.baseUrl;
      const db = fakeDb({
        [COOKIE_PREF]: 'MUSIC_U=OLD_U;__csrf=C1',
        [REFRESHED_AT_PREF]: String(now - 1 * HOUR),
      });
      const first = await ensureLogin({ db, now });
      expect(first).toEqual({ ok: true, source: 'db' });
      expect(first.transient).toBeUndefined();

      startAutoRefresh({ initialRetry: Boolean(first.transient), retryDelayMs: 20, db, now });
      await new Promise(resolve => setTimeout(resolve, 120));
      stopAutoRefresh();
      expect(statusCalls3).toBe(1);
      expect(refreshCalls3).toBe(0);
    } finally {
      await closeServer(srv3.server);
    }
  });

  it('env 分支探活成功但到期续期遇 ECONNRESET 时透传 transient:true', async () => {
    const now = 1_760_000_000_000;
    process.env.NETEASE_COOKIE = 'MUSIC_U=ENV_OLD;__csrf=C1';
    const db = fakeDb({
      [REFRESHED_AT_PREF]: String(now - 25 * HOUR),
    });
    const httpGet = fakeGet({
      '/login/status': () => ({ data: { data: { profile: { userId: 1, nickname: 'N' }, account: { anonimousUser: false } } } }),
      '/login/refresh': () => {
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      },
    });

    const out = await ensureLogin({ db, httpGet, now });
    expect(out).toEqual({ ok: true, source: 'env', transient: true });
    expect(db._store.get('netease_last_renew_error')).toBeUndefined();
  });

  it('已确认的 HTTP 502 代理错误含 ECONNREFUSED 关键词时保留，不被后续探活误删', async () => {
    const now = 1_760_000_000_000;
    const db = fakeDb({
      [COOKIE_PREF]: 'MUSIC_U=OLD_U;__csrf=C1',
      [REFRESHED_AT_PREF]: String(now - 25 * HOUR),
    });
    const failGet = fakeGet({
      '/login/status': () => ({ data: { data: { profile: { userId: 1, nickname: 'N' }, account: { anonimousUser: false } } } }),
      '/login/refresh': () => {
        throw Object.assign(new Error('502 proxy: connect ECONNREFUSED'), { response: { status: 502 } });
      },
    });

    const failRes = await ensureLogin({ db, httpGet: failGet, now });
    expect(failRes).toEqual({ ok: true, source: 'db' });
    expect(db._store.get('netease_last_renew_error')).toBe('502 proxy: connect ECONNREFUSED');
    expect(db._store.get('netease_last_renew_failed_at')).toBe(String(now));

    db._store.set(REFRESHED_AT_PREF, String(now - 1 * HOUR));
    const okGet = fakeGet({
      '/login/status': () => ({ data: { data: { profile: { userId: 1, nickname: 'N' }, account: { anonimousUser: false } } } }),
    });
    await ensureLogin({ db, httpGet: okGet, now });
    expect(db._store.get('netease_last_renew_error')).toBe('502 proxy: connect ECONNREFUSED');
    expect(db._store.get('netease_last_renew_failed_at')).toBe(String(now));
  });
});
