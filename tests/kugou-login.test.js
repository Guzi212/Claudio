import { describe, it, expect, vi, afterEach } from 'vitest';
import http from 'node:http';
import {
  ensureLogin,
  ensureDfid,
  fetchDfid,
  renewToken,
  needsRenew,
  runRefreshTick,
  startAutoRefresh,
  stopAutoRefresh,
  refreshIntervalMs,
  COOKIE_PREF,
  REFRESHED_AT_PREF,
} from '../server/services/kugou-login.js';

const HOUR = 60 * 60 * 1000;

function fakeDb(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getPref: (k) => (store.has(k) ? store.get(k) : null),
    setPref: vi.fn((k, v) => { store.set(k, String(v)); }),
    _store: store,
  };
}

afterEach(() => {
  stopAutoRefresh();
  delete process.env.KUGOU_COOKIE;
  delete process.env.KUGOU_REFRESH_INTERVAL_HOURS;
});

describe('refreshIntervalMs', () => {
  it('默认 24h', () => {
    expect(refreshIntervalMs()).toBe(24 * HOUR);
  });

  it('可用 KUGOU_REFRESH_INTERVAL_HOURS 覆盖', () => {
    process.env.KUGOU_REFRESH_INTERVAL_HOURS = '6';
    expect(refreshIntervalMs()).toBe(6 * HOUR);
  });

  it('非法值回退到默认 24h', () => {
    process.env.KUGOU_REFRESH_INTERVAL_HOURS = 'abc';
    expect(refreshIntervalMs()).toBe(24 * HOUR);
    process.env.KUGOU_REFRESH_INTERVAL_HOURS = '0';
    expect(refreshIntervalMs()).toBe(24 * HOUR);
  });
});

describe('fetchDfid', () => {
  it('优先取 Set-Cookie 里的 dfid', async () => {
    const httpGet = vi.fn(async () => ({ data: {}, cookies: { dfid: 'D1' } }));
    expect(await fetchDfid('token=T; userid=1', { httpGet })).toBe('D1');
  });

  it('回退取 body.data.dfid', async () => {
    const httpGet = vi.fn(async () => ({ data: { data: { dfid: 'D2' } }, cookies: {} }));
    expect(await fetchDfid('token=T; userid=1', { httpGet })).toBe('D2');
  });

  it('上游报错时返回空串而不是抛错', async () => {
    const httpGet = vi.fn(async () => { throw new Error('boom'); });
    expect(await fetchDfid('token=T; userid=1', { httpGet })).toBe('');
  });

  it('cookie 为空时不请求', async () => {
    const httpGet = vi.fn();
    expect(await fetchDfid('', { httpGet })).toBe('');
    expect(httpGet).not.toHaveBeenCalled();
  });
});

describe('ensureDfid', () => {
  it('已有 dfid → 原样返回，不发请求', async () => {
    const db = fakeDb();
    const httpGet = vi.fn();
    const out = await ensureDfid('token=T; userid=1; dfid=D1', { httpGet, db });
    expect(out).toEqual({ ok: true, cookie: 'token=T; userid=1; dfid=D1' });
    expect(httpGet).not.toHaveBeenCalled();
    expect(db.setPref).not.toHaveBeenCalled();
  });

  it("'-' 视为缺失，会去补 dfid 并写回 db", async () => {
    const db = fakeDb();
    const httpGet = vi.fn(async () => ({ data: {}, cookies: { dfid: 'D9' } }));
    const out = await ensureDfid('token=T; userid=1; dfid=-', { httpGet, db });
    expect(out.ok).toBe(true);
    expect(out.cookie).toContain('dfid=D9');
    expect(db.setPref).toHaveBeenCalledWith(COOKIE_PREF, 'token=T;userid=1;dfid=D9');
  });

  it('补 dfid 失败 → 静默降级，不写库', async () => {
    const db = fakeDb();
    const httpGet = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const out = await ensureDfid('token=T; userid=1', { httpGet, db });
    expect(out).toEqual({ ok: false, cookie: 'token=T; userid=1' });
    expect(db.setPref).not.toHaveBeenCalled();
  });
});

