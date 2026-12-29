import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountContinuePoolRoutes } from '../server/api/continue-pool.js';
import { mountRuntimeRoutes } from '../server/api/runtime.js';
import { mountExternalQueueRoutes } from '../server/api/external-queue.js';
import { mountControlRoute } from '../server/api/control.js';
import { mountPlaysRoutes } from '../server/api/plays.js';
import { mountMemoryRoutes } from '../server/api/memory.js';
import { applyControl, applyProgress, queueFinished } from '../server/playback-control.js';
import { hasActiveExternalQueue } from '../server/queue-source.js';
import { CONTINUE_POOL_KEY, continueFromPool, readContinuePool, removeTrackFromContinuePool } from '../server/continue-pool.js';
import { dbApi } from '../server/db.js';
import { isOwnEcho, planRuntimeSync } from '../pwa/runtime-sync.js';

function setup(overrides = {}) {
  const routes = {};
  const app = { routes };
  for (const method of ['get', 'put', 'post', 'patch', 'delete']) {
    app[method] = (path, handler) => { routes[`${method.toUpperCase()} ${path}`] = handler; };
  }
  const prefs = new Map();
  const db = overrides.db || {
    getPref: key => prefs.get(key) ?? null,
    setPref: (key, value) => prefs.set(key, String(value)),
    delPref: key => prefs.delete(key),
    addPlay: vi.fn(),
    addFeedback: vi.fn(() => 1),
    startPlaybackSession: vi.fn(() => 1),
    finishPlaybackSession: vi.fn(() => null),
    recentPlays: vi.fn(() => []),
    recentFeedback: vi.fn(() => []),
    recentPlaybackSessions: vi.fn(() => []),
  };
  const runtime = overrides.runtime || {
    queue: [{ title: '主持人选歌', artist: 'A', kugouId: 'original' }],
    index: 0, paused: false, volume: 37, queueSource: 'bot', trackEnded: false,
    continuePool: readContinuePool(db),
  };
  // 保存广播当时的快照，后续 runtime 变化不能掩盖重复广播的问题。
  const broadcast = vi.fn(event => events.push(structuredClone(event)));
  const events = [];
  const resolveTrack = overrides.resolveTrack || vi.fn(async want => want.title === '失踪' ? null : ({
    title: want.title, artist: want.artist, album: '专辑', duration: 180,
    kugouId: `hash-${want.title}`, cover: '/cover.jpg', upstreamUrl: 'https://cdn.kugou.com/a.mp3',
  }));
  const fetchUserPlaylistTracks = overrides.fetchUserPlaylistTracks || vi.fn(async () => ({
    tracks: [{ title: '歌单曲目', artist: 'B', hash: 'playlist-hash', cover: '/cover.jpg' }, { title: '无 hash' }],
  }));
  const deps = { runtime, db, broadcast, resolveTrack, fetchUserPlaylistTracks, random: overrides.random };
  mountContinuePoolRoutes(app, deps);
  mountRuntimeRoutes(app, { ...deps, statusOptions: () => ({ brain: overrides.brain || 'external', listeners: 1 }) });
  mountExternalQueueRoutes(app, deps);
  mountControlRoute(app, deps);
  mountPlaysRoutes(app, deps);
  mountMemoryRoutes(app, deps);
  async function call(path, body = {}) {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(value) { this.body = structuredClone(value); return this; },
    };
    await routes[path]({ body }, res);
    return res;
  }
  const set = (options = {}) => call('PUT /api/continue-pool', {
    tracks: [{ title: '池一', artist: 'B', reason: '雨天' }, { title: '池二', artist: 'C' }, { title: '池三' }],
    ...options,
  });
  const end = (body = {}) => call('POST /api/runtime/state', {
    index: runtime.index, queueOffset: runtime.queueOffset || 0, paused: true, ended: true, clientId: 'page-a', ...body,
  });
  return { runtime, db, prefs, call, set, end, events, broadcast, resolveTrack, fetchUserPlaylistTracks };
}

afterEach(() => vi.unstubAllEnvs());

