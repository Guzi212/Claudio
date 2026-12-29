import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MAX_CONSECUTIVE_AUTO_FAILURES,
  PREFETCH_URL_TTL_MS,
  peekCachedTrackSrc,
  planTrackFailure,
  resolveBootProgress,
  shouldFallbackSyncAfterEndReport,
  shouldFlushPendingEnd,
  shouldIgnorePendingAnonLeader,
  shouldPrefetchNextTrack,
  shouldRecoverEmptyQueueFromPool,
  shouldRecoverEndedTailOnSync,
  shouldSkipEndedPauseSync,
} from '../pwa/playback-recovery.js';

describe('播放失败恢复与队尾续播容错决策', () => {
  it('有可解析 ID 且未刷新过时先强制刷新一次直链，不消耗失败熔断计数', () => {
    expect(planTrackFailure({
      index: 3,
      queueLength: 4,
      hasResolvableId: true,
      alreadyRefreshed: false,
      continuePoolActive: true,
      consecutiveFailures: 2,
    })).toEqual({ action: 'refresh', nextFailures: 2 });
  });

  it('刷新仍失败：非队尾切下一首，队尾且续播池启用时触发队尾续播', () => {
    expect(planTrackFailure({
      index: 1,
      queueLength: 4,
      hasResolvableId: true,
      alreadyRefreshed: true,
      continuePoolActive: true,
      consecutiveFailures: 0,
    })).toEqual({ action: 'next', nextFailures: 1 });

    expect(planTrackFailure({
      index: 3,
      queueLength: 4,
      hasResolvableId: true,
      alreadyRefreshed: true,
      continuePoolActive: true,
      consecutiveFailures: 1,
    })).toEqual({ action: 'continue-end', nextFailures: 2 });
  });

  it('无续播池或手机独立模式下，队尾失败直接止步', () => {
    expect(planTrackFailure({
      index: 3,
      queueLength: 4,
      continuePoolActive: false,
      consecutiveFailures: 0,
    })).toEqual({ action: 'stop', nextFailures: 1 });

    expect(planTrackFailure({
      index: 3,
      queueLength: 4,
      continuePoolActive: true,
      standalone: true,
      consecutiveFailures: 0,
    })).toEqual({ action: 'stop', nextFailures: 1 });
  });

  it('连续自动失败达到上限后熔断，防止上游故障或循环池死循环', () => {
    expect(planTrackFailure({
      index: 0,
      queueLength: 4,
      continuePoolActive: true,
      consecutiveFailures: MAX_CONSECUTIVE_AUTO_FAILURES,
    })).toEqual({ action: 'stop', nextFailures: MAX_CONSECUTIVE_AUTO_FAILURES + 1 });

    expect(planTrackFailure({
      index: 3,
      queueLength: 4,
      continuePoolActive: true,
      consecutiveFailures: MAX_CONSECUTIVE_AUTO_FAILURES,
    })).toEqual({ action: 'stop', nextFailures: MAX_CONSECUTIVE_AUTO_FAILURES + 1 });
  });

  it('暂停态预加载报错：允许静默刷新一次直链，但禁止自动切歌或续播', () => {
    expect(planTrackFailure({
      index: 3,
      queueLength: 4,
      hasResolvableId: true,
      alreadyRefreshed: false,
      continuePoolActive: true,
      autoplay: false,
      consecutiveFailures: 0,
    })).toEqual({ action: 'refresh', nextFailures: 0 });

    expect(planTrackFailure({
      index: 1,
      queueLength: 4,
      hasResolvableId: true,
      alreadyRefreshed: true,
      continuePoolActive: true,
      autoplay: false,
      consecutiveFailures: 0,
    })).toEqual({ action: 'stop', nextFailures: 1 });

    expect(planTrackFailure({
      index: 3,
      queueLength: 4,
      hasResolvableId: true,
      alreadyRefreshed: true,
      continuePoolActive: true,
      autoplay: false,
      consecutiveFailures: 0,
    })).toEqual({ action: 'stop', nextFailures: 1 });
  });

  it('WS 漏广播回拉 syncFromServer 换到续播新曲时重置进度为 0，仅同一首保留较大进度', () => {
    // 队尾旧曲 serverProgress=180，回拉到续播新曲 currentTime=0 → 必须重置为 0
    expect(resolveBootProgress({
      prevQueueLength: 24,
      prevAbsoluteIndex: 59,
      prevTrackKey: 'id:old-last',
      nextQueueLength: 24,
      nextAbsoluteIndex: 60,
      nextTrackKey: 'id:pool-1',
      localProgress: 180,
      apiProgress: 0,
    })).toBe(0);

    // 同一首曲目重连时保留较大进度
    expect(resolveBootProgress({
      prevQueueLength: 24,
      prevAbsoluteIndex: 59,
      prevTrackKey: 'id:old-last',
      nextQueueLength: 24,
      nextAbsoluteIndex: 59,
      nextTrackKey: 'id:old-last',
      localProgress: 180,
      apiProgress: 120,
    })).toBe(180);

    expect(resolveBootProgress({
      prevQueueLength: 24,
      prevAbsoluteIndex: 59,
      prevTrackKey: 'id:old-last',
      nextQueueLength: 24,
      nextAbsoluteIndex: 59,
      nextTrackKey: 'id:old-last',
      localProgress: 120,
      apiProgress: 195,
    })).toBe(195);
  });

  it('队尾上报后按 HTTP 响应决定重试或回拉同步', () => {
    expect(shouldFallbackSyncAfterEndReport(null, { index: 3, offset: 0 })).toEqual({ retry: true, sync: false });
    expect(shouldFallbackSyncAfterEndReport({ ok: false }, { index: 3, offset: 0 })).toEqual({ retry: true, sync: false });
    // 服务端已续播且客户端尚未切到新绝对位置 → 回拉 /api/now 兜底 WS 漏广播
    expect(shouldFallbackSyncAfterEndReport(
      { ok: true, continued: true, index: 20, queueOffset: 40 },
      { index: 23, offset: 36 },
    )).toEqual({ retry: false, sync: true });
    // 客户端已通过 WS 切到新位置 → 无需重复拉
    expect(shouldFallbackSyncAfterEndReport(
      { ok: true, continued: true, index: 20, queueOffset: 40 },
      { index: 20, offset: 40 },
    )).toEqual({ retry: false, sync: false });
    // 返回 stale 且服务端已推进/换曲 → 回拉对齐
    expect(shouldFallbackSyncAfterEndReport(
      { ok: true, continued: false, stale: true, index: 20, queueOffset: 40 },
      { index: 23, offset: 36 },
    )).toEqual({ retry: false, sync: true });
    // 返回 stale 但服务端仍停在同一队尾位置（瞬态拒绝）→ 重试而非丢弃
    expect(shouldFallbackSyncAfterEndReport(
      { ok: true, continued: false, stale: true, index: 23, queueOffset: 36 },
      { index: 23, offset: 36 },
      { continuePoolActive: true },
    )).toEqual({ retry: true, sync: false });
    // 无续播池正常结束 → 不重试也不回拉
    expect(shouldFallbackSyncAfterEndReport(
      { ok: true, continued: false, stale: false, index: 3, queueOffset: 0 },
      { index: 3, offset: 0 },
    )).toEqual({ retry: false, sync: false });
  });

  it('WS 重连后仅在服务端仍停在同一队尾曲目时补报未送达的结束事件', () => {
    const pending = { absoluteIndex: 59, trackKey: 'id:hash-last' };
    expect(shouldFlushPendingEnd(pending, {
      queue: [{ kugouId: 'hash-prev' }, { kugouId: 'hash-last' }],
      index: 1,
      queueOffset: 58,
    })).toBe(true);
    // 服务端已经推进到新批次 → 不补报
    expect(shouldFlushPendingEnd(pending, {
      queue: [{ kugouId: 'hash-last' }, { kugouId: 'hash-next' }],
      index: 1,
      queueOffset: 59,
    })).toBe(false);
    // 服务端还没到队尾 → 不补报
    expect(shouldFlushPendingEnd(pending, {
      queue: [{ kugouId: 'hash-last' }, { kugouId: 'hash-next' }],
      index: 0,
      queueOffset: 59,
    })).toBe(false);
  });
});

