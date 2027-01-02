// 播放异常恢复、切歌预取与队尾续播容错决策（纯函数，便于单测）。

export const MAX_CONSECUTIVE_AUTO_FAILURES = 3;
export const PREFETCH_URL_TTL_MS = 30 * 60 * 1000;

export function trackKey(track) {
  if (!track || typeof track !== 'object') return '';
  if (track.kugouId) return `id:${track.kugouId}`;
  if (track.audioUrl) return `url:${track.audioUrl}`;
  return `t:${track.title || ''}\0${track.artist || ''}`;
}

export function trackResolvableId(track) {
  if (!track || typeof track !== 'object' || track.isTts) return '';
  return String(track.kugouId || track.id || '').trim();
}

// 同步读取轨道已缓存且未过期的可播直链，供 ended/手势快路径直接换 src + play()，
// 避免在移动端锁屏/后台切歌时因 await fetch() 触发系统挂起或拦截自动播放。
export function peekCachedTrackSrc(track, {
  compact = false,
  now = Date.now(),
  ttlMs = PREFETCH_URL_TTL_MS,
} = {}) {
  if (!track || typeof track !== 'object') return null;
  if (compact) {
    const url = typeof track._remoteAudioUrl === 'string' ? track._remoteAudioUrl.trim() : '';
    if (!url) return null;
    const fetchedAt = Number(track._remoteAudioFetchedAt);
    if (Number.isFinite(fetchedAt) && now - fetchedAt > ttlMs) return null;
    return { url, quality: track._remoteAudioQuality || null };
  }
  const url = typeof track.audioUrl === 'string' ? track.audioUrl.trim() : '';
  if (!url) return null;
  let fetchedAt = Number.isFinite(Number(track._audioFetchedAt)) ? Number(track._audioFetchedAt) : NaN;
  if (!Number.isFinite(fetchedAt) && trackResolvableId(track) && typeof track.queuedAt === 'string' && track.queuedAt.trim()) {
    const parsed = Date.parse(track.queuedAt);
    if (Number.isFinite(parsed)) fetchedAt = parsed;
  }
  if (Number.isFinite(fetchedAt) && now - fetchedAt > ttlMs) return null;
  return { url, quality: track.audioQuality || null };
}

// 是否应在当前曲目播放期间提前解析下一首直链：
// 仅对非 follower、存在下一首可解析非 TTS 曲目、且当前尚未缓存有效直链时触发。
export function shouldPrefetchNextTrack({
  index = 0,
  queueLength = 0,
  isFollower = false,
  nextTrack = null,
  compact = false,
  now = Date.now(),
  ttlMs = PREFETCH_URL_TTL_MS,
} = {}) {
  if (isFollower) return false;
  if (!Number.isInteger(index) || index < 0 || index + 1 >= queueLength) return false;
  if (!nextTrack || nextTrack.isTts) return false;
  if (!trackResolvableId(nextTrack)) return false;
  return peekCachedTrackSrc(nextTrack, { compact, now, ttlMs }) === null;
}

// 队内自然播完时浏览器会先于 ended 派发 pause(ended=true)。
// 若队列后面还有下一首，不应在 pause 回调里把播放器标成暂停或上报服务端暂停。
export function shouldSkipEndedPauseSync({ audioEnded = false, index = 0, queueLength = 0 } = {}) {
  return Boolean(audioEnded && queueLength > 0 && index >= 0 && index < queueLength - 1);
}

// 手机独立端队列循环起点：跳过主持人 TTS 串场，回到第一首真实歌曲；若队列里全是 TTS 或为空则返回 -1。
export function findLoopStartIndex(queue) {
  if (!Array.isArray(queue) || !queue.length) return -1;
  for (let i = 0; i < queue.length; i += 1) {
    const track = queue[i];
    if (track && !track.isTts) return i;
  }
  return -1;
}

// 手机独立端续播前裁剪过旧已播历史，避免长时间连续播放导致本地内存队列无限增长。
export function trimStandaloneQueue(queue, keep = 20) {
  const list = Array.isArray(queue) ? queue : [];
  const limit = Number.isInteger(keep) && keep >= 0 ? keep : 20;
  const removed = Math.max(0, list.length - limit);
  return {
    queue: removed > 0 ? list.slice(removed) : [...list],
    removed,
  };
}