describe('续播历史窗口', () => {
  it('循环续播 30 批仍有界，绝对位置和池游标独立递增', async () => {
    vi.stubEnv('CLAUDIO_QUEUE_HISTORY', '2');
    const s = setup();
    await s.set({ batchSize: 2 });
    for (let batch = 0; batch < 30; batch += 1) {
      const oldQueue = s.runtime.queue;
      const res = await s.end({ index: oldQueue.length - 1 });
      expect(res.body.continued).toBe(true);
      expect(s.runtime.queue).not.toBe(oldQueue);
      expect(s.runtime.queue.length).toBeLessThanOrEqual(4);
      expect(s.runtime.index).toBe(Math.min(1 + batch * 2, 2));
      expect(s.runtime.index + s.runtime.queueOffset).toBe(1 + batch * 2);
      expect(s.runtime.queue[s.runtime.index].title).toBe(['池一', '池二', '池三'][(batch * 2) % 3]);
      expect(s.runtime.continuePool.continuedCount).toBe((batch + 1) * 2);
      expect(s.runtime.continuePool.cursor).toBe(((batch + 1) * 2) % 3);
      expect((await s.call('GET /api/status')).body.continuePool.remaining).toBe(3 - s.runtime.continuePool.cursor);
    }
    expect(s.runtime.queueOffset).toBe(57);
    for (const path of ['/api/status', '/api/now']) {
      expect((await s.call(`GET ${path}`)).body).toMatchObject({ queueOffset: 57, index: 2, nowPlaying: s.runtime.queue[2] });
    }
    expect(s.events.at(-1).runtime.queueOffset).toBe(57);
  });

  it('H=0 不保留已播曲目，重复结束和进度不能污染新曲', async () => {
    vi.stubEnv('CLAUDIO_QUEUE_HISTORY', '0');
    const s = setup();
    await s.set({ batchSize: 1 });
    await Promise.all([s.end({ index: 0, queueOffset: 0 }), s.end({ index: 0, queueOffset: 0 })]);
    expect(s.runtime.queue).toHaveLength(1);
    expect(s.runtime).toMatchObject({ index: 0, queueOffset: 1, paused: false, trackEnded: false });
    applyProgress(s.runtime, { index: 0, queueOffset: 0, currentTime: 180, duration: 180, paused: true });
    expect(s.runtime).toMatchObject({ currentTime: 0, duration: 0, paused: false });
    await s.call('POST /api/runtime/state', { index: 0, queueOffset: 1, paused: false, ended: false });
    expect((await s.end({ index: 0, queueOffset: 0 })).body.stale).toBe(true);
    expect((await s.call('POST /api/runtime/advance', { index: 0, queueOffset: 0 })).body.stale).toBe(true);
    expect(s.runtime.continuePool.continuedCount).toBe(1);
    expect(s.runtime.trackEnded).toBe(false);
    await s.end();
    expect(s.runtime.queueOffset).toBe(2);
    expect(s.runtime.continuePool.continuedCount).toBe(2);
  });

  it.each([undefined, '', '-1', '1.5', 'abc', 'Infinity', '1e2', '9007199254740992'])('无效历史配置 %s 使用默认 20', async value => {
    vi.stubEnv('CLAUDIO_QUEUE_HISTORY', value);
    const s = setup();
    s.runtime.queue = Array.from({ length: 30 }, (_, i) => ({ title: `旧曲${i}` }));
    await s.set({ batchSize: 2 });
    await s.end({ index: 29 });
    expect(s.runtime.queue).toHaveLength(22);
    expect(s.runtime).toMatchObject({ index: 20, queueOffset: 10 });
    expect(s.runtime.queue[0].title).toBe('旧曲10');
  });

  it('每批重新读取历史配置；append 保留 offset，replace 清零且使旧边界失效', async () => {
    const s = setup();
    await s.set({ batchSize: 1 });
    await s.end();
    vi.stubEnv('CLAUDIO_QUEUE_HISTORY', '0');
    await s.end();
    expect(s.runtime.queueOffset).toBe(2);
    await s.call('POST /api/queue/external', { tracks: [{ title: '追加' }], mode: 'append' });
    expect(s.runtime.queueOffset).toBe(2);
    // append 也会换数组；续播边界在新曲确认开播之前仍然挡住隐式推进。
    await s.call('POST /api/runtime/advance');
    expect(s.runtime.index).toBe(0);
    await s.call('POST /api/queue/external', { tracks: [{ title: '替换' }] });
    expect(s.runtime).toMatchObject({ queueOffset: 0, index: 0 });
    await s.end();
    expect(s.runtime.queueOffset).toBe(1);
    expect(s.runtime.continuePool.continuedCount).toBe(3);
  });

  it('旧 offset 的保留曲目正确换算，边界仍挡住迟到的 ended 和进度', async () => {
    vi.stubEnv('CLAUDIO_QUEUE_HISTORY', '2');
    const s = setup();
    await s.set({ batchSize: 2 });
    await s.end();
    await s.end({ index: 2 });
    expect(s.runtime).toMatchObject({ index: 2, queueOffset: 1 });
    // 旧 index=3 是当前同一曲目，可正常确认开播和更新进度。
    await s.call('POST /api/runtime/state', { index: 3, queueOffset: 0, paused: false, ended: false });
    applyProgress(s.runtime, { index: 3, queueOffset: 0, currentTime: 9, paused: false });
    expect(s.runtime).toMatchObject({ index: 2, currentTime: 9, paused: false });
    const late = await s.end({ index: 2, queueOffset: 0 });
    expect(late.body.stale).toBe(true);
    applyProgress(s.runtime, { index: 2, queueOffset: 0, currentTime: 180, paused: true });
    expect(s.runtime).toMatchObject({ index: 2, currentTime: 9, paused: false, trackEnded: false });
    // 显式跳转也使用同样的换算；旧客户端缺省 offset 时按当前队列处理。
    await s.call('POST /api/runtime/advance', { index: 4, queueOffset: 0 });
    expect(s.runtime.index).toBe(3);
    applyProgress(s.runtime, { index: 3, currentTime: 12 });
    expect(s.runtime.currentTime).toBe(12);
    await s.call('POST /api/runtime/state', { index: 3, paused: true, ended: false });
    expect(s.runtime.paused).toBe(true);
  });

  it('裁剪后 advance/state 交错仍只续一批，确认播放后才能隐式推进', async () => {
    vi.stubEnv('CLAUDIO_QUEUE_HISTORY', '0');
    const s = setup();
    await s.set({ batchSize: 1 });
    await s.call('POST /api/runtime/advance');
    await s.end({ index: 0, queueOffset: 0 });
    await s.call('POST /api/runtime/advance');
    expect(s.runtime.continuePool.continuedCount).toBe(1);
    await s.call('POST /api/runtime/state', { index: 0, queueOffset: 1, paused: false, ended: false });
    await s.call('POST /api/runtime/advance');
    expect(s.runtime.continuePool.continuedCount).toBe(2);
  });

  it('上一首仅回到保留历史，队尾 play/toggle 从当前保留队列的 0 开始', async () => {
    vi.stubEnv('CLAUDIO_QUEUE_HISTORY', '2');
    const s = setup();
    await s.set({ batchSize: 2 });
    await s.end();
    await s.end({ index: 2 });
    const oldest = s.runtime.queue[0];
    expect(s.runtime.queueOffset).toBe(1);
    for (const index of [1, 0, 0]) {
      const res = await s.call('POST /api/control', { command: 'prev' });
      expect(res.body.index).toBe(index);
    }
    expect(s.runtime.queue[s.runtime.index]).toBe(oldest);
    await s.call('DELETE /api/continue-pool');
    for (const command of ['play', 'toggle']) {
      await s.end({ index: s.runtime.queue.length - 1 });
      expect(queueFinished(s.runtime)).toBe(true);
      const res = await s.call('POST /api/control', { command });
      expect(res.body).toMatchObject({ index: 0, queueOffset: 1, nowPlaying: oldest, paused: false });
      expect(s.runtime).toMatchObject({ currentTime: 0, trackEnded: false });
    }
  });
});