describe('renewToken', () => {
  it('续期成功 → 合并新 token/t1/vip_*，保留原 dfid，并记录续期时间', async () => {
    const db = fakeDb();
    const httpGet = vi.fn(async () => ({
      data: { data: { token: 'NEW', t1: 'T1', vip_type: 3, vip_token: 'V' } },
      cookies: { token: 'NEW', userid: '1', t1: 'T1' },
    }));
    const now = 1_700_000_000_000;
    const out = await renewToken('token=OLD; userid=1; dfid=D1', { httpGet, db, now });

    expect(out.ok).toBe(true);
    const saved = db._store.get(COOKIE_PREF);
    expect(saved).toContain('token=NEW');
    expect(saved).toContain('dfid=D1');
    expect(saved).toContain('t1=T1');
    expect(saved).toContain('vip_type=3');
    expect(db.setPref).toHaveBeenCalledWith(REFRESHED_AT_PREF, String(now));
  });

  it('不会把上游响应里的无关字段写进 cookie', async () => {
    const db = fakeDb();
    const httpGet = vi.fn(async () => ({
      data: { data: { token: 'NEW', secu_params: 'SHOULD_NOT_PERSIST', noise: 1 } },
      cookies: {},
    }));
    await renewToken('token=OLD; userid=1', { httpGet, db });
    expect(db._store.get(COOKIE_PREF)).not.toContain('secu_params');
    expect(db._store.get(COOKIE_PREF)).not.toContain('noise');
  });

  it('本地 cookie 没有 token → 不请求、不写库', async () => {
    const db = fakeDb();
    const httpGet = vi.fn();
    const out = await renewToken('userid=1', { httpGet, db });
    expect(out.ok).toBe(false);
    expect(httpGet).not.toHaveBeenCalled();
    expect(db.setPref).not.toHaveBeenCalled();
  });

  it('上游没返回 token → 视为失败，不写库', async () => {
    const db = fakeDb();
    const httpGet = vi.fn(async () => ({ data: { data: {} }, cookies: {} }));
    const out = await renewToken('token=OLD; userid=1', { httpGet, db });
    expect(out.ok).toBe(false);
    expect(out.reason).toContain('未返回 token');
    expect(db.setPref).not.toHaveBeenCalled();
  });

  it('网络异常 → 返回失败原因而不是抛错', async () => {
    const db = fakeDb();
    const httpGet = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const out = await renewToken('token=OLD; userid=1', { httpGet, db });
    expect(out.ok).toBe(false);
    expect(out.reason).toContain('ECONNREFUSED');
  });
});

describe('needsRenew', () => {
  it('从未续期过 → true', () => {
    expect(needsRenew({ db: fakeDb() })).toBe(true);
  });

  it('刚续期过 → false', () => {
    const now = 1_700_000_000_000;
    const db = fakeDb({ [REFRESHED_AT_PREF]: String(now - 1_000) });
    expect(needsRenew({ db, now })).toBe(false);
  });

  it('超过间隔 → true', () => {
    const now = 1_700_000_000_000;
    const db = fakeDb({ [REFRESHED_AT_PREF]: String(now - 25 * HOUR) });
    expect(needsRenew({ db, now })).toBe(true);
  });

  it('尊重自定义间隔', () => {
    const now = 1_700_000_000_000;
    const db = fakeDb({ [REFRESHED_AT_PREF]: String(now - 2 * HOUR) });
    expect(needsRenew({ db, now, intervalMs: 6 * HOUR })).toBe(false);
    expect(needsRenew({ db, now, intervalMs: 1 * HOUR })).toBe(true);
  });
});