// 收集当前独立队列中已存在曲目的去重标识，传给服务端 /api/runtime/continue 避免重复拉取。
export function collectExcludeTrackIds(queue, max = 200) {
  if (!Array.isArray(queue) || !queue.length) return [];
  const limit = Number.isInteger(max) && max > 0 ? max : 200;
  const seen = new Set();
  const ids = [];
  for (let i = queue.length - 1; i >= 0 && ids.length < limit; i -= 1) {
    const track = queue[i];
    if (!track || track.isTts) continue;
    const rawId = trackResolvableId(track);
    const key = rawId || trackKey(track);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    ids.push(key);
  }
  return ids.reverse();
}

// 解析 loop / auto-continue 开关控制值（支持布尔、on/off、toggle 或缺省反转）。
export function parseToggleControlValue(value, current = true) {
  if (value == null || value === '' || value === 'toggle') return !Boolean(current);
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (s === 'toggle') return !Boolean(current);
  if (s === '1' || s === 'true' || s === 'on' || s === 'yes') return true;
  if (s === '0' || s === 'false' || s === 'off' || s === 'no') return false;
  return null;
}

// 单曲加载/取链失败时的恢复策略：
// 1. 尚有可解析 ID 且本轮未刷新过 → 先强刷一次直链（解决暂停过久/跨天直链过期）；
// 2. 非自动播放（例如暂停态预加载触发 error）→ 禁止自动切歌或续播，保持暂停并提示；
// 3. 连续自动失败达到上限 → 熔断止损，避免断网或上游故障时无限循环；
// 4. 非队尾 → 跳下一首；
// 5. 队尾且续播启用（桌面续播池启用，或手机独立端启用了自动续播/列表循环）→ 触发队尾续播；否则停下提示。
export function planTrackFailure({
  index = 0,
  queueLength = 0,
  hasResolvableId = false,
  alreadyRefreshed = false,
  continuePoolActive = false,
  standalone = false,
  standaloneContinueEnabled = false,
  autoplay = true,
  consecutiveFailures = 0,
} = {}) {
  const failures = Number.isFinite(consecutiveFailures) && consecutiveFailures >= 0
    ? Math.trunc(consecutiveFailures)
    : 0;
  if (hasResolvableId && !alreadyRefreshed) {
    return { action: 'refresh', nextFailures: failures };
  }
  const nextFailures = failures + 1;
  if (!autoplay) {
    return { action: 'stop', nextFailures };
  }
  if (failures >= MAX_CONSECUTIVE_AUTO_FAILURES) {
    return { action: 'stop', nextFailures };
  }
  if (queueLength > 0 && index < queueLength - 1) {
    return { action: 'next', nextFailures };
  }
  if (queueLength > 0 && ((!standalone && continuePoolActive) || (standalone && standaloneContinueEnabled))) {
    return { action: 'continue-end', nextFailures };
  }
  return { action: 'stop', nextFailures };
}

// bootCurrent / syncFromServer 合并服务端进度：
// 换曲或绝对位置变化时直接采用服务端新曲进度（例如续播新曲的 0），避免把旧曲进度带到新歌；
// 仅在同一首曲目未变时保留较大的进度值。
export function resolveBootProgress({
  prevQueueLength = 0,
  prevAbsoluteIndex = -1,
  prevTrackKey = '',
  nextQueueLength = 0,
  nextAbsoluteIndex = -1,
  nextTrackKey = '',
  localProgress = 0,
  apiProgress = 0,
} = {}) {
  const safeApi = Number.isFinite(apiProgress) && apiProgress > 0 ? apiProgress : 0;
  const safeLocal = Number.isFinite(localProgress) && localProgress > 0 ? localProgress : 0;
  const sameTrack = prevQueueLength > 0
    && nextQueueLength > 0
    && prevAbsoluteIndex === nextAbsoluteIndex
    && Boolean(prevTrackKey)
    && prevTrackKey === nextTrackKey;
  if (!sameTrack) return safeApi;
  return safeApi > safeLocal ? safeApi : safeLocal;
}