describe('续播池 API', () => {
  it('按歌曲匹配，保存必要元数据和逐曲理由，报告失败但不改当前队列', async () => {
    const s = setup();
    const queue = structuredClone(s.runtime.queue);
    const res = await s.set({
      name: '夜间', source: 'claudio-host', loop: false, batchSize: 2,
      tracks: [{ title: '池一', artist: 'B', reason: '雨'.repeat(210) }, { title: '失踪' }, {}],
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ ok: true, matched: [{ title: '池一', kugouId: 'hash-池一' }] });
    expect(res.body.failed).toEqual([
      { title: '失踪', artist: '', reason: 'unmatched' }, { title: '', artist: '', reason: '缺少歌名' },
    ]);
    expect(s.runtime.continuePool.tracks[0]).toEqual({
      title: '池一', artist: 'B', album: '专辑', duration: 180, kugouId: 'hash-池一',
      cover: '/cover.jpg', reason: '雨'.repeat(200),
    });
    expect(s.runtime.queue).toEqual(queue);
    expect(res.body.continuePool).toMatchObject({ name: '夜间', size: 1, cursor: 0, remaining: 1, loop: false, active: true });
    expect(res.body.continuePool).not.toHaveProperty('tracks');
  });

  it.each([{ listid: '12' }, { globalCollectionId: 'g12' }])('按酷狗歌单设置 %j，仅保留 hash', async playlist => {
    const s = setup();
    const res = await s.call('POST /api/continue-pool', { playlist });
    expect(res.statusCode).toBe(200);
    expect(res.body.continuePool.size).toBe(1);
    expect(res.body.failed).toHaveLength(1);
    expect(s.fetchUserPlaylistTracks).toHaveBeenCalledWith(expect.objectContaining({ ...playlist, pagesize: 200, maxPages: 1 }));
    expect(s.resolveTrack).not.toHaveBeenCalled();
    expect(s.runtime.continuePool.tracks[0]).toMatchObject({ kugouId: 'playlist-hash', cover: '/cover.jpg' });
  });

  it.each([
    {}, { tracks: [] }, { tracks: '歌' }, { tracks: Array(201).fill({ title: '歌' }) },
    { playlist: {} }, { playlist: [] }, { playlist: { listid: {} } },
    { tracks: [{ title: '歌' }], playlist: { listid: '12' } },
    ...[0, 51, 1.2, '5'].map(batchSize => ({ tracks: [{ title: '歌' }], batchSize })),
    { tracks: [{ title: '歌' }], shuffle: 'false' }, { tracks: [{ title: '歌' }], loop: 1 },
  ])('无效参数返回中文 400，保留原池：%j', async body => {
    const s = setup();
    await s.set();
    const pool = structuredClone(s.runtime.continuePool);
    const res = await s.call('PUT /api/continue-pool', body);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/[\u4e00-\u9fff]/);
    expect(s.runtime.continuePool).toEqual(pool);
  });

  it('没有匹配、空歌单、上游失败均不覆盖原池', async () => {
    const s = setup();
    await s.set();
    const pool = structuredClone(s.runtime.continuePool);
    expect((await s.set({ tracks: [{ title: '失踪' }] })).statusCode).toBe(400);
    expect((await s.set({ tracks: [{}] })).statusCode).toBe(400);
    s.fetchUserPlaylistTracks.mockResolvedValueOnce({ tracks: [] });
    expect((await s.call('PUT /api/continue-pool', { playlist: { listid: '12' } })).statusCode).toBe(400);
    s.resolveTrack.mockRejectedValueOnce(new Error('上游不可用'));
    expect((await s.set()).statusCode).toBe(502);
    expect(s.runtime.continuePool).toEqual(pool);
    expect(readContinuePool(s.db)).toEqual(pool);
  });

  it('200 首上限、文本按 Unicode 字符截断', async () => {
    const s = setup();
    const res = await s.set({ name: '🎵'.repeat(110), source: '源'.repeat(50), tracks: Array(200).fill({ title: '歌' }) });
    expect(res.body.continuePool.size).toBe(200);
    expect(Array.from(res.body.continuePool.name)).toHaveLength(100);
    expect(Array.from(res.body.continuePool.source)).toHaveLength(40);
  });

  it('GET 可预览歌名歌手；status / now 仅含小视图；DELETE 持久清空', async () => {
    const s = setup();
    for (const path of ['/api/status', '/api/now', '/api/continue-pool']) {
      expect((await s.call(`GET ${path}`)).body.continuePool).toBeNull();
    }
    await s.set();
    const view = (await s.call('GET /api/continue-pool')).body.continuePool;
    expect(view.tracks[0]).toEqual({ title: '池一', artist: 'B' });
    for (const path of ['/api/status', '/api/now']) {
      const status = (await s.call(`GET ${path}`)).body;
      expect(status.continuePool).toEqual({
        name: '续播池', size: 3, cursor: 0, remaining: 3, loop: true, shuffle: false,
        batchSize: 5, source: 'claudio-host', setAt: expect.any(String), lastContinuedAt: null,
        continuedCount: 0, active: true,
      });
    }
    expect((await s.call('DELETE /api/continue-pool')).body).toEqual({ ok: true, continuePool: null });
    expect(readContinuePool(s.db)).toBeNull();
    expect((await s.call('GET /api/status')).body.continuePool).toBeNull();
    expect(s.runtime.queue).toHaveLength(1);
  });
});

