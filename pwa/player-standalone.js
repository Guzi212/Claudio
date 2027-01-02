// 手机独立端专属/全局续播池隔离同步、队尾预取与本地列表循环状态机。
import {
  collectExcludeTrackIds,
  findLoopStartIndex,
  peekCachedTrackSrc,
  trimStandaloneQueue,
  trackKey,
  trackResolvableId,
} from './playback-recovery.js';
import { getClientId } from './client-id.js';

export function continuePoolDefSignature(pool) {
  if (!pool) return 'null';
  return [
    pool.setAt || '',
    pool.size ?? pool.tracks?.length ?? 0,
    pool.loop ? '1' : '0',
    pool.shuffle ? '1' : '0',
    pool.name || '',
  ].join('|');
}

export function createStandaloneController({
  state,
  getAudio,
  rememberQueueMeta,
  renderQueuePanel,
  needsRemoteCompactAudio,
  resolveAudioSrc,
  prefetchNextTrack,
  playIndex,
}) {
  let standaloneQueueGeneration = 0;
  let standaloneContinueInFlight = null;
  let standaloneEndPrefetch = null;
  let lastGlobalContinuePool = null;
  let lastGlobalContinuePoolDefSig = '';
  let lastDedicatedContinuePool = null;
  let lastDedicatedContinuePoolDefSig = '';
  let activeStandaloneContinuePoolScope = 'global';

  function bumpGeneration() {
    standaloneQueueGeneration += 1;
    standaloneEndPrefetch = null;
  }

  function clearStandaloneEndPrefetch() {
    standaloneEndPrefetch = null;
  }

  function recordGlobalContinuePool(pool) {
    lastGlobalContinuePool = pool;
    lastGlobalContinuePoolDefSig = continuePoolDefSignature(pool);
  }

  function effectiveBootPool(dataPool) {
    return activeStandaloneContinuePoolScope === 'client' ? lastDedicatedContinuePool : dataPool;
  }

  function canStandaloneContinueAtEnd() {
    if (!state.standalone || state.isFollower || !state.queue.length) return false;
    if (state.standaloneAutoContinue) return true;
    return Boolean(state.standaloneLoop && findLoopStartIndex(state.queue) >= 0);
  }

  function currentStandaloneEndKey() {
    if (!state.standalone || state.isFollower || !state.queue.length) return '';
    if (state.index < state.queue.length - 1) return '';
    const cur = state.queue[state.index];
    return `${standaloneQueueGeneration}:${state.index}:${state.queue.length}:${trackKey(cur)}`;
  }

  function syncStandaloneContinuePoolFromResponse(data) {
    if (!data || !('continuePool' in data)) {
      if (data?.poolScope === 'client') activeStandaloneContinuePoolScope = 'client';
      else if (data?.poolScope === 'global' || data?.poolScope === 'none') {
        activeStandaloneContinuePoolScope = 'global';
        lastDedicatedContinuePool = null;
        lastDedicatedContinuePoolDefSig = '';
      }
      return activeStandaloneContinuePoolScope;
    }
    const pool = data.continuePool;
    const sig = continuePoolDefSignature(pool);
    if (data.poolScope === 'client') {
      activeStandaloneContinuePoolScope = 'client';
      lastDedicatedContinuePool = pool;
      lastDedicatedContinuePoolDefSig = sig;
      rememberQueueMeta({ continuePool: pool });
      return 'client';
    }
    if (data.poolScope === 'global' || data.poolScope === 'none') {
      activeStandaloneContinuePoolScope = 'global';
      lastDedicatedContinuePool = null;
      lastDedicatedContinuePoolDefSig = '';
      lastGlobalContinuePool = pool;
      lastGlobalContinuePoolDefSig = sig;
      rememberQueueMeta({ continuePool: pool });
      return 'global';
    }
    if (activeStandaloneContinuePoolScope === 'client') {
      lastDedicatedContinuePool = pool;
      lastDedicatedContinuePoolDefSig = sig;
    } else {
      lastGlobalContinuePool = pool;
      lastGlobalContinuePoolDefSig = sig;
    }
    rememberQueueMeta({ continuePool: pool });
    return activeStandaloneContinuePoolScope;
  }

  function handleStandaloneRuntimePool(runtime, { isTargeted = false } = {}) {
    if (!('continuePool' in runtime)) return;
    const audio = getAudio();
    const refreshIfPlaying = shouldRefresh => {
      if (shouldRefresh) clearStandaloneEndPrefetch();
      if (state.queue.length) {
        renderQueuePanel();
        if (shouldRefresh && audio && !audio.paused && !audio.ended) prefetchNextTrack();
      }
    };

    if (isTargeted) {
      if (runtime.continuePool) {
        const nextSig = continuePoolDefSignature(runtime.continuePool);
        const changed = activeStandaloneContinuePoolScope !== 'client'
          || nextSig !== lastDedicatedContinuePoolDefSig
          || Boolean(standaloneEndPrefetch && standaloneEndPrefetch.poolScope !== 'client');
        activeStandaloneContinuePoolScope = 'client';
        lastDedicatedContinuePool = runtime.continuePool;
        lastDedicatedContinuePoolDefSig = nextSig;
        rememberQueueMeta({ continuePool: runtime.continuePool });
        refreshIfPlaying(changed);
      } else {
        const hadDedicated = activeStandaloneContinuePoolScope === 'client'
          || lastDedicatedContinuePool !== null
          || lastDedicatedContinuePoolDefSig !== ''
          || standaloneEndPrefetch?.poolScope === 'client';
        activeStandaloneContinuePoolScope = 'global';
        lastDedicatedContinuePool = null;
        lastDedicatedContinuePoolDefSig = '';
        rememberQueueMeta({ continuePool: lastGlobalContinuePool });
        refreshIfPlaying(hadDedicated);
      }
      return;
    }

    const nextSig = continuePoolDefSignature(runtime.continuePool);
    const globalChanged = lastGlobalContinuePoolDefSig
      ? nextSig !== lastGlobalContinuePoolDefSig
      : Boolean(runtime.continuePool);
    lastGlobalContinuePool = runtime.continuePool;
    lastGlobalContinuePoolDefSig = nextSig;
    const usingDedicated = activeStandaloneContinuePoolScope === 'client'
      || standaloneEndPrefetch?.poolScope === 'client';
    if (!usingDedicated) {
      rememberQueueMeta({ continuePool: runtime.continuePool });
      refreshIfPlaying(globalChanged);
    }
  }

  function prefetchStandaloneLoopTarget() {
    if (!state.standaloneLoop || state.queue.length <= 1) return;
    const loopIdx = findLoopStartIndex(state.queue);
    if (loopIdx < 0 || loopIdx === state.index) return;
    const target = state.queue[loopIdx];
    if (!target || target.isTts) return;
    const compact = needsRemoteCompactAudio(target);
    if (peekCachedTrackSrc(target, { compact }) === null && trackResolvableId(target)) {
      resolveAudioSrc(target).catch(() => {});
    }
  }

  function prefetchStandaloneQueueEnd() {
    const key = currentStandaloneEndKey();
    if (!key) return;
    if (!state.standaloneAutoContinue) {
      prefetchStandaloneLoopTarget();
      return;
    }
    if (standaloneEndPrefetch && standaloneEndPrefetch.key === key) {
      if (standaloneEndPrefetch.status === 'empty') {
        prefetchStandaloneLoopTarget();
      } else if (standaloneEndPrefetch.status === 'ready' && standaloneEndPrefetch.tracks[0]) {
        const first = standaloneEndPrefetch.tracks[0];
        const compact = needsRemoteCompactAudio(first);
        if (peekCachedTrackSrc(first, { compact }) === null && trackResolvableId(first)) {
          resolveAudioSrc(first).catch(() => {});
        }
      }
      return;
    }

    const startTrack = state.queue[state.index];
    const entry = {
      key,
      status: 'loading',
      poolScope: activeStandaloneContinuePoolScope,
      tracks: [],
      continuePool: undefined,
      promise: null,
    };
    standaloneEndPrefetch = entry;

    entry.promise = (async () => {
      let data = null;
      try {
        const res = await fetch('/api/runtime/continue', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId: getClientId(),
            excludeIds: collectExcludeTrackIds(state.queue),
            currentTrackId: trackResolvableId(startTrack) || trackKey(startTrack),
          }),
        });
        if (res.ok) data = await res.json().catch(() => null);
      } catch {
        data = null;
      }

      if (standaloneEndPrefetch !== entry || currentStandaloneEndKey() !== key) return;
      entry.poolScope = syncStandaloneContinuePoolFromResponse(data);
      if (data && 'continuePool' in data) {
        entry.continuePool = data.continuePool;
        renderQueuePanel();
      }
      const incoming = data?.ok && data?.continued && Array.isArray(data.tracks)
        ? data.tracks.filter(t => t && t.title)
        : [];
      if (incoming.length) {
        entry.status = 'ready';
        entry.tracks = incoming;
        const first = incoming[0];
        const compact = needsRemoteCompactAudio(first);
        if (peekCachedTrackSrc(first, { compact }) === null && trackResolvableId(first)) {
          await resolveAudioSrc(first).catch(() => null);
        }
        return;
      }
      entry.status = 'empty';
      prefetchStandaloneLoopTarget();
    })();
  }

  function applyStandaloneContinueBatch(incoming, { outcomeHint = 'switch' } = {}) {
    const trimmed = trimStandaloneQueue(state.queue, 20);
    const nextIndex = trimmed.queue.length;
    state.queue = [...trimmed.queue, ...incoming];
    state.offset += trimmed.removed;
    clearStandaloneEndPrefetch();
    renderQueuePanel();
    return playIndex(nextIndex, { autoplay: true, restart: false, outcomeHint });
  }

  function playStandaloneLoopFallback({ reason = 'ended', outcomeHint = 'switch' } = {}) {
    if (!state.standaloneLoop) return null;
    const loopIdx = findLoopStartIndex(state.queue);
    if (loopIdx < 0) return null;
    if (reason === 'error' && loopIdx === state.index) return null;
    clearStandaloneEndPrefetch();
    return playIndex(loopIdx, { autoplay: true, restart: true, outcomeHint });
  }

  async function continueStandaloneQueue({ reason = 'ended', outcomeHint = 'switch' } = {}) {
    if (!state.standalone || state.isFollower || !state.queue.length) return false;
    if (standaloneContinueInFlight) return standaloneContinueInFlight;

    const generation = standaloneQueueGeneration;
    const startIndex = state.index;
    const startQueueLen = state.queue.length;
    const startTrack = state.queue[startIndex];
    const startTrackKey = trackKey(startTrack);
    const endKey = currentStandaloneEndKey();

    const task = (async () => {
      const queueStillMatches = () => (
        state.standalone
        && !state.isFollower
        && generation === standaloneQueueGeneration
        && state.index === startIndex
        && state.queue.length === startQueueLen
        && trackKey(state.queue[state.index]) === startTrackKey
      );

      const prefetched = endKey && standaloneEndPrefetch && standaloneEndPrefetch.key === endKey
        ? standaloneEndPrefetch
        : null;

      if (state.standaloneAutoContinue && prefetched?.status === 'ready' && prefetched.tracks.length) {
        await applyStandaloneContinueBatch(prefetched.tracks, { outcomeHint });
        return true;
      }

      if (!state.standaloneAutoContinue || prefetched?.status === 'empty') {
        const loopPromise = playStandaloneLoopFallback({ reason, outcomeHint });
        if (!loopPromise) return false;
        await loopPromise;
        return true;
      }

      if (state.standaloneAutoContinue) {
        if (prefetched?.status === 'loading' && prefetched.promise) {
          await prefetched.promise;
          if (!queueStillMatches()) return false;
          if (standaloneEndPrefetch === prefetched && prefetched.status === 'ready' && prefetched.tracks.length) {
            await applyStandaloneContinueBatch(prefetched.tracks, { outcomeHint });
            return true;
          }
        } else {
          let data = null;
          try {
            const res = await fetch('/api/runtime/continue', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                clientId: getClientId(),
                excludeIds: collectExcludeTrackIds(state.queue),
                currentTrackId: trackResolvableId(startTrack) || startTrackKey,
              }),
            });
            if (res.ok) data = await res.json().catch(() => null);
          } catch {
            data = null;
          }

          if (!queueStillMatches()) return false;
          syncStandaloneContinuePoolFromResponse(data);
          if (data?.ok && data?.continued && Array.isArray(data.tracks) && data.tracks.length) {
            const incoming = data.tracks.filter(t => t && t.title);
            if (incoming.length) {
              await applyStandaloneContinueBatch(incoming, { outcomeHint });
              return true;
            }
          }
        }
      }

      if (!queueStillMatches()) return false;
      const loopPromise = playStandaloneLoopFallback({ reason, outcomeHint });
      if (!loopPromise) return false;
      await loopPromise;
      return true;
    })();

    standaloneContinueInFlight = task;
    try {
      return await task;
    } finally {
      if (standaloneContinueInFlight === task) standaloneContinueInFlight = null;
    }
  }

  return {
    bumpGeneration,
    clearStandaloneEndPrefetch,
    recordGlobalContinuePool,
    effectiveBootPool,
    canStandaloneContinueAtEnd,
    handleStandaloneRuntimePool,
    prefetchStandaloneQueueEnd,
    continueStandaloneQueue,
  };
}