// 队尾上报 /api/runtime/state 后的客户端兜底决策：
// - 网络失败/无响应 → 重试；
// - 服务端已续播但本端尚未切到新位置 → 回拉 /api/now（兜底 WS 瞬断漏广播）；
// - 返回 stale 且服务端仍停在同一绝对位置 → 视为瞬态拒绝并重试；
// - 返回 stale 且服务端已推进/换曲 → 回拉 /api/now 对齐服务端状态。
export function shouldFallbackSyncAfterEndReport(response, localPos = {}, { continuePoolActive = false } = {}) {
  void continuePoolActive;
  if (!response || response.ok === false) {
    return { retry: true, sync: false };
  }
  const localIndex = Number.isFinite(localPos.index) ? localPos.index : 0;
  const localOffset = Number.isFinite(localPos.offset) ? localPos.offset : 0;
  const localAbs = localIndex + localOffset;
  if (response.continued === true) {
    const targetIndex = Number.isFinite(response.index) ? response.index : 0;
    const targetOffset = Number.isFinite(response.queueOffset) ? response.queueOffset : 0;
    return { retry: false, sync: localAbs !== targetIndex + targetOffset };
  }
  if (response.stale === true) {
    const targetIndex = Number.isFinite(response.index) ? response.index : 0;
    const targetOffset = Number.isFinite(response.queueOffset) ? response.queueOffset : 0;
    if (localAbs === targetIndex + targetOffset) {
      return { retry: true, sync: false };
    }
    return { retry: false, sync: true };
  }
  return { retry: false, sync: false };
}

// WS 刚连上尚未收到本次 identify 后的权威 leader 广播前，忽略服务端占位 anon-* 身份，
// 避免桌面端重连瞬间误判为 follower 而静音暂停并丢弃队尾续播。
export function shouldIgnorePendingAnonLeader(leader, { awaitingIdentify = false } = {}) {
  if (!awaitingIdentify || !leader || typeof leader !== 'object') return false;
  return /^anon-\d+$/.test(String(leader.clientId || ''));
}

// 重连回拉 /api/now 时若无 pendingEndReport，但本地桌面端 <audio> 已自然结束在同一个队尾曲目上且续播池活跃，
// 主动补报队尾结束以触发续播。
export function shouldRecoverEndedTailOnSync({
  standalone = false,
  isFollower = false,
  continuePoolActive = false,
  audioEnded = false,
  audioBound = false,
  prevAbsoluteIndex = -1,
  prevTrackKey = '',
  remote = null,
} = {}, trackKeyFn = trackKey) {
  if (standalone || isFollower || !continuePoolActive || !audioEnded || !audioBound) return false;
  if (!prevTrackKey || !remote || !Array.isArray(remote.queue) || !remote.queue.length) return false;
  const rawIdx = Number.isFinite(remote.index) ? remote.index : 0;
  const remoteIdx = Math.max(0, Math.min(rawIdx, remote.queue.length - 1));
  if (remoteIdx !== remote.queue.length - 1) return false;
  const remoteAbs = remoteIdx + (remote.queueOffset || 0);
  if (remoteAbs !== prevAbsoluteIndex) return false;
  const key = trackKeyFn(remote.queue[remoteIdx]);
  return Boolean(key) && key === prevTrackKey;
}

// 服务端异常重启等导致远端返回空队列时，若本机桌面端原本正在活跃播放且续播池启用，
// 不应直接静音清空停死在 queue=[] + paused=true，而是主动触发服务端从续播池恢复。
export function shouldRecoverEmptyQueueFromPool({
  standalone = false,
  isFollower = false,
  continuePoolActive = false,
  remoteQueueLength = 0,
  hadActivePlayback = false,
} = {}) {
  return Boolean(
    !standalone
    && !isFollower
    && continuePoolActive
    && remoteQueueLength === 0
    && hadActivePlayback,
  );
}

// WS 重连后核对是否有未送达的队尾结束上报：服务端仍停在同一首队尾曲目时补报一次。
export function shouldFlushPendingEnd(pending, remote, trackKeyFn = trackKey) {
  if (!pending || !remote || !Array.isArray(remote.queue) || !remote.queue.length) return false;
  const idx = Number.isFinite(remote.index) ? remote.index : 0;
  if (idx < remote.queue.length - 1) return false;
  const abs = idx + (remote.queueOffset || 0);
  if (abs !== pending.absoluteIndex) return false;
  const key = trackKeyFn(remote.queue[idx]);
  return Boolean(key) && key === pending.trackKey;
}