describe('队尾续播', () => {
  it('external：队尾追加一批，播放第一首，保护来源且不改音量', async () => {
    const s = setup({ brain: 'external' });
    await s.set({ batchSize: 2 });
    const res = await s.end();
    expect(res.body).toMatchObject({ continued: true, index: 1, paused: false });
    expect(s.runtime).toMatchObject({ index: 1, paused: false, trackEnded: false, queueSource: 'bot', volume: 37, currentTime: 0, duration: 0 });
    expect(s.runtime.queue).toHaveLength(3);
    expect(s.runtime.queue[1]).toMatchObject({ title: '池一', audioUrl: null, kugouId: 'hash-池一', source: 'continue-pool', reason: '雨天' });
    expect(hasActiveExternalQueue(s.runtime)).toBe(true);
    expect((await s.call('GET /api/status')).body.continuePool).toMatchObject({ cursor: 2, remaining: 1, continuedCount: 2, lastContinuedAt: expect.any(String) });
  });

  it('非队尾结束、暂停、显式跳转不触发续播', async () => {
    const s = setup();
    s.runtime.queue.push({ title: '第二首' });
    await s.set();
    await s.end();
    await s.call('POST /api/runtime/state', { index: 1, paused: true, ended: false });
    await s.call('POST /api/runtime/advance', { index: 1 });
    expect(s.runtime.queue).toHaveLength(2);
    expect(s.runtime.continuePool.continuedCount).toBe(0);
  });

  it('重复/并发结束上报只续一批，旧索引不能拉回队列', async () => {
    const s = setup();
    await s.set({ batchSize: 1 });
    await Promise.all([s.end({ index: 0 }), s.end({ index: 0 }), s.end({ index: 0 })]);
    expect(s.runtime.queue).toHaveLength(2);
    expect(s.runtime.index).toBe(1);
    expect(s.runtime.trackEnded).toBe(false);
    expect(s.runtime.continuePool.continuedCount).toBe(1);
    await s.call('POST /api/runtime/state', { index: 0, ended: false, paused: true });
    expect(s.runtime).toMatchObject({ index: 1, paused: false });
    applyProgress(s.runtime, { index: 0, currentTime: 180, duration: 180, paused: true });
    expect(s.runtime).toMatchObject({ index: 1, currentTime: 0, paused: false });
    // 新曲确实开始后，下一次结束可以续播；旧曲的迟到结束仍不能重放。
    await s.call('POST /api/runtime/state', { index: 1, ended: false, paused: false });
    await s.end({ index: 0 });
    await s.end({ index: 1 });
    expect(s.runtime.queue).toHaveLength(3);
    expect(s.runtime.index).toBe(2);
  });

  it.each(['advance-first', 'state-first'])('advance 和 state 交错：%s', async order => {
    const s = setup();
    await s.set({ batchSize: 1 });
    const advance = () => s.call('POST /api/runtime/advance', { clientId: 'page-a' });
    if (order === 'advance-first') { await advance(); await s.end({ index: 0 }); }
    else { await s.end({ index: 0 }); await advance(); }
    await advance();
    expect(s.runtime.queue).toHaveLength(2);
    expect(s.runtime.index).toBe(1);
    await s.call('POST /api/runtime/state', { index: 1, ended: false, paused: false });
    await advance();
    expect(s.runtime.queue).toHaveLength(3);
  });

  it('loop 跨轮取满批次，cursor 指向下一首', async () => {
    const s = setup();
    await s.set({ batchSize: 5 });
    await s.end();
    expect(s.runtime.queue.slice(1).map(t => t.title)).toEqual(['池一', '池二', '池三', '池一', '池二']);
    expect(s.runtime.continuePool.cursor).toBe(2);
    await s.end({ index: 5 });
    expect(s.runtime.continuePool.cursor).toBe(1);
    expect(s.runtime.continuePool.continuedCount).toBe(10);
  });

  it('shuffle 设置时和每次绕回时打乱，保存下一轮顺序', async () => {
    const s = setup({ random: () => 0 });
    await s.set({ shuffle: true, batchSize: 3 });
    const first = s.runtime.continuePool.tracks.map(t => t.kugouId);
    expect(first).not.toEqual(['hash-池一', 'hash-池二', 'hash-池三']);
    // 续播自身使用默认随机数，固定它以验证整轮边界。
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try { await s.end(); } finally { random.mockRestore(); }
    expect(s.runtime.continuePool.cursor).toBe(0);
    expect(s.runtime.continuePool.tracks.map(t => t.kugouId)).not.toEqual(first);
    expect(readContinuePool(s.db)).toEqual(s.runtime.continuePool);
  });

  it('loop:false 耗尽后停播，toggle / play 仍可从第一首重播', async () => {
    const s = setup();
    await s.set({ loop: false, batchSize: 5 });
    await s.end();
    expect(s.runtime.queue).toHaveLength(4);
    expect(s.runtime.continuePool.cursor).toBe(3);
    expect((await s.call('GET /api/status')).body.continuePool).toMatchObject({ active: false, remaining: 0 });
    await s.end({ index: 3 });
    expect(queueFinished(s.runtime)).toBe(true);
    expect((await s.call('GET /api/status')).body.paused).toBe(true);
    expect(applyControl(s.runtime, { command: 'toggle' })).toMatchObject({ index: 0, paused: false });
    s.runtime.index = 3; s.runtime.trackEnded = true;
    expect(applyControl(s.runtime, { command: 'play' })).toMatchObject({ index: 0, paused: false });
  });

  it('无池保留结束与 toggle 重播；普通状态仍带 origin', async () => {
    const s = setup();
    await s.end();
    expect(s.runtime.queue).toHaveLength(1);
    expect(queueFinished(s.runtime)).toBe(true);
    expect(s.events.at(-1).origin).toBe('page-a');
    expect(applyControl(s.runtime, { command: 'toggle' })).toMatchObject({ index: 0, paused: false });
  });

  it('续播广播不被报告结束的页面忽略，现有 PWA 路径会加载新曲', async () => {
    const s = setup();
    const local = { queue: structuredClone(s.runtime.queue), index: 0, hasSrc: true, ended: true };
    await s.set({ batchSize: 2 });
    await s.end();
    const event = s.events.at(-1);
    expect(event.type).toBe('state');
    expect(event).not.toHaveProperty('origin');
    expect(isOwnEcho(event.origin, 'page-a')).toBe(false);
    expect(planRuntimeSync(local, event.runtime)).toMatchObject({ applyQueue: true, playIndex: 1, pause: false });
  });

  it('主持人替换队列不清池，下一次自然结束仍可续播', async () => {
    const s = setup();
    await s.set({ batchSize: 1 });
    await s.end();
    const pool = structuredClone(s.runtime.continuePool);
    await s.call('POST /api/queue/external', { tracks: [{ title: '新主持人选歌' }] });
    expect(s.runtime.continuePool).toEqual(pool);
    expect(s.runtime.queue).toHaveLength(1);
    expect(s.runtime.index).toBe(0);
    await s.end();
    expect(s.runtime.queue[1].title).toBe('池二');
    expect(s.runtime.continuePool.continuedCount).toBe(2);
  });

  it('队尾执行 next/skip 直接衔接续播池，同步建立边界并记录 skip 反馈', async () => {
    const s = setup();
    const addFeedback = vi.fn();
    s.db.addFeedback = addFeedback;
    await s.set({ batchSize: 2 });
    const res = await s.call('POST /api/control', { command: 'next' });
    expect(res.body).toMatchObject({ ok: true, command: 'next', continued: true, index: 1, paused: false });
    expect(s.runtime.queue[1].title).toBe('池一');
    expect(s.runtime.continuePool.continuedCount).toBe(2);
    expect(readContinuePool(s.db).continuedCount).toBe(2);
    expect(addFeedback).toHaveBeenCalledWith(expect.objectContaining({ kind: 'skip', title: '主持人选歌' }));
    // 控制指令续播后，旧曲迟到的 ended 仍应被共享边界挡住，不能重复续一批。
    const late = await s.end({ index: 0, queueOffset: 0 });
    expect(late.body).toMatchObject({ stale: true, continued: false });
    expect(s.runtime.continuePool.continuedCount).toBe(2);
  });

  it('队列放完后再配置续播池，play/toggle 衔接续播池而非重播旧队首', async () => {
    const s = setup();
    await s.end();
    expect(queueFinished(s.runtime)).toBe(true);
    await s.set({ batchSize: 1 });
    const res = await s.call('POST /api/control', { command: 'play' });
    expect(res.body).toMatchObject({ ok: true, command: 'play', continued: true, index: 1, paused: false });
    expect(s.runtime.queue[1].title).toBe('池一');
    expect(s.runtime.trackEnded).toBe(false);
    // 再次放完且池已耗尽/关闭时，toggle 保持回队首重播。
    await s.call('DELETE /api/continue-pool');
    await s.end({ index: 1 });
    const replay = await s.call('POST /api/control', { command: 'toggle' });
    expect(replay.body).toMatchObject({ ok: true, command: 'toggle', index: 0, paused: false });
    expect(replay.body.continued).toBeUndefined();
  });
});