describe('runRefreshTick', () => {
  it('没有 cookie → 不联网', async () => {
    const httpGet = vi.fn();
    const out = await runRefreshTick({ db: fakeDb(), httpGet, log: () => {} });
    expect(out).toEqual({ ok: false, reason: 'cookie 缺失' });
    expect(httpGet).not.toHaveBeenCalled();
  });

  it('未到续期时间 → 不联网（这是「低频」的关键）', async () => {
    const now = 1_700_000_000_000;
    const db = fakeDb({ [COOKIE_PREF]: 'token=T; userid=1', [REFRESHED_AT_PREF]: String(now - 5 * 60 * 1000) });
    const httpGet = vi.fn();
    const out = await runRefreshTick({ db, httpGet, isAlive: async () => true, log: () => {}, now });
    expect(out).toEqual({ ok: false, reason: '未到续期时间' });
    expect(httpGet).not.toHaveBeenCalled();
  });

  it('到点 → 续期一次', async () => {
    const now = 1_700_000_000_000;
    const db = fakeDb({ [COOKIE_PREF]: 'token=OLD; userid=1', [REFRESHED_AT_PREF]: String(now - 25 * HOUR) });
    const httpGet = vi.fn(async () => ({ data: { data: { token: 'NEW' } }, cookies: {} }));
    const out = await runRefreshTick({ db, httpGet, isAlive: async () => true, log: () => {}, now });
    expect(out.ok).toBe(true);
    expect(httpGet).toHaveBeenCalledTimes(1);
    expect(db._store.get(COOKIE_PREF)).toContain('token=NEW');
  });

  it('续期失败 → 脱敏记录 last_renew_error 与 failed_at；后续续期成功自动清空', async () => {
    const now = 1_700_000_000_000;
    const db = fakeDb({ [COOKIE_PREF]: 'token=OLD; userid=1', [REFRESHED_AT_PREF]: String(now - 25 * HOUR) });
    const failGet = vi.fn(async () => {
      throw new Error('502 ERR_ASSERTION cookie=token=SECRET_KG;userid=1');
    });

    const failOut = await runRefreshTick({ db, httpGet: failGet, isAlive: async () => true, log: () => {}, now });
    expect(failOut.ok).toBe(false);
    const savedErr = db._store.get('kugou_last_renew_error');
    expect(savedErr).toContain('ERR_ASSERTION');
    expect(savedErr).not.toContain('SECRET_KG');
    expect(savedErr).toContain('[redacted]');
    expect(db._store.get('kugou_last_renew_failed_at')).toBe(String(now));

    const okGet = vi.fn(async () => ({ data: { data: { token: 'NEW_OK' } }, cookies: {} }));
    const okOut = await renewToken('token=OLD; userid=1', { httpGet: okGet, db, now: now + 60_000 });
    expect(okOut.ok).toBe(true);
    expect(db._store.get('kugou_last_renew_error')).toBe('');
    expect(db._store.get('kugou_last_renew_failed_at')).toBe('');
  });
});