describe('player.js 续播恢复与多源懒解析接线检查', () => {
  const playerJs = fs.readFileSync('./pwa/views/player.js', 'utf8');

  it('error 与取链失败接入 handleTrackFailure，按期望播放态恢复并在 playing 时清零计数', () => {
    expect(playerJs).toContain("from '../playback-recovery.js'");
    expect(playerJs).toContain("autoplay: desiredAutoplay");
    expect(playerJs).toContain("startAt: desiredStartAt");
    expect(playerJs).toContain("audio.addEventListener('playing'");
    expect(playerJs).toContain('resetAutoFailureGuard({ clearRefreshed: true })');
  });

  it('懒解析期间旧曲迟到的 ended / error / pause(ended) 由 audioBoundToken 拦截，且按稳定 ID 生成刷新 token', () => {
    expect(playerJs).toContain('audioBoundToken = currentAudioToken()');
    expect(playerJs).toContain('if (!isAudioBoundToCurrentTrack()) return;');
    expect(playerJs).toContain('if (isAudioBoundToCurrentTrack()) reportQueueEnd();');
    expect(playerJs).toContain('trackResolvableId(t) || trackKey(t)');
  });

  it('重连补报 pendingEndReport 后不回落重播旧队尾曲，并按 resolveBootProgress 合并进度', () => {
    expect(playerJs).toContain('serverProgress = resolveBootProgress(');
    expect(playerJs).toMatch(/shouldFlushPendingEnd\(pendingEndReport, data, trackKey\)\)[\s\S]{0,180}if \(!continued\) updatePlayButtons\(false\);\s*return;/);
  });

  it('懒解析透传 track.provider，避免非酷狗曲目走错接口', () => {
    expect(playerJs).toMatch(/resolveTrackUrl\(trackResolvableId\(track\),\s*'',\s*\{\s*provider:\s*String\(track\.provider \|\| ''\)\.trim\(\)/);
  });

  it('ended、pause(audio.ended) 与重连 bootCurrent 统一走 reportQueueEnd', () => {
    expect(playerJs).toContain('await reportQueueEnd()');
    expect(playerJs).toContain('shouldFlushPendingEnd(pendingEndReport, data, trackKey)');
    expect(playerJs).toContain('if (audio.ended && state.queue.length && state.index >= state.queue.length - 1)');
  });

  it('移动端切歌同步快路径与下一首预取：命中缓存时不经 await 直接切 src + play()，队内 ended-pause 不误翻暂停', () => {
    const playStart = playerJs.indexOf('async function playIndex(');
    const fastPathPos = playerJs.indexOf('peekCachedTrackSrc(t, { compact })', playStart);
    const awaitResolvePos = playerJs.indexOf('const src = await resolveAudioSrc', playStart);
    expect(fastPathPos).toBeGreaterThan(playStart);
    expect(fastPathPos).toBeLessThan(awaitResolvePos);
    expect(playerJs).toContain('function prefetchNextTrack()');
    expect(playerJs).toContain('prefetchInFlight');
    expect(playerJs).toContain('shouldSkipEndedPauseSync({ audioEnded: audio.ended, index: state.index, queueLength: state.queue.length })');
    expect(playerJs).toContain("document.addEventListener('visibilitychange'");
  });
});

describe('移动端连播预取缓存与队内自然结束判定', () => {
  it('peekCachedTrackSrc 按 compact/普通模式区分缓存并在超过 TTL 后失效', () => {
    const now = 1_700_000_000_000;
    const flacTrack = {
      kugouId: 'H1',
      audioUrl: '/api/proxy?u=flac',
      audioQuality: 'flac',
      _remoteAudioUrl: '/api/proxy?u=128mp3',
      _remoteAudioQuality: '128',
      _remoteAudioFetchedAt: now - 60_000,
    };
    expect(peekCachedTrackSrc(flacTrack, { compact: true, now })).toEqual({
      url: '/api/proxy?u=128mp3',
      quality: '128',
    });
    expect(peekCachedTrackSrc(flacTrack, { compact: false, now })).toEqual({
      url: '/api/proxy?u=flac',
      quality: 'flac',
    });
    expect(peekCachedTrackSrc(flacTrack, { compact: true, now: now + PREFETCH_URL_TTL_MS })).toBeNull();
    expect(peekCachedTrackSrc({ kugouId: 'H2', audioUrl: '/api/proxy?u=flac' }, { compact: true, now })).toBeNull();
  });

  it('shouldPrefetchNextTrack 仅对非 follower 且缺少有效缓存的下一首可解析曲目返回 true', () => {
    const now = 1_700_000_000_000;
    const nextFlac = { title: '下一首', kugouId: 'H2', audioUrl: '/api/proxy?u=flac', audioQuality: 'flac' };
    expect(shouldPrefetchNextTrack({
      index: 0,
      queueLength: 2,
      isFollower: false,
      nextTrack: nextFlac,
      compact: true,
      now,
    })).toBe(true);
    expect(shouldPrefetchNextTrack({
      index: 0,
      queueLength: 2,
      isFollower: true,
      nextTrack: nextFlac,
      compact: true,
      now,
    })).toBe(false);
    expect(shouldPrefetchNextTrack({
      index: 1,
      queueLength: 2,
      isFollower: false,
      nextTrack: nextFlac,
      compact: true,
      now,
    })).toBe(false);
    expect(shouldPrefetchNextTrack({
      index: 0,
      queueLength: 2,
      isFollower: false,
      nextTrack: { ...nextFlac, _remoteAudioUrl: '/api/proxy?u=128', _remoteAudioFetchedAt: now - 10_000 },
      compact: true,
      now,
    })).toBe(false);
    expect(shouldPrefetchNextTrack({
      index: 0,
      queueLength: 2,
      isFollower: false,
      nextTrack: { title: 'TTS', isTts: true, audioUrl: '/tts/a.mp3' },
      compact: false,
      now,
    })).toBe(false);
  });

  it('shouldSkipEndedPauseSync 仅跳过队内自然结束的 pause，不跳过队尾或手动暂停', () => {
    expect(shouldSkipEndedPauseSync({ audioEnded: true, index: 0, queueLength: 3 })).toBe(true);
    expect(shouldSkipEndedPauseSync({ audioEnded: true, index: 1, queueLength: 3 })).toBe(true);
    expect(shouldSkipEndedPauseSync({ audioEnded: true, index: 2, queueLength: 3 })).toBe(false);
    expect(shouldSkipEndedPauseSync({ audioEnded: false, index: 0, queueLength: 3 })).toBe(false);
    expect(shouldSkipEndedPauseSync({ audioEnded: true, index: 0, queueLength: 0 })).toBe(false);
  });

  it('peekCachedTrackSrc 对超过 TTL 的预解析 queuedAt 直链返回 null，未过期或缺省仍命中', () => {
    const now = 1_700_000_000_000;
    const staleQueuedAt = new Date(now - PREFETCH_URL_TTL_MS - 1000).toISOString();
    const freshQueuedAt = new Date(now - 60_000).toISOString();
    expect(peekCachedTrackSrc({
      kugouId: 'H-STALE',
      audioUrl: '/api/proxy?u=old',
      audioQuality: 'flac',
      queuedAt: staleQueuedAt,
    }, { compact: false, now })).toBeNull();
    expect(peekCachedTrackSrc({
      kugouId: 'H-FRESH',
      audioUrl: '/api/proxy?u=fresh',
      audioQuality: 'flac',
      queuedAt: freshQueuedAt,
    }, { compact: false, now })).toEqual({ url: '/api/proxy?u=fresh', quality: 'flac' });
    expect(peekCachedTrackSrc({
      kugouId: 'H-NO-TS',
      audioUrl: '/api/proxy?u=ok',
      audioQuality: 'flac',
    }, { compact: false, now })).toEqual({ url: '/api/proxy?u=ok', quality: 'flac' });
  });

  it('shouldIgnorePendingAnonLeader 仅在等待 identify 确认期间忽略 anon-* 占位身份', () => {
    expect(shouldIgnorePendingAnonLeader({ clientId: 'anon-1', kind: 'pwa' }, { awaitingIdentify: true })).toBe(true);
    expect(shouldIgnorePendingAnonLeader({ clientId: 'anon-42', kind: 'pwa' }, { awaitingIdentify: false })).toBe(false);
    expect(shouldIgnorePendingAnonLeader({ clientId: 'desktop-abc', kind: 'electron' }, { awaitingIdentify: true })).toBe(false);
    expect(shouldIgnorePendingAnonLeader(null, { awaitingIdentify: true })).toBe(false);
  });

  it('shouldRecoverEndedTailOnSync 仅在桌面 leader 停于已播完队尾且续播池活跃时返回 true', () => {
    const remote = {
      queue: [{ kugouId: 'h1' }, { kugouId: 'h2' }],
      index: 1,
      queueOffset: 8,
    };
    expect(shouldRecoverEndedTailOnSync({
      standalone: false,
      isFollower: false,
      continuePoolActive: true,
      audioEnded: true,
      audioBound: true,
      prevAbsoluteIndex: 9,
      prevTrackKey: 'id:h2',
      remote,
    })).toBe(true);
    expect(shouldRecoverEndedTailOnSync({
      standalone: false,
      isFollower: true,
      continuePoolActive: true,
      audioEnded: true,
      audioBound: true,
      prevAbsoluteIndex: 9,
      prevTrackKey: 'id:h2',
      remote,
    })).toBe(false);
    expect(shouldRecoverEndedTailOnSync({
      standalone: true,
      isFollower: false,
      continuePoolActive: true,
      audioEnded: true,
      audioBound: true,
      prevAbsoluteIndex: 9,
      prevTrackKey: 'id:h2',
      remote,
    })).toBe(false);
    expect(shouldRecoverEndedTailOnSync({
      standalone: false,
      isFollower: false,
      continuePoolActive: true,
      audioEnded: true,
      audioBound: true,
      prevAbsoluteIndex: 8,
      prevTrackKey: 'id:h2',
      remote,
    })).toBe(false);
    expect(shouldRecoverEndedTailOnSync({
      standalone: false,
      isFollower: false,
      continuePoolActive: true,
      audioEnded: false,
      audioBound: true,
      prevAbsoluteIndex: 9,
      prevTrackKey: 'id:h2',
      remote,
    })).toBe(false);
  });

  it('shouldRecoverEmptyQueueFromPool 仅在桌面 leader 原本活跃播放且远端变空、续播池活跃时返回 true', () => {
    expect(shouldRecoverEmptyQueueFromPool({
      standalone: false,
      isFollower: false,
      continuePoolActive: true,
      remoteQueueLength: 0,
      hadActivePlayback: true,
    })).toBe(true);
    expect(shouldRecoverEmptyQueueFromPool({
      standalone: true,
      isFollower: false,
      continuePoolActive: true,
      remoteQueueLength: 0,
      hadActivePlayback: true,
    })).toBe(false);
    expect(shouldRecoverEmptyQueueFromPool({
      standalone: false,
      isFollower: true,
      continuePoolActive: true,
      remoteQueueLength: 0,
      hadActivePlayback: true,
    })).toBe(false);
    expect(shouldRecoverEmptyQueueFromPool({
      standalone: false,
      isFollower: false,
      continuePoolActive: false,
      remoteQueueLength: 0,
      hadActivePlayback: true,
    })).toBe(false);
    expect(shouldRecoverEmptyQueueFromPool({
      standalone: false,
      isFollower: false,
      continuePoolActive: true,
      remoteQueueLength: 1,
      hadActivePlayback: true,
    })).toBe(false);
    expect(shouldRecoverEmptyQueueFromPool({
      standalone: false,
      isFollower: false,
      continuePoolActive: true,
      remoteQueueLength: 0,
      hadActivePlayback: false,
    })).toBe(false);
  });

  it('player.js 与 app.js 接入 WS 占位身份防护、请求复用、超时与队尾延后暂停', () => {
    const playerJs = fs.readFileSync('./pwa/views/player.js', 'utf8');
    const appJs = fs.readFileSync('./pwa/app.js', 'utf8');
    expect(appJs).toContain('applyLeader(evt.leader, { awaitingIdentify })');
    expect(appJs).toContain('sendIdentify(socket)');
    expect(playerJs).toContain('activeEndReportPromise');
    expect(playerJs).toContain('activeEmptyRecoverPromise');
    expect(playerJs).toContain('shouldIgnorePendingAnonLeader(leader, { awaitingIdentify })');
    expect(playerJs).toContain('shouldRecoverEndedTailOnSync({');
    expect(playerJs).toContain('shouldRecoverEmptyQueueFromPool({');
    expect(playerJs).toContain('recoverEmptyQueueFromPool');
    expect(playerJs).toContain('triggerServerControlContinue');
    expect(playerJs).toContain('deferTailPause');
    expect(playerJs).toContain('new AbortController()');
  });
});