describe('续播池持久化', () => {
  it('真实 prefs JSON 往返：元数据、曲目顺序、cursor 均保留，DELETE 不复活', async () => {
    const s = setup({ db: dbApi });
    try {
      await s.set({ batchSize: 2 });
      await s.end();
      const restarted = setup({ db: dbApi });
      expect(restarted.runtime.continuePool).toEqual(s.runtime.continuePool);
      await restarted.end();
      expect(restarted.runtime.queue[1].title).toBe('池三');
      await restarted.call('DELETE /api/continue-pool');
      expect(setup({ db: dbApi }).runtime.continuePool).toBeNull();
    } finally { dbApi.delPref(CONTINUE_POOL_KEY); }
  });

  it('损坏或非法的存储不启用续播', () => {
    for (const value of ['{', '{}', '{"tracks":[]}', '{"tracks":[{}],"cursor":0,"batchSize":5}']) {
      expect(readContinuePool({ getPref: () => value })).toBeNull();
    }
  });
});

describe('点踩剔除续播池与防首尾连放', () => {
  it('continueFromPool 循环洗牌绕回时避开刚播完的队尾同曲首尾连放', () => {
    const tail = { title: 'A', artist: 'X', kugouId: 'id-a' };
    const other = { title: 'B', artist: 'Y', kugouId: 'id-b' };
    const runtime = {
      queue: [tail],
      index: 0,
      queueOffset: 0,
      paused: true,
      trackEnded: true,
      continuePool: {
        name: '循环池',
        source: 'test',
        shuffle: true,
        loop: true,
        batchSize: 1,
        cursor: 2,
        setAt: '2026-12-29T00:00:00.000Z',
        lastContinuedAt: null,
        continuedCount: 0,
        tracks: [other, tail],
      },
    };
    // seq=[0] 会把 [other, tail] 洗成 [tail, other]，avoidImmediateRepeat 须换回 other 避免首尾连放。
    const seq = [0];
    let pos = 0;
    const ok = continueFromPool(runtime, {
      db: { setPref() {}, delPref() {} },
      random: () => seq[pos++ % seq.length],
    });
    expect(ok).toBe(true);
    expect(runtime.queue[1].kugouId).toBe('id-b');
  });

  it('removeTrackFromContinuePool 支持按 id 与歌名+歌手剔除、校正 cursor、清空置 null 并落盘', () => {
    const prefs = new Map();
    const db = {
      getPref: key => prefs.get(key) ?? null,
      setPref: (key, val) => prefs.set(key, String(val)),
      delPref: key => prefs.delete(key),
    };
    const runtime = {
      continuePool: {
        name: '测试池',
        source: 'test',
        shuffle: false,
        loop: true,
        batchSize: 2,
        cursor: 2,
        setAt: '2026-12-29T00:00:00.000Z',
        lastContinuedAt: null,
        continuedCount: 0,
        tracks: [
          { title: 'Weightless', artist: 'Marconi Union', kugouId: 'wl-1' },
          { title: 'Keep Me', artist: 'Artist A', kugouId: 'km-1' },
          { title: 'weightless', artist: 'marconi union', kugouId: 'wl-2' },
        ],
      },
    };
    const res1 = removeTrackFromContinuePool(runtime, { kugouId: 'wl-1', title: 'Weightless', artist: 'Marconi Union' }, { db });
    expect(res1.removed).toBe(2);
    expect(runtime.continuePool.tracks.map(t => t.kugouId)).toEqual(['km-1']);
    expect(runtime.continuePool.cursor).toBe(0);
    expect(readContinuePool(db).tracks.map(t => t.kugouId)).toEqual(['km-1']);

    const res2 = removeTrackFromContinuePool(runtime, { kugouId: 'km-1' }, { db });
    expect(res2.removed).toBe(1);
    expect(runtime.continuePool).toBeNull();
    expect(readContinuePool(db)).toBeNull();
  });

  it('POST /api/feedback (dislike) 与 POST /api/memory/telemetry (dislike) 自动从续播池移除并广播', async () => {
    const s = setup();
    await s.set({
      tracks: [
        { title: 'Weightless', artist: 'Marconi Union' },
        { title: 'Solari', artist: '坂本龍一' },
        { title: 'Aqua', artist: '坂本龍一' },
      ],
      batchSize: 2,
    });
    s.events.length = 0;

    const fbRes = await s.call('POST /api/feedback', {
      kind: 'dislike',
      kugouId: 'hash-Weightless',
      title: 'Weightless',
      artist: 'Marconi Union',
    });
    expect(fbRes.statusCode).toBe(200);
    expect(s.runtime.continuePool.tracks.map(t => t.title)).toEqual(['Solari', 'Aqua']);
    expect(s.events.at(-1)).toMatchObject({ type: 'continue-pool', continuePool: { size: 2 } });

    s.events.length = 0;
    const telRes = await s.call('POST /api/memory/telemetry', {
      event: 'dislike',
      kugouId: 'hash-Solari',
      title: 'Solari',
      artist: '坂本龍一',
    });
    expect(telRes.statusCode).toBe(200);
    expect(s.runtime.continuePool.tracks.map(t => t.title)).toEqual(['Aqua']);
    expect(s.events.at(-1)).toMatchObject({ type: 'continue-pool', continuePool: { size: 1 } });

    // 重复 dislike 幂等，不再重复广播
    s.events.length = 0;
    await s.call('POST /api/feedback', {
      kind: 'dislike',
      kugouId: 'hash-Solari',
      title: 'Solari',
      artist: '坂本龍一',
    });
    expect(s.events).toHaveLength(0);
  });

  it('非循环池一次移除游标前的多个版本后持久化游标归零，续播仍能接上剩余曲目 B', () => {
    const prefs = new Map();
    const db = {
      getPref: key => prefs.get(key) ?? null,
      setPref: (key, val) => prefs.set(key, String(val)),
      delPref: key => prefs.delete(key),
    };
    const runtime = {
      queue: [{ title: '尾曲', artist: 'T', kugouId: 'tail-1' }],
      index: 0,
      queueOffset: 0,
      paused: true,
      trackEnded: true,
      continuePool: {
        name: '非循环池',
        source: 'test',
        shuffle: false,
        loop: false,
        batchSize: 2,
        cursor: 2,
        setAt: '2026-12-29T00:00:00.000Z',
        lastContinuedAt: null,
        continuedCount: 0,
        tracks: [
          { title: 'Weightless', artist: 'Marconi Union', kugouId: 'x-1' },
          { title: 'Weightless', artist: 'Marconi Union', kugouId: 'x-2' },
          { title: 'B', artist: 'Artist B', kugouId: 'id-b' },
        ],
      },
    };
    const res = removeTrackFromContinuePool(runtime, {
      kugouId: 'x-2',
      title: 'Weightless',
      artist: 'Marconi Union',
    }, { db });
    expect(res.removed).toBe(2);
    expect(runtime.continuePool.tracks.map(t => t.kugouId)).toEqual(['id-b']);
    expect(runtime.continuePool.cursor).toBe(0);
    expect(res.continuePool.active).toBe(true);

    const persisted = readContinuePool(db);
    expect(persisted.tracks.map(t => t.kugouId)).toEqual(['id-b']);
    expect(persisted.cursor).toBe(0);

    const restarted = {
      queue: [{ title: '尾曲', artist: 'T', kugouId: 'tail-1' }],
      index: 0,
      queueOffset: 0,
      paused: true,
      trackEnded: true,
      continuePool: persisted,
    };
    expect(continueFromPool(restarted, { db })).toBe(true);
    expect(restarted.queue[restarted.index].kugouId).toBe('id-b');
  });

  it('循环池一次移除游标前的多个版本后游标按原下标扣减，下一首仍为 B', () => {
    const prefs = new Map();
    const db = {
      getPref: key => prefs.get(key) ?? null,
      setPref: (key, val) => prefs.set(key, String(val)),
      delPref: key => prefs.delete(key),
    };
    const runtime = {
      queue: [{ title: '尾曲', artist: 'T', kugouId: 'tail-1' }],
      index: 0,
      queueOffset: 0,
      paused: true,
      trackEnded: true,
      continuePool: {
        name: '循环池',
        source: 'test',
        shuffle: false,
        loop: true,
        batchSize: 1,
        cursor: 3,
        setAt: '2026-12-29T00:00:00.000Z',
        lastContinuedAt: null,
        continuedCount: 0,
        tracks: [
          { title: 'A', artist: 'Artist A', kugouId: 'id-a' },
          { title: 'Weightless', artist: 'Marconi Union', kugouId: 'x-1' },
          { title: 'Weightless', artist: 'Marconi Union', kugouId: 'x-2' },
          { title: 'B', artist: 'Artist B', kugouId: 'id-b' },
          { title: 'C', artist: 'Artist C', kugouId: 'id-c' },
        ],
      },
    };
    const res = removeTrackFromContinuePool(runtime, {
      kugouId: 'x-2',
      title: 'Weightless',
      artist: 'Marconi Union',
    }, { db });
    expect(res.removed).toBe(2);
    expect(runtime.continuePool.tracks.map(t => t.title)).toEqual(['A', 'B', 'C']);
    expect(runtime.continuePool.cursor).toBe(1);
    expect(continueFromPool(runtime, { db })).toBe(true);
    expect(runtime.queue[runtime.index].title).toBe('B');
  });
});