describe('ensureLogin', () => {
  it('db 里的 cookie 有效 → source=db，且不会立刻续期', async () => {
    const now = 1_700_000_000_000;
    const db = fakeDb({
      [COOKIE_PREF]: 'token=T; userid=1; dfid=D1',
      [REFRESHED_AT_PREF]: String(now - 1 * HOUR),
    });
    const httpGet = vi.fn();
    const out = await ensureLogin({ db, httpGet, isAlive: async () => true, hint: vi.fn(), now });
    expect(out).toEqual({ ok: true, source: 'db' });
    expect(httpGet).not.toHaveBeenCalled();
  });

  it('新增：cookie 有效但缺 dfid → 启动时自动补上', async () => {
    const now = 1_700_000_000_000;
    const db = fakeDb({
      [COOKIE_PREF]: 'token=T; userid=1',
      [REFRESHED_AT_PREF]: String(now - 1 * HOUR),
    });
    const httpGet = vi.fn(async (url) => {
      if (url.endsWith('/register/dev')) return { data: {}, cookies: { dfid: 'DEV1' } };
      throw new Error(`unexpected ${url}`);
    });
    const out = await ensureLogin({ db, httpGet, isAlive: async () => true, hint: vi.fn(), now });
    expect(out).toEqual({ ok: true, source: 'db' });
    expect(db._store.get(COOKIE_PREF)).toContain('dfid=DEV1');
  });

  it('新增：本地 cookie 已失效时先用 /login/token 自愈，免扫码', async () => {
    const now = 1_700_000_000_000;
    const db = fakeDb({
      [COOKIE_PREF]: 'token=OLD; userid=1; dfid=D1',
      [REFRESHED_AT_PREF]: String(now - 40 * HOUR),
    });
    // 第一次存活探测（旧 cookie）失败；续期后再探测成功
    let calls = 0;
    const isAlive = async () => (++calls > 1);
    const httpGet = vi.fn(async (url) => {
      if (url.endsWith('/login/token')) {
        return { data: { data: { token: 'NEW', userid: '1' } }, cookies: { token: 'NEW' } };
      }
      throw new Error(`unexpected ${url}`);
    });
    const out = await ensureLogin({ db, httpGet, isAlive, hint: vi.fn(), now });
    expect(out).toEqual({ ok: true, source: 'renewed' });
    expect(db._store.get(COOKIE_PREF)).toContain('token=NEW');
  });

  it('全部失败 → ok:false 且给出扫码提示（不抛错）', async () => {
    const db = fakeDb();
    const httpGet = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const hint = vi.fn();
    const out = await ensureLogin({ db, httpGet, isAlive: async () => false, hint, now: Date.now() });
    expect(out).toEqual({ ok: false, source: null });
    expect(hint).toHaveBeenCalledTimes(1);
  });

  it('默认探活遇 AggregateError/ECONNREFUSED 时不调 /login/token、不落盘假续期错误、返回 transient:true', async () => {
    const db = fakeDb({
      [COOKIE_PREF]: 'token=OLD; userid=1; dfid=D1',
      [REFRESHED_AT_PREF]: String(Date.now() - 40 * HOUR),
    });
    const e1 = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:33400'), { code: 'ECONNREFUSED' });
    const e2 = Object.assign(new Error('connect ECONNREFUSED ::1:33400'), { code: 'ECONNREFUSED' });
    const agg = new AggregateError([e1, e2], '');
    const httpGet = vi.fn(async () => { throw agg; });
    const hint = vi.fn();

    const out = await ensureLogin({ db, httpGet, hint, now: Date.now() });
    expect(out).toEqual({ ok: false, source: null, transient: true });
    expect(httpGet).toHaveBeenCalledTimes(1);
    expect(httpGet.mock.calls[0][0]).toContain('/user/detail');
    expect(httpGet.mock.calls.some(c => String(c[0]).includes('/login/token'))).toBe(false);
    expect(db._store.get('kugou_last_renew_error')).toBeUndefined();
    expect(hint).not.toHaveBeenCalled();
  });

  it('runRefreshTick 到点遇 ECONNREFUSED 时不写 kugou_last_renew_error（探活与续期均保护）', async () => {
    const now = 1_700_000_000_000;
    const db = fakeDb({
      [COOKIE_PREF]: 'token=OLD; userid=1',
      [REFRESHED_AT_PREF]: String(now - 25 * HOUR),
    });
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:33400'), { code: 'ECONNREFUSED' });

    const probeFailGet = vi.fn(async () => { throw refused; });
    const out1 = await runRefreshTick({ db, httpGet: probeFailGet, log: () => {}, now });
    expect(out1.ok).toBe(false);
    expect(out1.transient).toBe(true);
    expect(db._store.get('kugou_last_renew_error')).toBeUndefined();

    const renewFailGet = vi.fn(async url => {
      if (url.includes('/user/detail')) return { data: { status: 1, userid: '1' } };
      throw refused;
    });
    const out2 = await runRefreshTick({ db, httpGet: renewFailGet, log: () => {}, now });
    expect(out2.ok).toBe(false);
    expect(out2.transient).toBe(true);
    expect(db._store.get('kugou_last_renew_error')).toBeUndefined();
  });

  it('ensureLogin 探活成功后清除残留 ECONNREFUSED，但保留真实 502 ERR_ASSERTION 续期失败', async () => {
    const now = 1_700_000_000_000;
    const dbTransient = fakeDb({
      [COOKIE_PREF]: 'token=T; userid=1; dfid=D1',
      [REFRESHED_AT_PREF]: String(now - 1 * HOUR),
      kugou_last_renew_error: 'connect ECONNREFUSED 127.0.0.1:33400; connect ECONNREFUSED ::1:33400',
      kugou_last_renew_failed_at: String(now - 600_000),
    });
    const okGet = vi.fn(async () => ({ data: { status: 1, userid: '1' } }));
    const res1 = await ensureLogin({ db: dbTransient, httpGet: okGet, hint: vi.fn(), now });
    expect(res1).toEqual({ ok: true, source: 'db' });
    expect(dbTransient._store.get('kugou_last_renew_error')).toBe('');
    expect(dbTransient._store.get('kugou_last_renew_failed_at')).toBe('');

    const dbReal = fakeDb({
      [COOKIE_PREF]: 'token=T; userid=1; dfid=D1',
      [REFRESHED_AT_PREF]: String(now - 1 * HOUR),
      kugou_last_renew_error: '502 ERR_ASSERTION actual:socks5',
      kugou_last_renew_failed_at: String(now - 600_000),
    });
    const res2 = await ensureLogin({ db: dbReal, httpGet: okGet, hint: vi.fn(), now });
    expect(res2).toEqual({ ok: true, source: 'db' });
    expect(dbReal._store.get('kugou_last_renew_error')).toBe('502 ERR_ASSERTION actual:socks5');
  });

  it('startAutoRefresh initialRetry 遇瞬时失败最多短延迟重试 2 次并可自愈', async () => {
    const now = 1_700_000_000_000;
    const db = fakeDb({
      [COOKIE_PREF]: 'token=T; userid=1; dfid=D1',
      [REFRESHED_AT_PREF]: String(now - 1 * HOUR),
      kugou_last_renew_error: 'connect ECONNREFUSED 127.0.0.1:33400',
      kugou_last_renew_failed_at: String(now - 10_000),
    });
    let calls = 0;
    const httpGet = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:33400'), { code: 'ECONNREFUSED' });
      }
      return { data: { status: 1, userid: '1' } };
    });

    startAutoRefresh({ initialRetry: true, retryDelayMs: 15, db, httpGet, hint: vi.fn(), now });
    await new Promise(resolve => setTimeout(resolve, 120));
    stopAutoRefresh();
    expect(calls).toBe(2);
    expect(db._store.get('kugou_last_renew_error')).toBe('');

    // 持续断连时最多短重试 2 次后停止
    let alwaysDownCalls = 0;
    const downGet = vi.fn(async () => {
      alwaysDownCalls += 1;
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:33400'), { code: 'ECONNREFUSED' });
    });
    startAutoRefresh({ initialRetry: true, retryDelayMs: 15, db: fakeDb({ [COOKIE_PREF]: 'token=T; userid=1; dfid=D1' }), httpGet: downGet, hint: vi.fn(), now });
    await new Promise(resolve => setTimeout(resolve, 140));
    stopAutoRefresh();
    expect(alwaysDownCalls).toBe(2);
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
    const now = 1_700_000_000_000;

    // 1) 首次重试即成功
    let statusCalls1 = 0;
    let tokenCalls1 = 0;
    const srv1 = await startServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/user/detail') {
        statusCalls1 += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 1, userid: '1' }));
        return;
      }
      if (u.pathname === '/login/token') {
        tokenCalls1 += 1;
        if (tokenCalls1 === 1) {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { token: 'NEW_RETRY_TOK', userid: '1' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      vi.stubEnv('KUGOU_API_BASE', srv1.baseUrl);
      vi.resetModules();
      const mod = await import('../server/services/kugou-login.js');
      const db = fakeDb({
        [COOKIE_PREF]: 'token=OLD; userid=1; dfid=D1',
        [REFRESHED_AT_PREF]: String(now - 25 * HOUR),
      });
      const first = await mod.ensureLogin({ db, hint: vi.fn(), now });
      expect(first).toEqual({ ok: true, source: 'db', transient: true });
      expect(db._store.get('kugou_last_renew_error')).toBeUndefined();

      mod.startAutoRefresh({ initialRetry: Boolean(first.transient), retryDelayMs: 20, db, hint: vi.fn(), now });
      await new Promise(resolve => setTimeout(resolve, 140));
      mod.stopAutoRefresh();
      expect(statusCalls1).toBe(2);
      expect(tokenCalls1).toBe(2);
      expect(db._store.get(COOKIE_PREF)).toContain('token=NEW_RETRY_TOK');
      expect(db._store.get(REFRESHED_AT_PREF)).toBe(String(now));
      expect(db._store.get('kugou_last_renew_error')).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
      await closeServer(srv1.server);
    }

    // 2) 连续断连上限：1 次启动 + 2 次短重试 = 3 次探活、3 次续期
    let statusCalls2 = 0;
    let tokenCalls2 = 0;
    const srv2 = await startServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/user/detail') {
        statusCalls2 += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 1, userid: '1' }));
        return;
      }
      if (u.pathname === '/login/token') {
        tokenCalls2 += 1;
        req.socket.destroy();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      vi.stubEnv('KUGOU_API_BASE', srv2.baseUrl);
      vi.resetModules();
      const mod = await import('../server/services/kugou-login.js');
      const db = fakeDb({
        [COOKIE_PREF]: 'token=OLD; userid=1; dfid=D1',
        [REFRESHED_AT_PREF]: String(now - 25 * HOUR),
      });
      const first = await mod.ensureLogin({ db, hint: vi.fn(), now });
      expect(first).toEqual({ ok: true, source: 'db', transient: true });

      mod.startAutoRefresh({ initialRetry: Boolean(first.transient), retryDelayMs: 20, db, hint: vi.fn(), now });
      await new Promise(resolve => setTimeout(resolve, 180));
      mod.stopAutoRefresh();
      expect(statusCalls2).toBe(3);
      expect(tokenCalls2).toBe(3);
      expect(db._store.get('kugou_last_renew_error')).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
      await closeServer(srv2.server);
    }

    // 3) 未到期不刷新且不触发短重试
    let statusCalls3 = 0;
    let tokenCalls3 = 0;
    const srv3 = await startServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/user/detail') {
        statusCalls3 += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 1, userid: '1' }));
        return;
      }
      if (u.pathname === '/login/token') {
        tokenCalls3 += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { token: 'SHOULD_NOT', userid: '1' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      vi.stubEnv('KUGOU_API_BASE', srv3.baseUrl);
      vi.resetModules();
      const mod = await import('../server/services/kugou-login.js');
      const db = fakeDb({
        [COOKIE_PREF]: 'token=OLD; userid=1; dfid=D1',
        [REFRESHED_AT_PREF]: String(now - 1 * HOUR),
      });
      const first = await mod.ensureLogin({ db, hint: vi.fn(), now });
      expect(first).toEqual({ ok: true, source: 'db' });
      expect(first.transient).toBeUndefined();

      mod.startAutoRefresh({ initialRetry: Boolean(first.transient), retryDelayMs: 20, db, hint: vi.fn(), now });
      await new Promise(resolve => setTimeout(resolve, 120));
      mod.stopAutoRefresh();
      expect(statusCalls3).toBe(1);
      expect(tokenCalls3).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
      await closeServer(srv3.server);
    }
  });

  it('env 分支探活成功但到期续期遇 ECONNRESET 时透传 transient:true', async () => {
    const now = 1_700_000_000_000;
    process.env.KUGOU_COOKIE = 'token=ENV_OLD; userid=1; dfid=D1';
    const db = fakeDb({
      [REFRESHED_AT_PREF]: String(now - 25 * HOUR),
    });
    const httpGet = vi.fn(async url => {
      if (url.includes('/user/detail')) return { data: { status: 1, userid: '1' } };
      throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    });

    const out = await ensureLogin({ db, httpGet, hint: vi.fn(), now });
    expect(out).toEqual({ ok: true, source: 'env', transient: true });
    expect(db._store.get('kugou_last_renew_error')).toBeUndefined();
  });

  it('已确认的 HTTP 502 代理错误含 ECONNREFUSED 关键词时保留，不被后续探活误删', async () => {
    const now = 1_700_000_000_000;
    const db = fakeDb({
      [COOKIE_PREF]: 'token=OLD; userid=1; dfid=D1',
      [REFRESHED_AT_PREF]: String(now - 25 * HOUR),
    });
    const httpGet = vi.fn(async url => {
      if (url.includes('/user/detail')) return { data: { status: 1, userid: '1' } };
      throw Object.assign(new Error('502 proxy: connect ECONNREFUSED'), { response: { status: 502 } });
    });

    const failRes = await ensureLogin({ db, httpGet, hint: vi.fn(), now });
    expect(failRes).toEqual({ ok: true, source: 'db' });
    expect(db._store.get('kugou_last_renew_error')).toBe('502 proxy: connect ECONNREFUSED');
    expect(db._store.get('kugou_last_renew_failed_at')).toBe(String(now));

    // 后续探活成功（未到期）仍保留已确认的代理失败
    db._store.set(REFRESHED_AT_PREF, String(now - 1 * HOUR));
    await ensureLogin({
      db,
      httpGet: vi.fn(async () => ({ data: { status: 1, userid: '1' } })),
      hint: vi.fn(),
      now,
    });
    expect(db._store.get('kugou_last_renew_error')).toBe('502 proxy: connect ECONNREFUSED');
    expect(db._store.get('kugou_last_renew_failed_at')).toBe(String(now));
  });
});