describe('空队列与活跃续播池兜底续播', () => {
  it('队尾 + 池 active + loop=true 多轮绕回必续上且重启后游标连续', async () => {
    const prefs = new Map();
    const db = {
      getPref: key => prefs.get(key) ?? null,
      setPref: (key, val) => prefs.set(key, String(val)),
      delPref: key => prefs.delete(key),
      addPlay: vi.fn(),
      addFeedback: vi.fn(() => 1),
    };
    let s = setup({ db });
    await s.set({ batchSize: 2, loop: true, tracks: [{ title: 'A' }, { title: 'B' }, { title: 'C' }] });
    for (let round = 0; round < 3; round += 1) {
      const endRes = await s.end({ index: s.runtime.queue.length - 1 });
      expect(endRes.body.continued).toBe(true);
      expect(s.runtime.paused).toBe(false);
      expect(s.runtime.trackEnded).toBe(false);
      expect(s.runtime.continuePool.continuedCount).toBe((round + 1) * 2);
      // 模拟服务端重启后从持久化继续续播
      const nextRuntime = {
        queue: structuredClone(s.runtime.queue),
        index: s.runtime.index,
        queueOffset: s.runtime.queueOffset || 0,
        paused: s.runtime.paused,
        queueSource: s.runtime.queueSource,
        trackEnded: s.runtime.trackEnded,
        continuePool: readContinuePool(db),
      };
      s = setup({ db, runtime: nextRuntime });
    }
    expect(s.runtime.continuePool.continuedCount).toBe(6);
    expect(s.runtime.continuePool.cursor).toBe(0);
    expect(s.runtime.queue[s.runtime.index].title).toBe('B');
  });

  it('队列空 + paused + 活跃续播池：state(ended)、advance、play/toggle/next 均能续上不静默停住', async () => {
    for (const trigger of ['state', 'advance', 'play', 'toggle', 'next']) {
      const runtime = {
        queue: [],
        index: 0,
        queueOffset: 0,
        paused: true,
        trackEnded: false,
        volume: 30,
        queueSource: 'bot',
        continuePool: null,
      };
      const s = setup({ runtime });
      await s.set({ batchSize: 2, loop: true, tracks: [{ title: '续1' }, { title: '续2' }] });
      let res;
      if (trigger === 'state') {
        res = await s.call('POST /api/runtime/state', { index: 0, queueOffset: 0, paused: true, ended: true, clientId: 'desktop-a' });
        expect(s.events.at(-1).origin).toBeUndefined();
      } else if (trigger === 'advance') {
        res = await s.call('POST /api/runtime/advance', { clientId: 'desktop-a' });
      } else {
        res = await s.call('POST /api/control', { command: trigger });
      }
      expect(res.statusCode).toBe(200);
      expect(res.body.continued).toBe(true);
      expect(s.runtime.queue.map(t => t.title)).toEqual(['续1', '续2']);
      expect(s.runtime.index).toBe(0);
      expect(s.runtime.paused).toBe(false);
      expect(s.runtime.trackEnded).toBe(false);
    }
  });

  it('空队列并发上报 ended（batchSize=1）只续一批，不重复塞歌', async () => {
    const runtime = {
      queue: [],
      index: 0,
      queueOffset: 0,
      paused: true,
      trackEnded: false,
      volume: 30,
      queueSource: 'bot',
      continuePool: null,
    };
    const s = setup({ runtime });
    await s.set({ batchSize: 1, loop: true, tracks: [{ title: '单1' }, { title: '单2' }] });
    const [r1, r2] = await Promise.all([
      s.call('POST /api/runtime/state', { index: 0, queueOffset: 0, paused: true, ended: true, clientId: 'desktop-a' }),
      s.call('POST /api/runtime/state', { index: 0, queueOffset: 0, paused: true, ended: true, clientId: 'desktop-a' }),
    ]);
    expect([r1.body.continued, r2.body.continued].filter(Boolean)).toHaveLength(1);
    expect([r1.body.stale, r2.body.stale].filter(Boolean)).toHaveLength(1);
    expect(s.runtime.queue).toHaveLength(1);
    expect(s.runtime.continuePool.continuedCount).toBe(1);
  });

  it('空队列且无活跃续播池时，toggle 仍安全停在队列是空的', async () => {
    const runtime = {
      queue: [],
      index: 0,
      queueOffset: 0,
      paused: true,
      trackEnded: false,
      volume: 30,
      continuePool: null,
    };
    const s = setup({ runtime });
    const res = await s.call('POST /api/control', { command: 'toggle' });
    expect(res.body).toMatchObject({ ok: true, command: 'toggle', paused: true, say: '队列是空的' });
    expect(s.runtime.queue).toHaveLength(0);
  });
});
