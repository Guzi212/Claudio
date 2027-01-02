// Player 视图 · 外部电台核心播放引擎、音源懒解析与多端同步协调。
// 音质菜单、遥测反馈、主持人口播与手机独立续播分别内聚在 player-*.js 子模块。
import { showAlert, clearAlert } from './ui.js';
import { planExternalPlayback } from '../external-playback.js';
import { claimPlayLoad, isOwnEcho, planRuntimeSync } from '../runtime-sync.js';
import {
  findLoopStartIndex,
  parseToggleControlValue,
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
  trackKey,
  trackResolvableId,
} from '../playback-recovery.js';
import {
  externalUnlockPlan,
  planExternalBoot,
  planPlayCommand,
  planPlayError,
  TRACK_PROVIDER_LABELS,
  trackProviderLabel,
} from '../player-mode.js';
import { readLocalVolume, writeLocalVolume } from '../volume-memory.js';
import { getClientId, readStandaloneDirectState, writeStandaloneDirectState } from '../client-id.js';
import { requestPlaybackHere } from '../leader-claim.js';
import { detectStandaloneMobile } from '../mobile-mode.js';
import { SILENT_UNLOCK_WAV, isPlaceholderAudioSrc, createWaitKeepalive } from '../wait-keepalive.js';
import { REMOTE_COMPACT_QUALITY, createQualityController } from '../player-quality.js';
import { createTelemetryController } from '../player-telemetry.js';
import { createHostController, startEditionClock } from '../player-host.js';
import { createStandaloneController } from '../player-standalone.js';

export { TRACK_PROVIDER_LABELS, trackProviderLabel };

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(s) {
  if (!isFinite(s) || s < 0) return '0:00';
  const m = Math.floor(s / 60);
  const sec = String(Math.floor(s % 60)).padStart(2, '0');
  return `${m}:${sec}`;
}

function setText(el, value) {
  const next = String(value ?? '');
  if (el && el.textContent !== next) el.textContent = next;
}

const $ = sel => document.querySelector(sel);
let domCache = {};
const $id = id => domCache[id] || (domCache[id] = document.getElementById(id));

const state = {
  queue: [],
  index: 0,
  offset: 0,
  continuePoolActive: false,
  standalone: detectStandaloneMobile(),
  standaloneAutoContinue: true,
  standaloneLoop: true,
  isFollower: false,
  serverPaused: false,
  serverDuration: 0,
  leader: null,
};

let audio, npBox, npTitle, npArtist, consolePlayBtn, consoleFavoriteBtn, queueList, npSeek, npTimeCur, npTimeDur, npVol;
let bootOverlay = null;
let bootBtn = null;
let playHereBtn = null;
let playHerePending = false;
let playHerePendingTimer = null;
let primingGesture = false;
let isSeeking = false;

let activeAgent = null;
let appliedSay = '';
let lastReason = '';
let queuedAt = '';
let lastProgressAt = 0;
let adaptiveVolumeApplied = false;

let userActivated = false;
let serverProgress = 0;
let playLoadIndex = null;
let playLoadSeq = 0;
let activePlayLoadSeq = 0;
let suppressPauseSync = false;
let renderedFollowerKey = '';
let audioBoundToken = '';
let desiredAutoplay = false;
let desiredStartAt = 0;
let pendingAutoResume = false;
let consecutiveAutoFailures = 0;
const refreshedTrackTokens = new Set();
const prefetchInFlight = new Map();
let pendingEndReport = null;
let activeEndReportKey = '';
let activeEndReportPromise = null;
let activeEmptyRecoverPromise = null;
let endFallbackTimer = null;

let standaloneDirectStateReceived = readStandaloneDirectState();

function markActivated() { userActivated = true; }
function currentTrack() { return state.queue[state.index] || null; }

function hasRealAudioSrc(el = audio) {
  if (!el || el.dataset?.keepalive === 'true') return false;
  const src = el.getAttribute?.('src') || el.src || '';
  return Boolean(src) && !isPlaceholderAudioSrc(src);
}

const waitKeepalive = createWaitKeepalive({
  getAudio: () => audio,
  canActivate: () => Boolean(state.standalone && !state.isFollower),
  isRealAudioPlaying: el => Boolean(el && !el.paused && !el.ended && hasRealAudioSrc(el)),
  ensureVolume: () => ensurePlaybackVolume(),
  onActivated: () => markActivated(),
});

const hostCtrl = createHostController({
  getQueueLength: () => state.queue.length,
  getCurrentTrack: currentTrack,
  isStandalone: () => Boolean(state.standalone),
  markActivated,
  markStandaloneDirectSession,
  waitKeepalive,
  applyAdaptiveVolume: suggested => {
    applyHeardVolume(suggested);
    adaptiveVolumeApplied = true;
  },
});

function syncHostMirrors() {
  hostCtrl.setActiveAgent(activeAgent);
  hostCtrl.setAppliedSay(appliedSay);
  hostCtrl.setLastReason(lastReason);
  hostCtrl.setQueuedAt(queuedAt);
}

function setConsoleDialog(text) {
  hostCtrl.setConsoleDialog(text);
}

function setHostLineText(text) {
  const clean = String(text || '').trim();
  if (!clean) return;
  appliedSay = clean;
  hostCtrl.setHostLineText(clean);
}

function paintScene(scene) {
  hostCtrl.paintScene(scene);
}

function isStandaloneDirectSession() {
  return standaloneDirectStateReceived || hostCtrl.isHostAskPending() || readStandaloneDirectState();
}

function markStandaloneDirectSession() {
  standaloneDirectStateReceived = true;
  writeStandaloneDirectState();
}

const qualityCtrl = createQualityController({
  getAudio: () => audio,
  getCurrentTrack: currentTrack,
  resolveTrackUrl: (hash, q) => resolveTrackUrl(hash, q),
  seamlessSrcChange: (src, resumeAt, opts) => seamlessSrcChange(src, resumeAt, opts),
  prefetchNextTrack: () => prefetchNextTrack(),
  getQualityEl: () => $id('np-quality'),
});

const standaloneCtrl = createStandaloneController({
  state,
  getAudio: () => audio,
  rememberQueueMeta: data => rememberQueueMeta(data),
  renderQueuePanel: () => renderQueuePanel(),
  needsRemoteCompactAudio: track => qualityCtrl.needsRemoteCompactAudio(track),
  resolveAudioSrc: (track, opts) => resolveAudioSrc(track, opts),
  prefetchNextTrack: () => prefetchNextTrack(),
  playIndex: (idx, opts) => playIndex(idx, opts),
});

const telemetryCtrl = createTelemetryController({
  getAudio: () => audio,
  getVolInput: () => npVol,
  getFavoriteBtn: () => consoleFavoriteBtn,
  getCurrentTrack: currentTrack,
  getActiveAgentId: () => activeAgent?.id || null,
  getLastReason: () => lastReason,
  canAutoSkipOnDislike: () => (
    state.index < state.queue.length - 1
    || (!state.isFollower && (state.standalone ? standaloneCtrl.canStandaloneContinueAtEnd() : state.continuePoolActive))
  ),
  goNext: () => goNext(),
  triggerHostFlash: kind => hostCtrl.triggerHostFlash(kind),
});

function shouldCountAsUserSkip() {
  return telemetryCtrl.shouldCountAsUserSkip();
}

function iAmClaimedLeader() {
  return Boolean(state.leader && state.leader.clientId === getClientId() && state.leader.claimed);
}

function setPlayHerePending(pending) {
  playHerePending = pending;
  if (playHerePendingTimer) {
    clearTimeout(playHerePendingTimer);
    playHerePendingTimer = null;
  }
  if (pending) {
    playHerePendingTimer = setTimeout(() => {
      playHerePending = false;
      playHerePendingTimer = null;
      updatePlayHereButton();
    }, 8000);
  }
}

function updatePlayHereButton() {
  if (!playHereBtn) return;
  if (state.standalone) {
    setPlayHerePending(false);
    playHereBtn.hidden = true;
    playHereBtn.disabled = false;
    return;
  }
  const show = playHerePending || state.isFollower || iAmClaimedLeader();
  playHereBtn.hidden = !show;
  if (!show) {
    setPlayHerePending(false);
    playHereBtn.disabled = false;
    return;
  }
  if (playHerePending) {
    playHereBtn.disabled = true;
    setText(playHereBtn, '正在切换…');
    return;
  }
  playHereBtn.disabled = false;
  setText(playHereBtn, iAmClaimedLeader() ? '归还播放权' : '在此设备播放');
}

async function primePlaybackInGesture() {
  if (!audio) return;
  ensurePlaybackVolume();
  if (!audio.getAttribute('src')) {
    try { audio.src = SILENT_UNLOCK_WAV; } catch { /* ignore */ }
  }
  const wasMuted = audio.muted;
  audio.muted = true;
  primingGesture = true;
  try {
    await audio.play();
    markActivated();
  } catch (err) {
    if (err?.name === 'NotAllowedError') showUnlockOverlay();
  } finally {
    primingGesture = false;
    if (state.isFollower) audio.muted = wasMuted;
  }
}

function updateSeekBar(cur, dur, { fromUser = false } = {}) {
  if (isSeeking && !fromUser) {
    if (npTimeDur) setText(npTimeDur, fmtTime(dur));
    return;
  }
  const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
  if (npSeek) {
    const fill = `${pct.toFixed(2)}%`;
    npSeek.style.setProperty('--fill', fill);
    if (!fromUser) npSeek.value = pct;
  }
  if (npTimeCur) setText(npTimeCur, fmtTime(cur));
  if (npTimeDur) setText(npTimeDur, fmtTime(dur));
}

function currentAudioToken() {
  const t = currentTrack();
  if (!t) return '';
  return `${state.index + state.offset}:${trackResolvableId(t) || trackKey(t)}`;
}

function isAudioBoundToCurrentTrack() {
  const expected = currentAudioToken();
  return Boolean(expected) && audioBoundToken === expected;
}

function clearEndFallbackTimer() {
  if (endFallbackTimer) {
    clearTimeout(endFallbackTimer);
    endFallbackTimer = null;
  }
}

function resetAutoFailureGuard({ clearRefreshed = false } = {}) {
  consecutiveAutoFailures = 0;
  pendingEndReport = null;
  clearEndFallbackTimer();
  if (clearRefreshed) refreshedTrackTokens.clear();
}

function invalidateInFlightPlayLoad() {
  playLoadIndex = null;
  activePlayLoadSeq = ++playLoadSeq;
  suppressPauseSync = false;
}

function ensurePlaybackVolume() {
  if (!audio) return;
  const slider = npVol ? Number(npVol.value) : NaN;
  const volume = Number.isFinite(slider) ? slider : readLocalVolume();
  const clamped = Math.max(0, Math.min(100, Math.round(volume)));
  audio.volume = clamped / 100;
  syncVolumeChrome(clamped);
}

function showUnlockOverlay() {
  if (!bootOverlay || !bootBtn) return;
  setText(bootBtn, '▶ 点击开声');
  bootOverlay.classList.remove('hidden');
}

function dismissBootOverlay() {
  if (bootOverlay) bootOverlay.classList.add('hidden');
}

async function attemptPlay({ expectedSeq = null } = {}) {
  if (!audio || state.isFollower) return false;
  audio.muted = false;
  ensurePlaybackVolume();
  try {
    await audio.play();
    pendingAutoResume = false;
    const outcome = planPlayError(null);
    if (outcome.userActivated) markActivated();
    if (!outcome.showOverlay) dismissBootOverlay();
    return true;
  } catch (err) {
    if (err?.name === 'AbortError' || (expectedSeq != null && activePlayLoadSeq !== expectedSeq)) {
      return false;
    }
    const outcome = planPlayError(err);
    updatePlayButtons(false);
    if (outcome.showOverlay) {
      if (desiredAutoplay && document.visibilityState === 'hidden') {
        pendingAutoResume = true;
      }
      showUnlockOverlay();
    } else {
      console.warn('audio.play failed:', err?.message);
      showAlert(`播放失败：${err?.message || '未知错误'}`);
    }
    return false;
  }
}

function syncVolumeChrome(volume) {
  if (npVol) {
    npVol.value = String(volume);
    npVol.style.setProperty('--fill', `${volume}%`);
  }
  setText($id('np-vol-out'), volume);
}

function paintVolume(volume) {
  if (!npVol || !audio || !Number.isFinite(volume)) return;
  audio.volume = volume / 100;
  syncVolumeChrome(volume);
}

function applyLocalVolume() {
  paintVolume(readLocalVolume());
}

function applyHeardVolume(volume) {
  const next = writeLocalVolume(volume);
  if (next == null) return;
  paintVolume(next);
}

function reportProgress(force = false) {
  if (!audio || state.standalone || state.isFollower) return;
  const now = Date.now();
  if (!force && now - lastProgressAt < 1000) return;
  lastProgressAt = now;
  window.dispatchEvent(new CustomEvent('claudio:progress', {
    detail: {
      currentTime: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
      duration: Number.isFinite(audio.duration) ? audio.duration : 0,
      volume: npVol ? Number(npVol.value) : readLocalVolume(),
      paused: Boolean(audio.paused),
      index: state.index,
      queueOffset: state.offset,
      clientId: getClientId(),
    },
  }));
}

// 把服务端的真实位置推回前端的镜像状态（避免 server / client 两边索引漂移）。
function syncToServer(index, { paused = false, ended = false, queueOffset = state.offset, timeoutMs = 10_000 } = {}) {
  if (state.standalone || state.isFollower) return Promise.resolve(null);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  return fetch('/api/runtime/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ index, queueOffset, paused, ended, clientId: getClientId() }),
    ...(controller ? { signal: controller.signal } : {}),
  })
    .then(res => (res.ok ? res.json() : null))
    .catch(() => null)
    .finally(() => {
      if (timer) clearTimeout(timer);
    });
}

function recoverEmptyQueueFromPool() {
  if (state.standalone || state.isFollower || !state.continuePoolActive) return Promise.resolve(false);
  if (activeEmptyRecoverPromise) return activeEmptyRecoverPromise;
  const beforeQueueRef = state.queue;
  const task = (async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (state.standalone || state.isFollower) return false;
      if (state.queue !== beforeQueueRef && state.queue.length > 0) return true;
      const res = await syncToServer(0, { paused: true, ended: true, queueOffset: 0 });
      if (state.queue !== beforeQueueRef && state.queue.length > 0) return true;
      if (res?.ok && res.continued === true) {
        clearEndFallbackTimer();
        endFallbackTimer = setTimeout(() => {
          endFallbackTimer = null;
          if (!state.standalone && !state.isFollower && state.queue === beforeQueueRef) {
            syncFromServer({ silent: true, keepOverlay: true });
          }
        }, 400);
        return true;
      }
      if (res?.ok && res.continued === false && !res.stale) break;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
    }
    if (!state.standalone && !state.isFollower && state.queue === beforeQueueRef) {
      state.queue = [];
      state.index = 0;
      desiredAutoplay = false;
      pendingAutoResume = false;
      state.serverPaused = true;
      if (audio && !audio.paused) audio.pause();
      updatePlayButtons(false);
      setConsoleDialog('等待点歌');
      renderQueuePanel();
      dismissBootOverlay();
    }
    return false;
  })().finally(() => {
    if (activeEmptyRecoverPromise === task) activeEmptyRecoverPromise = null;
  });
  activeEmptyRecoverPromise = task;
  return task;
}

function triggerServerControlContinue(command, { onFailed = null } = {}) {
  const beforeAbs = state.index + state.offset;
  const beforeQueueRef = state.queue;
  return fetch('/api/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command }),
  }).then(r => (r.ok ? r.json() : null)).then(res => {
    if (res?.continued) {
      clearEndFallbackTimer();
      endFallbackTimer = setTimeout(() => {
        endFallbackTimer = null;
        if (!state.standalone && !state.isFollower && state.queue === beforeQueueRef && state.index + state.offset === beforeAbs) {
          syncFromServer({ silent: true, keepOverlay: true });
        }
      }, 400);
      return true;
    }
    if (onFailed) onFailed(res);
    return false;
  }).catch(() => {
    if (onFailed) onFailed(null);
    return false;
  });
}

function reportQueueEnd({ index = state.index, offset = state.offset, track = state.queue[index] } = {}) {
  if (state.standalone || state.isFollower || !state.queue.length) return Promise.resolve(false);
  const absoluteIndex = index + offset;
  const key = trackKey(track);
  const reportKey = `${absoluteIndex}:${key}`;
  if (activeEndReportKey === reportKey && activeEndReportPromise) return activeEndReportPromise;
  activeEndReportKey = reportKey;
  pendingEndReport = { absoluteIndex, trackKey: key };
  const task = (async () => {
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (state.standalone || state.isFollower) return false;
        if (state.index + state.offset !== absoluteIndex || trackKey(state.queue[state.index]) !== key) {
          pendingEndReport = null;
          return false;
        }
        const res = await syncToServer(state.index, { paused: true, ended: true });
        const decision = shouldFallbackSyncAfterEndReport(
          res,
          { index: state.index, offset: state.offset },
          { continuePoolActive: state.continuePoolActive },
        );
        if (!decision.retry) {
          pendingEndReport = null;
          if (decision.sync) {
            clearEndFallbackTimer();
            endFallbackTimer = setTimeout(() => {
              endFallbackTimer = null;
              if (!state.standalone && !state.isFollower && state.index + state.offset === absoluteIndex) {
                syncFromServer({ silent: true, keepOverlay: true });
              }
            }, 400);
          }
          return Boolean(res?.continued);
        }
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
      }
      pendingEndReport = { absoluteIndex, trackKey: key };
      return false;
    } finally {
      if (activeEndReportKey === reportKey) {
        activeEndReportKey = '';
        activeEndReportPromise = null;
      }
    }
  })();
  activeEndReportPromise = task;
  return task;
}

async function handleTrackFailure({ reason, canRefresh = false, autoplay = true, startAt = 0 } = {}) {
  const t = currentTrack();
  const token = currentAudioToken();
  const decision = planTrackFailure({
    index: state.index,
    queueLength: state.queue.length,
    hasResolvableId: Boolean(canRefresh && trackResolvableId(t)),
    alreadyRefreshed: Boolean(token) && refreshedTrackTokens.has(token),
    continuePoolActive: state.continuePoolActive,
    standalone: state.standalone,
    standaloneContinueEnabled: standaloneCtrl.canStandaloneContinueAtEnd(),
    autoplay,
    consecutiveFailures: consecutiveAutoFailures,
  });
  consecutiveAutoFailures = decision.nextFailures;
  if (decision.action === 'refresh') {
    if (token) refreshedTrackTokens.add(token);
    const resumeSec = Math.max(Number(audio?.currentTime) || 0, Number.isFinite(startAt) ? startAt : 0);
    await playIndex(state.index, {
      autoplay,
      startAt: resumeSec,
      restart: autoplay && resumeSec <= 0,
      forceRefresh: true,
    });
    return true;
  }
  if (decision.action === 'next') {
    await playIndex(state.index + 1, { autoplay, startAt: 0, restart: false });
    return true;
  }
  if (decision.action === 'continue-end') {
    const continued = state.standalone
      ? await standaloneCtrl.continueStandaloneQueue({ reason: 'error' })
      : await reportQueueEnd();
    if (!continued && state.index >= state.queue.length - 1) showAlert(reason);
    return continued;
  }
  showAlert(reason);
  return false;
}

let inkedTrackKey = '';
function inkInTrack(track) {
  const key = `${track?.title || ''}\0${track?.artist || ''}`;
  if (key === inkedTrackKey) return;
  const first = inkedTrackKey === '';
  inkedTrackKey = key;
  if (first || typeof Element.prototype.animate !== 'function') return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const isPixel = document.documentElement?.dataset?.theme === 'pixel';
  const easing = 'cubic-bezier(0.22, 1, 0.36, 1)';
  $id('np-cover')?.animate(
    [
      { opacity: isPixel ? 0.6 : 0.42, transform: isPixel ? 'translateY(3px)' : 'scale(0.98)' },
      { opacity: 1, transform: 'none' },
    ],
    { duration: isPixel ? 220 : 380, easing },
  );
  document.querySelector('#now-playing .track-heading')?.animate(
    [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }],
    { duration: 300, easing },
  );
  document.querySelector('#now-playing .artist')?.animate(
    [{ opacity: 0, transform: 'translateY(5px)' }, { opacity: 1, transform: 'none' }],
    { duration: 300, delay: 35, easing, fill: 'backwards' },
  );
  const reasonEl = $id('track-reason');
  if (reasonEl && !reasonEl.hidden) {
    reasonEl.animate(
      [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
      { duration: 280, delay: 60, easing, fill: 'backwards' },
    );
  }
}

function rememberQueueMeta(data) {
  if (!data || typeof data !== 'object') return;
  if ('continuePool' in data) {
    const pool = data.continuePool;
    state.continuePoolActive = Boolean(pool && (pool.active ?? (pool.loop || pool.cursor < pool.tracks?.length)));
    state.continuePoolSize = Number(pool?.size ?? pool?.tracks?.length) || 0;
    state.continuePoolRemaining = Number(pool?.remaining) || 0;
  }
  if ('queuedAt' in data) queuedAt = data.queuedAt || '';
  const reason = data.lastReason ?? data.reason;
  if (typeof reason === 'string') lastReason = reason;
}

function paintHostChrome() {
  syncHostMirrors();
  hostCtrl.paintHostChrome();
}

export function applyConnectionState(connected) {
  syncHostMirrors();
  hostCtrl.applyConnectionState(connected);
}

function paintTrackProvider(track) {
  const el = $id('np-provider');
  if (!el) return;
  const label = trackProviderLabel(track);
  setText(el, label);
  el.hidden = !label;
}

function paintAudioQuality(track) {
  qualityCtrl.paintAudioQuality(track);
}

function seamlessSrcChange(src, resumeAt, { autoplay = true } = {}) {
  return new Promise(resolve => {
    suppressPauseSync = true;
    const cleanup = () => {
      clearTimeout(timer);
      audio.removeEventListener('canplay', onMeta);
      audio.removeEventListener('loadedmetadata', onMeta);
    };
    const done = () => {
      cleanup();
      suppressPauseSync = false;
      resolve();
    };
    let fired = false;
    const onMeta = () => {
      if (fired) return;
      fired = true;
      try { if (resumeAt > 0) audio.currentTime = resumeAt; } catch { /* 超过时长交给浏览器夹取 */ }
      if (autoplay) audio.play().then(done).catch(done);
      else done();
    };
    const timer = setTimeout(done, 8000);
    audio.addEventListener('loadedmetadata', onMeta, { once: true });
    audio.addEventListener('canplay', onMeta, { once: true });
    audioBoundToken = currentAudioToken();
    audio.src = src;
    audio.load();
  });
}

export async function switchPlaybackQuality(q, opts = {}) {
  return qualityCtrl.switchPlaybackQuality(q, opts);
}

function paintCover(track) {
  const img = $id('np-cover-img');
  const fallback = $id('np-cover-fallback');
  setText($id('np-cover-title'), track?.title || '');
  setText($id('np-cover-artist'), track?.artist || '');
  if (!img) return;
  const cover = String(track?.cover || '').trim();
  if (!cover) {
    img.hidden = true;
    img.removeAttribute('src');
    if (fallback) fallback.hidden = false;
    return;
  }
  img.alt = track?.title || '';
  img.onerror = () => {
    img.hidden = true;
    if (fallback) fallback.hidden = false;
  };
  if (img.getAttribute('src') !== cover) {
    img.onload = () => {
      if (typeof img.animate === 'function' && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        img.animate([{ opacity: 0.65 }, { opacity: 1 }], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
      }
    };
    img.src = cover;
  }
  img.hidden = false;
  if (fallback) fallback.hidden = true;
}

function paintTrackReason(track) {
  const el = $id('track-reason');
  if (!el) return;
  const own = String(track?.reason || '').trim();
  const text = own || (track && track === currentTrack() ? String(lastReason || '').trim() : '');
  setText(el, text);
  el.hidden = !text;
}

function setStudioTrack(track) {
  if (!track) return;
  if (npTitle) setText(npTitle, track.title || '');
  if (npArtist) setText(npArtist, track.artist || '');
  const info = document.querySelector('#now-playing .track-info');
  if (info) info.classList.toggle('long-title', String(track.title || '').length > 4);
  paintTrackProvider(track);
  paintAudioQuality(track);
  paintTrackReason(track);
  paintCover(track);
  inkInTrack(track);
}

function updatePlayButtons(isPlaying) {
  const label = isPlaying ? '暂停' : '播放';
  if (consolePlayBtn) {
    consolePlayBtn.setAttribute('aria-label', label);
    const symbol = $id('play-symbol');
    const nextHref = isPlaying ? '#pause' : '#play-icon';
    if (symbol && symbol.getAttribute('href') !== nextHref) {
      symbol.setAttribute('href', nextHref);
    }
  }
  setText($id('playing-label'), isPlaying ? '正在播放' : '已暂停');
  document.body?.classList.toggle('paused', state.queue.length > 0 && !isPlaying);
  document.body?.classList.toggle('is-playing', isPlaying);
  hostCtrl.setHostPlaying(isPlaying);
}

async function resolveTrackUrl(hash, quality = '', { provider = '', sync = true, timeoutMs = 15_000 } = {}) {
  if (!hash) return null;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const q = quality ? `&quality=${encodeURIComponent(quality)}` : '';
    const p = provider ? `&provider=${encodeURIComponent(provider)}` : '';
    const s = sync ? '' : '&sync=0';
    const endpoint = (!sync || (provider && provider !== 'kugou')) ? '/api/music/track-url' : '/api/kugou/track-url';
    const r = await fetch(`${endpoint}?hash=${encodeURIComponent(hash)}${q}${p}${s}`, {
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!r.ok) return null;
    const d = await r.json();
    if (!d?.url) return null;
    return { url: d.url, audioQuality: d.audioQuality || null };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function prefetchFlightKey(track, compact) {
  const id = trackResolvableId(track) || trackKey(track);
  return id ? `${compact ? 'remote' : 'default'}:${id}` : '';
}

async function resolveAudioSrc(track, { forceRefresh = false } = {}) {
  if (!track) return null;
  if (forceRefresh) {
    track.audioUrl = null;
    delete track._audioFetchedAt;
    delete track._remoteAudioUrl;
    delete track._remoteAudioQuality;
    delete track._remoteAudioFetchedAt;
  }
  const compact = qualityCtrl.needsRemoteCompactAudio(track);
  if (!forceRefresh) {
    const cached = peekCachedTrackSrc(track, { compact });
    if (cached?.url) {
      if (compact && cached.quality && trackStillCurrent(track)) {
        paintAudioQuality({ ...track, audioQuality: cached.quality });
      }
      return cached.url;
    }
  }
  const flightKey = prefetchFlightKey(track, compact);
  if (!forceRefresh && flightKey && prefetchInFlight.has(flightKey)) {
    const sharedUrl = await prefetchInFlight.get(flightKey);
    if (sharedUrl && compact && track._remoteAudioQuality && trackStillCurrent(track)) {
      paintAudioQuality({ ...track, audioQuality: track._remoteAudioQuality });
    }
    return sharedUrl;
  }
  const task = (async () => {
    if (compact) {
      const id = trackResolvableId(track);
      const resolved = await resolveTrackUrl(id, REMOTE_COMPACT_QUALITY, {
        provider: String(track.provider || '').trim(),
        sync: false,
      });
      const compactUrl = typeof resolved === 'string' ? resolved : resolved?.url;
      if (compactUrl) {
        const fetchedAt = Date.now();
        const resolvedQuality = resolved?.audioQuality || REMOTE_COMPACT_QUALITY;
        track._remoteAudioUrl = compactUrl;
        track._remoteAudioQuality = resolvedQuality;
        track._remoteAudioFetchedAt = fetchedAt;
        const cur = state.queue[state.index];
        if (cur && cur !== track && trackKey(cur) === trackKey(track)) {
          cur._remoteAudioUrl = compactUrl;
          cur._remoteAudioQuality = resolvedQuality;
          cur._remoteAudioFetchedAt = fetchedAt;
        }
        if (trackStillCurrent(track)) {
          paintAudioQuality({ ...track, audioQuality: resolvedQuality });
        }
        return compactUrl;
      }
    }
    if (!forceRefresh) {
      const fallbackCached = peekCachedTrackSrc(track, { compact: false });
      if (fallbackCached?.url) return fallbackCached.url;
    }
    const resolved = await resolveTrackUrl(trackResolvableId(track), '', {
      provider: String(track.provider || '').trim(),
      sync: !state.standalone,
    });
    const url = typeof resolved === 'string' ? resolved : resolved?.url;
    const q = typeof resolved === 'object' ? (resolved?.audioQuality || null) : null;
    if (url) {
      const fetchedAt = Date.now();
      track.audioUrl = url;
      track._audioFetchedAt = fetchedAt;
      if (q) track.audioQuality = q;
      const cur = state.queue[state.index];
      if (cur && cur !== track && trackKey(cur) === trackKey(track)) {
        cur.audioUrl = url;
        cur._audioFetchedAt = fetchedAt;
        if (q) cur.audioQuality = q;
      }
      if (q && trackStillCurrent(track)) paintAudioQuality(track);
    }
    return url;
  })();
  if (flightKey) {
    prefetchInFlight.set(flightKey, task);
    task.finally(() => {
      if (prefetchInFlight.get(flightKey) === task) prefetchInFlight.delete(flightKey);
    });
  }
  return await task;
}

function prefetchNextTrack() {
  if (!audio || state.isFollower) return;
  const nextTrack = state.queue[state.index + 1] || null;
  if (!nextTrack) {
    if (state.standalone && state.queue.length > 0) {
      standaloneCtrl.prefetchStandaloneQueueEnd();
    }
    return;
  }
  const compact = qualityCtrl.needsRemoteCompactAudio(nextTrack);
  if (!shouldPrefetchNextTrack({
    index: state.index,
    queueLength: state.queue.length,
    isFollower: state.isFollower,
    nextTrack,
    compact,
  })) {
    return;
  }
  resolveAudioSrc(nextTrack).catch(() => {});
}

function trackStillCurrent(track) {
  const current = state.queue[state.index];
  if (current === track) return true;
  return trackKey(current) !== '' && trackKey(current) === trackKey(track);
}

function alreadyPlayingIndex(i) {
  const track = state.queue[i];
  if (!track || !audio || audio.paused || audio.ended) return false;
  if (state.index !== i) return false;
  const src = audio.getAttribute('src') || '';
  const expected = qualityCtrl.needsRemoteCompactAudio(track) ? track._remoteAudioUrl : track.audioUrl;
  return Boolean(expected) && src === expected;
}

function fallbackDurationSec(track) {
  if (Number.isFinite(state.serverDuration) && state.serverDuration > 0) return state.serverDuration;
  const raw = Number(track?.duration) || 0;
  if (raw <= 0) return 0;
  return raw > 1800 ? raw / 1000 : raw;
}

function seekAudioSafely(targetSec, expectedTrack) {
  if (!audio || !Number.isFinite(targetSec) || targetSec <= 0) return;
  const applySeek = () => {
    if (expectedTrack && !trackStillCurrent(expectedTrack)) return;
    try { audio.currentTime = targetSec; } catch { /* ignore */ }
  };
  if (audio.readyState >= 1) {
    applySeek();
    return;
  }
  try { audio.currentTime = targetSec; } catch { /* wait metadata */ }
  audio.addEventListener('loadedmetadata', () => {
    if (Math.abs((audio.currentTime || 0) - targetSec) > 0.8) applySeek();
  }, { once: true });
}

function silenceFollowerAudio() {
  if (!audio) return;
  audio.muted = true;
  if (!audio.paused) {
    suppressPauseSync = true;
    try { audio.pause(); } catch { /* ignore */ }
    suppressPauseSync = false;
  }
}

function syncFollowerStage({ forceTrackEvent = false } = {}) {
  if (!state.queue.length || state.index < 0 || state.index >= state.queue.length) {
    renderedFollowerKey = '';
    if (npBox) npBox.classList.add('hidden');
    paintTrackProvider(null);
    paintAudioQuality(null);
    updatePlayButtons(false);
    updateSeekBar(0, 0);
    window.dispatchEvent(new CustomEvent('claudio:trackchange', { detail: null }));
    renderQueuePanel();
    return;
  }
  const clamped = Math.max(0, Math.min(state.index, state.queue.length - 1));
  state.index = clamped;
  const t = state.queue[clamped];
  const nextKey = `${clamped + state.offset}:${trackKey(t)}`;
  const changed = forceTrackEvent || nextKey !== renderedFollowerKey;
  renderedFollowerKey = nextKey;
  setStudioTrack(t);
  if (npBox) npBox.classList.remove('hidden');
  if (changed) {
    telemetryCtrl.resetFavoriteState();
    window.dispatchEvent(new CustomEvent('claudio:trackchange', { detail: t }));
  }
  updateSeekBar(serverProgress, fallbackDurationSec(t));
  window.dispatchEvent(new CustomEvent('claudio:lyric-time', { detail: { currentTime: serverProgress } }));
  updatePlayButtons(!state.serverPaused);
  renderQueuePanel();
}

function syncFollowerRuntime(runtime) {
  silenceFollowerAudio();
  dismissBootOverlay();
  const keepAdaptiveVolume = adaptiveVolumeApplied && runtime.volumeExplicit !== true;
  if (Number.isFinite(runtime.volume) && !keepAdaptiveVolume) applyHeardVolume(runtime.volume);
  if (Array.isArray(runtime.queue)) {
    state.queue = runtime.queue;
    state.offset = runtime.queueOffset || 0;
    if (!runtime.queue.length) {
      state.index = 0;
      state.serverPaused = true;
      setConsoleDialog('等待点歌');
    } else {
      const idx = Number.isFinite(runtime.index) ? runtime.index : 0;
      state.index = Math.max(0, Math.min(idx, runtime.queue.length - 1));
    }
  }
  syncFollowerStage();
}

function bindAndStartTrack(t, src, { autoplay = true, startAt = 0, restart = false, expectedSeq = null } = {}) {
  waitKeepalive.stop({ pause: false });
  audio.muted = false;
  audioBoundToken = currentAudioToken();
  audio.src = src;
  const seekTo = restart ? 0 : (Number.isFinite(startAt) ? startAt : 0);
  if (seekTo > 0) {
    seekAudioSafely(seekTo, t);
  } else if (restart || audio.ended) {
    try { audio.currentTime = 0; } catch { /* ignore */ }
  }
  // 通知 components/lyrics.js 与 media-session.js 当前是哪首
  window.dispatchEvent(new CustomEvent('claudio:trackchange', { detail: t }));
  ensurePlaybackVolume();
  npBox.classList.remove('hidden');
  renderQueuePanel();
  prefetchNextTrack();
  if (autoplay) return attemptPlay({ expectedSeq });
  syncToServer(state.index, { paused: true, ended: false });
  updatePlayButtons(false);
  return Promise.resolve(false);
}

async function playIndex(i, { autoplay = true, startAt = 0, resume = false, restart = false, forceRefresh = false, outcomeHint = 'switch' } = {}) {
  if (i < 0 || i >= state.queue.length) {
    waitKeepalive.stop({ pause: true });
    audioBoundToken = '';
    desiredAutoplay = false;
    desiredStartAt = 0;
    pendingAutoResume = false;
    npBox.classList.add('hidden');
    paintTrackProvider(null);
    paintAudioQuality(null);
    audio.removeAttribute('src');
    window.dispatchEvent(new CustomEvent('claudio:trackchange', { detail: null }));
    return;
  }
  if (state.isFollower) {
    waitKeepalive.stop({ pause: true });
    state.index = i;
    if (Number.isFinite(startAt) && startAt >= 0) serverProgress = startAt;
    silenceFollowerAudio();
    syncFollowerStage();
    return;
  }
  desiredAutoplay = Boolean(autoplay);
  desiredStartAt = Number.isFinite(startAt) && startAt > 0 ? startAt : 0;
  if (!autoplay) {
    pendingAutoResume = false;
    waitKeepalive.stop({ pause: true });
  }
  if (resume && !forceRefresh && hasRealAudioSrc()) {
    audio.muted = false;
    ensurePlaybackVolume();
    if (Number.isFinite(startAt) && startAt > 0) {
      seekAudioSafely(startAt, state.queue[i]);
    }
    prefetchNextTrack();
    if (autoplay) await attemptPlay();
    return;
  }
  if (!restart && !forceRefresh && alreadyPlayingIndex(i)) return;
  const claim = claimPlayLoad(playLoadIndex, i + state.offset);
  if (!claim.accept) return;
  playLoadIndex = claim.loading;
  const loadToken = i + state.offset;
  const mySeq = ++playLoadSeq;
  activePlayLoadSeq = mySeq;
  telemetryCtrl.settleActiveSession(outcomeHint);
  suppressPauseSync = true;
  hostCtrl.setHostLoading(1);
  try {
    state.index = i;
    const t = state.queue[i];
    isSeeking = false;
    updateSeekBar(0, 0);
    telemetryCtrl.resetFavoriteState();
    setStudioTrack(t);
    npBox.classList.remove('hidden');
    renderQueuePanel();
    if (!t.isTts) {
      setConsoleDialog(`接下来播放 ${t.title} — ${t.artist}。`);
    }

    const compact = qualityCtrl.needsRemoteCompactAudio(t);
    const cached = forceRefresh ? null : peekCachedTrackSrc(t, { compact });
    if (cached?.url) {
      if (compact && cached.quality) {
        paintAudioQuality({ ...t, audioQuality: cached.quality });
      }
      await bindAndStartTrack(t, cached.url, { autoplay, startAt, restart, expectedSeq: mySeq });
      return;
    }

    const src = await resolveAudioSrc(t, { forceRefresh });
    if (activePlayLoadSeq !== mySeq || playLoadIndex !== loadToken || state.index + state.offset !== loadToken || !trackStillCurrent(t)) return;
    if (state.isFollower) {
      silenceFollowerAudio();
      syncFollowerStage({ forceTrackEvent: true });
      return;
    }
    if (!src) {
      waitKeepalive.stop({ pause: true });
      if (activePlayLoadSeq === mySeq) {
        playLoadIndex = null;
        suppressPauseSync = false;
      }
      await handleTrackFailure({
        reason: `无法取到《${t.title}》的播放地址`,
        canRefresh: false,
        autoplay,
        startAt: desiredStartAt,
      });
      return;
    }

    await bindAndStartTrack(t, src, { autoplay, startAt, restart, expectedSeq: mySeq });
  } finally {
    if (activePlayLoadSeq === mySeq) {
      if (playLoadIndex === loadToken) playLoadIndex = null;
      suppressPauseSync = false;
    }
    hostCtrl.setHostLoading(-1);
  }
}

function goPrev() {
  if (state.index > 0) {
    playIndex(state.index - 1);
    return;
  }
  showAlert('已经是第一首');
}

function goNext({ userInitiated = false } = {}) {
  resetAutoFailureGuard();
  const outcomeHint = userInitiated && shouldCountAsUserSkip() ? 'skipped' : 'switch';
  if (state.index < state.queue.length - 1) {
    playIndex(state.index + 1, { outcomeHint });
    return;
  }
  if (state.queue.length && state.standalone && !state.isFollower) {
    if (standaloneCtrl.canStandaloneContinueAtEnd()) {
      standaloneCtrl.continueStandaloneQueue({ reason: 'next', outcomeHint }).then(continued => {
        if (!continued && state.index >= state.queue.length - 1) {
          showAlert('已经是最后一首');
        }
      });
      return;
    }
    showAlert('已经是最后一首');
    return;
  }
  if (!state.queue.length && state.continuePoolActive && !state.standalone && !state.isFollower) {
    triggerServerControlContinue('next', {
      onFailed: () => showAlert('队列还是空的'),
    });
    return;
  }
  if (state.queue.length && state.index >= state.queue.length - 1 && state.continuePoolActive && !state.standalone && !state.isFollower) {
    triggerServerControlContinue('next', {
      onFailed: () => {
        if (state.index >= state.queue.length - 1) showAlert('已经是最后一首');
      },
    });
    return;
  }
  showAlert(state.queue.length ? '已经是最后一首' : '队列还是空的');
}

function togglePlayback() {
  resetAutoFailureGuard();
  pendingAutoResume = false;
  if (!state.queue.length && state.continuePoolActive && !state.standalone && !state.isFollower) {
    triggerServerControlContinue('play', {
      onFailed: () => showAlert('还没有可播放队列'),
    });
    return;
  }
  if (!hasRealAudioSrc() && state.queue.length) {
    playIndex(state.index || 0, { autoplay: true });
    return;
  }
  if (!hasRealAudioSrc()) {
    waitKeepalive.stop({ pause: true });
    showAlert('还没有可播放队列');
    return;
  }
  if (audio.paused) {
    if (audio.ended && state.queue.length && state.index >= state.queue.length - 1
      && state.continuePoolActive && !state.standalone && !state.isFollower) {
      triggerServerControlContinue('play', {
        onFailed: () => {
          desiredAutoplay = true;
          try { audio.currentTime = 0; } catch { /* ignore */ }
          attemptPlay();
        },
      });
      return;
    }
    desiredAutoplay = true;
    if (audio.ended) {
      try { audio.currentTime = 0; } catch { /* ignore */ }
    }
    attemptPlay();
  } else {
    desiredAutoplay = false;
    audio.pause();
  }
}

function bindQueueCoverFallbacks() {
  if (!queueList) return;
  queueList.querySelectorAll('.mini-cover img').forEach(img => {
    const removeBrokenCover = () => img.remove();
    img.addEventListener('error', removeBrokenCover, { once: true });
    if (img.complete && img.naturalWidth === 0) removeBrokenCover();
  });
}

function handleQueueItemClick(targetIdx) {
  if (!Number.isFinite(targetIdx)) return;
  markActivated();
  if (state.isFollower) {
    fetch('/api/control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'jump', value: targetIdx }),
    }).catch(() => {});
    return;
  }
  resetAutoFailureGuard();
  playIndex(targetIdx, {
    outcomeHint: shouldCountAsUserSkip() ? 'skipped' : 'switch',
  });
}

function renderQueuePanel() {
  document.body?.classList.toggle('is-empty', state.queue.length === 0);
  paintHostChrome();
  hostCtrl.updatePixelHost();
  const count = $id('queue-count');
  const dialogText = $id('console-dialog-text');
  if (!queueList) return;
  if (!state.queue.length) {
    queueList.innerHTML = '';
    setText(count, '0 首');
    queueList.classList.add('hidden');
    if (dialogText) dialogText.classList.remove('hidden');
    return;
  }
  const upcoming = [];
  for (let i = state.index + 1; i < state.queue.length; i += 1) {
    const track = state.queue[i];
    if (!track || track.isTts) continue;
    upcoming.push({ track, index: i });
  }
  if (count) {
    if (upcoming.length === 0 && state.continuePoolActive && (!state.standalone || state.standaloneAutoContinue)) {
      const poolCount = state.continuePoolSize || state.continuePoolRemaining;
      setText(count, poolCount > 0 ? `待续播 · 续播池 ${poolCount} 首` : '待续播 · 续播池就绪');
    } else if (upcoming.length === 0 && state.standalone && state.standaloneLoop && findLoopStartIndex(state.queue) >= 0) {
      setText(count, '列表循环');
    } else {
      setText(count, `${upcoming.length} 首`);
    }
  }
  queueList.innerHTML = upcoming.map(({ track, index }, offset) => {
    const reason = String(track.reason || '').trim();
    const cover = String(track.cover || '').trim();
    const art = cover
      ? `<span class="mini-cover" aria-hidden="true"><img src="${escapeHtml(cover)}" alt=""></span>`
      : `<span class="mini-cover" aria-hidden="true"></span>`;
    const reasonHtml = reason ? `<span class="queue-reason">${escapeHtml(reason)}</span>` : '';
    const position = String(offset + 1).padStart(2, '0');
    return `<li><button type="button" class="queue-track" data-idx="${index}" aria-label="播放 ${escapeHtml(track.artist || '')}《${escapeHtml(track.title || '')}》"><span class="position">${position}</span>${art}<span class="queue-copy"><span class="queue-title-line"><span class="queue-title">${escapeHtml(track.title || '')}</span><span class="queue-artist">${escapeHtml(track.artist || '')}</span></span>${reasonHtml}</span></button></li>`;
  }).join('');
  queueList.classList.remove('hidden');
  if (dialogText) dialogText.classList.add('hidden');
  bindQueueCoverFallbacks();
}

function bindConsoleControls() {
  document.querySelectorAll('[data-console-control]').forEach(btn => {
    btn.addEventListener('click', () => {
      markActivated();
      const action = btn.dataset.consoleControl;
      if (state.isFollower && (action === 'prev' || action === 'play-pause' || action === 'next')) {
        const command = action === 'play-pause' ? 'toggle' : action;
        fetch('/api/control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ command }),
        }).catch(() => {});
        return;
      }
      if (action === 'prev') {
        resetAutoFailureGuard();
        goPrev();
      }
      if (action === 'play-pause') togglePlayback();
      if (action === 'next') goNext({ userInitiated: true });
      if (action === 'favorite') telemetryCtrl.toggleFavorite();
    });
  });
}

// 服务端 WS 推 runtime 时同步进本地状态（仅当本地没有超前播放）
export function applyRuntime(runtime, { origin, targetClientId } = {}) {
  if (!runtime) return;
  if (targetClientId && targetClientId !== getClientId()) return;
  if (isOwnEcho(origin, getClientId())) return;
  if (state.standalone) {
    const isTargeted = Boolean(targetClientId && targetClientId === getClientId());
    standaloneCtrl.handleStandaloneRuntimePool(runtime, { isTargeted });
    if (!state.queue.length && !isStandaloneDirectSession() && Array.isArray(runtime.queue) && runtime.queue.length) {
      if ('activeAgent' in runtime) activeAgent = runtime.activeAgent || null;
      rememberQueueMeta({
        ...runtime,
        continuePool: standaloneCtrl.effectiveBootPool(runtime.continuePool),
      });
      state.queue = runtime.queue;
      state.offset = runtime.queueOffset || 0;
      const idx = Number.isFinite(runtime.index) ? runtime.index : 0;
      state.index = Math.max(0, Math.min(idx, runtime.queue.length - 1));
      if (runtime.lastSay && !appliedSay) setHostLineText(runtime.lastSay);
      renderQueuePanel();
      playIndex(state.index, { autoplay: false, startAt: 0 });
    }
    return;
  }
  if ('activeAgent' in runtime) activeAgent = runtime.activeAgent || null;
  if ('scene' in runtime) paintScene(runtime.scene);
  rememberQueueMeta(runtime);
  if (runtime.lastSay && runtime.lastSay !== appliedSay) {
    appliedSay = runtime.lastSay;
    setConsoleDialog(runtime.lastSay);
  }
  paintHostChrome();
  if (Number.isFinite(runtime.currentTime)) serverProgress = runtime.currentTime;
  if (typeof runtime.paused === 'boolean') state.serverPaused = runtime.paused;
  if (Number.isFinite(runtime.duration) && runtime.duration > 0) state.serverDuration = runtime.duration;
  if (state.isFollower) {
    syncFollowerRuntime(runtime);
    return;
  }
  const plan = planRuntimeSync({
    queue: state.queue,
    index: state.index,
    offset: state.offset,
    hasSrc: Boolean(audio?.getAttribute?.('src') || audio?.src),
    ended: Boolean(audio?.ended),
  }, runtime);
  const prevQueueLen = state.queue.length;
  const wasPlaying = Boolean(audio && !audio.paused && !audio.ended);
  const wasEnded = Boolean(audio?.ended);
  if (Array.isArray(runtime.queue) && runtime.queue.length === 0
    && typeof activeEmptyRecoverPromise !== 'undefined' && activeEmptyRecoverPromise) {
    return;
  }
  const keepAdaptiveVolume = adaptiveVolumeApplied && runtime.volumeExplicit !== true;
  if (Number.isFinite(plan.volume) && !keepAdaptiveVolume) applyHeardVolume(plan.volume);
  else ensurePlaybackVolume();
  if (plan.applyQueue && plan.playIndex == null) {
    if (!plan.queue?.length && prevQueueLen > 0 && state.continuePoolActive
      && typeof shouldRecoverEmptyQueueFromPool === 'function'
      && shouldRecoverEmptyQueueFromPool({
        standalone: state.standalone,
        isFollower: state.isFollower,
        continuePoolActive: state.continuePoolActive,
        remoteQueueLength: 0,
        hadActivePlayback: wasPlaying
          || (typeof desiredAutoplay !== 'undefined' && desiredAutoplay)
          || (wasEnded && typeof isAudioBoundToCurrentTrack === 'function' && isAudioBoundToCurrentTrack()),
      })) {
      recoverEmptyQueueFromPool();
      return;
    }
    state.queue = plan.queue || [];
    state.index = plan.index;
    state.offset = plan.queueOffset;
    renderQueuePanel();
    if (typeof prefetchNextTrack === 'function') prefetchNextTrack();
    if (!state.queue.length) {
      setConsoleDialog('等待点歌');
      dismissBootOverlay();
    }
  }
  if (plan.playIndex != null) {
    clearEndFallbackTimer();
    if (plan.applyQueue) state.queue = plan.queue;
    state.offset = plan.queueOffset;
    const autoplay = plan.pause !== true;
    playIndex(plan.playIndex, {
      autoplay,
      restart: Boolean(plan.restart),
      startAt: plan.restart ? 0 : serverProgress,
    });
    if (!autoplay) dismissBootOverlay();
    return;
  }
  if (plan.pause === true && audio && !audio.paused) {
    desiredAutoplay = false;
    audio.pause();
  } else if (plan.pause === false && audio?.paused && audio.src) {
    desiredAutoplay = true;
    const command = planPlayCommand({ queueLength: state.queue.length, userActivated });
    if (!command.play || command.showOverlay) return;
    if (audio.ended) {
      try { audio.currentTime = 0; } catch { /* ignore */ }
    }
    attemptPlay();
  }
}

// 外部 bot 推来的歌。replace 接管当前队列；append 只在没在播时开播。
export function applyExternalQueue({ mode, tracks, say, reason, queuedAt: at, agentId, agentName, targetClientId, autoContinue, loop } = {}) {
  if (targetClientId && targetClientId !== getClientId()) return;
  if (state.standalone && !targetClientId && state.queue.length > 0) return;
  const list = Array.isArray(tracks) ? tracks.filter(track => track && track.title) : [];
  if (!list.length) return;
  if (targetClientId === getClientId()) {
    markStandaloneDirectSession();
    hostCtrl.setHostAskPending(false);
    if (typeof autoContinue === 'boolean') state.standaloneAutoContinue = autoContinue;
    if (typeof loop === 'boolean') state.standaloneLoop = loop;
  } else if (!state.standalone && !targetClientId && hostCtrl.isHostAskPending()) {
    hostCtrl.setHostAskPending(false);
  }
  if (agentName || agentId) {
    activeAgent = { id: agentId || null, name: agentName || agentId || null };
  }
  if (say) setHostLineText(say);
  if (reason) lastReason = reason;
  if (at) queuedAt = at;
  paintHostChrome();
  const loadingTrack = playLoadIndex != null && desiredAutoplay;
  const plan = planExternalPlayback({
    queueLength: state.queue.length,
    hasSrc: hasRealAudioSrc() || loadingTrack,
    ended: Boolean(audio?.ended),
    paused: waitKeepalive.isActive() ? true : (loadingTrack ? false : Boolean(audio?.paused)),
    index: state.index,
  }, { mode, incoming: list.length });
  if (mode === 'append') {
    standaloneCtrl.clearStandaloneEndPrefetch();
    state.queue = [...state.queue, ...list];
  } else {
    standaloneCtrl.bumpGeneration();
    resetAutoFailureGuard({ clearRefreshed: true });
    invalidateInFlightPlayLoad();
    state.queue = list;
    state.index = 0;
    state.offset = 0;
    serverProgress = 0;
    state.serverPaused = false;
  }
  if (state.isFollower) {
    waitKeepalive.stop({ pause: true });
    syncFollowerStage();
    return;
  }
  renderQueuePanel();
  if (!plan.autoplay) {
    waitKeepalive.stop({ pause: true });
    prefetchNextTrack();
    return;
  }
  if (plan.resume) {
    playIndex(plan.playIndex ?? state.index, { autoplay: true, resume: true, startAt: audio?.currentTime || serverProgress });
    return;
  }
  if (plan.playIndex != null) playIndex(plan.playIndex, { autoplay: true });
}

export function applyClientControl(evt = {}) {
  if (!evt) return;
  if (evt.targetClientId && evt.targetClientId !== getClientId()) return;
  if (evt.targetClientId === getClientId()) {
    markStandaloneDirectSession();
    hostCtrl.setHostAskPending(false);
  }
  if (evt.say) setHostLineText(evt.say);
  const cmd = String(evt.command || '').trim().toLowerCase();
  if (!cmd) return;
  if (cmd === 'play') {
    if (!hasRealAudioSrc() && state.queue.length) {
      playIndex(state.index || 0, { autoplay: true });
    } else if (audio) {
      waitKeepalive.stop({ pause: false });
      desiredAutoplay = true;
      if (audio.ended) {
        try { audio.currentTime = 0; } catch { /* ignore */ }
      }
      attemptPlay();
    }
    return;
  }
  if (cmd === 'pause') {
    waitKeepalive.stop({ pause: true });
    desiredAutoplay = false;
    pendingAutoResume = false;
    if (audio && !audio.paused) audio.pause();
    return;
  }
  if (cmd === 'toggle') {
    togglePlayback();
    return;
  }
  if (cmd === 'next') {
    goNext({ userInitiated: true });
    return;
  }
  if (cmd === 'prev') {
    resetAutoFailureGuard();
    goPrev();
    return;
  }
  if (cmd === 'jump') {
    const idx = Number(evt.value);
    if (Number.isInteger(idx) && idx >= 0 && idx < state.queue.length) {
      playIndex(idx, { autoplay: true });
    }
    return;
  }
  if (cmd === 'volume') {
    const vol = Number(evt.value);
    if (Number.isFinite(vol)) applyHeardVolume(Math.max(0, Math.min(100, Math.round(vol))));
    return;
  }
  if (cmd === 'loop' || cmd === 'auto-continue') {
    const isLoop = cmd === 'loop';
    const current = isLoop ? state.standaloneLoop : state.standaloneAutoContinue;
    const next = parseToggleControlValue(evt.value, current);
    if (next != null) {
      if (isLoop) state.standaloneLoop = next;
      else state.standaloneAutoContinue = next;
      standaloneCtrl.clearStandaloneEndPrefetch();
      renderQueuePanel();
      if (state.standalone && audio && !audio.paused && !audio.ended) prefetchNextTrack();
    }
  }
}

export function applyHostReply(evt = {}) {
  if (!evt || !evt.text) return;
  if (evt.targetClientId && evt.targetClientId !== getClientId()) return;
  if (state.standalone && !evt.targetClientId) return;
  if (evt.targetClientId === getClientId()) {
    markStandaloneDirectSession();
    if (!(playLoadIndex != null && desiredAutoplay)) {
      waitKeepalive.stop({ pause: true });
    }
  }
  appliedSay = String(evt.text || '').trim() || appliedSay;
  hostCtrl.setHostAskPending(false, evt.text);
}

async function resumeAsLeader() {
  if (!audio) return;
  audio.muted = false;
  ensurePlaybackVolume();
  if (!state.queue.length) {
    updatePlayButtons(false);
    return;
  }
  const idx = Math.max(0, Math.min(state.index, state.queue.length - 1));
  state.index = idx;
  if (!state.standalone && idx >= state.queue.length - 1
    && (pendingEndReport || (state.continuePoolActive && audio?.ended && isAudioBoundToCurrentTrack()))) {
    const continued = await reportQueueEnd();
    if (!continued) updatePlayButtons(false);
    return;
  }
  if (!state.standalone && audio?.ended && idx < state.queue.length - 1 && !state.serverPaused) {
    await playIndex(idx + 1, { autoplay: true });
    return;
  }
  const t = state.queue[idx];
  const resumeAt = Number.isFinite(serverProgress) ? Math.max(0, serverProgress) : 0;
  const autoplay = !state.serverPaused;

  if (playLoadIndex === idx + state.offset) return;

  const currentSrc = audio.getAttribute?.('src') || '';
  const targetSrc = qualityCtrl.needsRemoteCompactAudio(t) ? t?._remoteAudioUrl : t?.audioUrl;
  if (currentSrc && targetSrc && currentSrc === targetSrc) {
    audioBoundToken = currentAudioToken();
    setStudioTrack(t);
    if (npBox) npBox.classList.remove('hidden');
    window.dispatchEvent(new CustomEvent('claudio:trackchange', { detail: t }));
    if (resumeAt > 0) seekAudioSafely(resumeAt, t);
    updateSeekBar(resumeAt, Number(audio.duration) || fallbackDurationSec(t));
    renderQueuePanel();
    prefetchNextTrack();
    if (autoplay) {
      const ok = await attemptPlay();
      if (!ok) updatePlayButtons(false);
    } else {
      updatePlayButtons(false);
    }
    return;
  }

  await playIndex(idx, {
    autoplay,
    startAt: resumeAt,
    restart: false,
  });
}

export function applyLeader(leader, { awaitingIdentify = false } = {}) {
  if (state.standalone) {
    state.isFollower = false;
    updatePlayHereButton();
    return;
  }
  if (shouldIgnorePendingAnonLeader(leader, { awaitingIdentify })) return;
  const prevFollower = Boolean(state.isFollower);
  const nextLeader = leader && leader.clientId
    ? {
        clientId: String(leader.clientId),
        kind: leader.kind === 'electron' ? 'electron' : 'pwa',
        claimed: Boolean(leader.claimed),
      }
    : null;
  state.leader = nextLeader;
  const nextFollower = Boolean(nextLeader && nextLeader.clientId !== getClientId());
  state.isFollower = nextFollower;

  if (nextFollower) {
    waitKeepalive.stop({ pause: true });
    setPlayHerePending(false);
    telemetryCtrl.clearActiveSession();
    silenceFollowerAudio();
    dismissBootOverlay();
    syncFollowerStage({ forceTrackEvent: !prevFollower });
    updatePlayHereButton();
    return;
  }

  if (audio) audio.muted = false;
  if (prevFollower) {
    renderedFollowerKey = '';
    resumeAsLeader();
  }
  setPlayHerePending(false);
  updatePlayHereButton();
}

export function applyRemoteProgress(evt = {}) {
  if (state.standalone) return;
  if (!evt || isOwnEcho(evt.origin, getClientId())) return;
  if (typeof evt.currentTime === 'number' && Number.isFinite(evt.currentTime)) {
    serverProgress = Math.max(0, evt.currentTime);
  }
  if (typeof evt.duration === 'number' && Number.isFinite(evt.duration) && evt.duration > 0) {
    state.serverDuration = evt.duration;
  }
  if (typeof evt.paused === 'boolean') {
    state.serverPaused = evt.paused;
  }
  if (!state.isFollower) return;
  silenceFollowerAudio();
  if (typeof evt.index === 'number' && Number.isFinite(evt.index) && state.queue.length) {
    const nextIdx = Math.max(0, Math.min(Math.trunc(evt.index), state.queue.length - 1));
    if (nextIdx !== state.index) {
      state.index = nextIdx;
      syncFollowerStage({ forceTrackEvent: true });
      return;
    }
  }
  const curTrack = currentTrack();
  updateSeekBar(serverProgress, fallbackDurationSec(curTrack));
  window.dispatchEvent(new CustomEvent('claudio:lyric-time', { detail: { currentTime: serverProgress } }));
  updatePlayButtons(state.queue.length > 0 && !state.serverPaused);
}

export function initPlayer() {
  domCache = {};
  isSeeking = false;
  audio     = $('#audio');
  npBox     = $('#now-playing');
  npTitle   = $('#np-title');
  npArtist  = $('#np-artist');

  document.addEventListener('click', markActivated, { capture: true, once: true });
  document.addEventListener('keydown', markActivated, { capture: true, once: true });

  audio.addEventListener('ended', async () => {
    if (primingGesture || state.isFollower || waitKeepalive.isActive()) return;
    if (isPlaceholderAudioSrc(audio.getAttribute('src') || '')) return;
    if (state.queue.length && !isAudioBoundToCurrentTrack()) return;
    telemetryCtrl.settleActiveSession('completed');
    if (state.index < state.queue.length - 1) {
      playIndex(state.index + 1);
      return;
    }
    if (state.queue.length) {
      if (state.standalone) {
        const continued = await standaloneCtrl.continueStandaloneQueue({ reason: 'ended' });
        if (!continued) {
          desiredAutoplay = false;
          updatePlayButtons(false);
        }
      } else {
        const continued = await reportQueueEnd();
        if (!continued && !state.standalone && !state.isFollower
          && state.index >= state.queue.length - 1 && audio?.ended) {
          desiredAutoplay = false;
          pendingAutoResume = false;
          state.serverPaused = true;
          updatePlayButtons(false);
          reportProgress(true);
        }
      }
      return;
    }
    if (!state.standalone && !state.isFollower && state.continuePoolActive) {
      await recoverEmptyQueueFromPool();
      return;
    }
    npBox.classList.add('hidden');
    syncToServer(state.index, { paused: true, ended: true });
  });

  audio.addEventListener('error', () => {
    if (primingGesture || state.isFollower || waitKeepalive.isActive()) return;
    if (isPlaceholderAudioSrc(audio.getAttribute('src') || '')) return;
    if (!isAudioBoundToCurrentTrack()) return;
    if (playLoadIndex === state.index + state.offset) playLoadIndex = null;
    handleTrackFailure({
      reason: '音频加载失败',
      canRefresh: true,
      autoplay: desiredAutoplay,
      startAt: desiredStartAt,
    });
  });

  audio.addEventListener('playing', () => {
    if (primingGesture || state.isFollower || waitKeepalive.isActive()) return;
    desiredAutoplay = true;
    pendingAutoResume = false;
    resetAutoFailureGuard({ clearRefreshed: true });
    prefetchNextTrack();
  });

  audio.addEventListener('play', () => {
    if (primingGesture || waitKeepalive.isActive()) return;
    if (state.isFollower) {
      silenceFollowerAudio();
      return;
    }
    desiredAutoplay = true;
    pendingAutoResume = false;
    state.serverPaused = false;
    syncToServer(state.index, { paused: false });
    reportProgress(true);
    updatePlayButtons(true);
    const cur = currentTrack();
    if (!cur?.isTts) {
      clearAlert();
      telemetryCtrl.startTelemetrySession(cur);
    }
  });

  audio.addEventListener('pause', () => {
    if (primingGesture || state.isFollower || waitKeepalive.isActive()) return;
    if (isPlaceholderAudioSrc(audio.getAttribute('src') || '')) return;
    if (shouldSkipEndedPauseSync({ audioEnded: audio.ended, index: state.index, queueLength: state.queue.length })
      || (audio.ended && state.standalone && standaloneCtrl.canStandaloneContinueAtEnd())) {
      return;
    }
    const deferTailPause = !state.standalone
      && state.continuePoolActive
      && audio.ended
      && state.queue.length > 0
      && state.index >= state.queue.length - 1;
    if (!deferTailPause) updatePlayButtons(false);
    if (suppressPauseSync) return;
    if (audio.ended && state.queue.length && state.index >= state.queue.length - 1) {
      if (deferTailPause) {
        if (isAudioBoundToCurrentTrack()) {
          const endIndex = state.index;
          const endOffset = state.offset;
          const endKey = trackKey(state.queue[endIndex]);
          reportQueueEnd().then(continued => {
            if (!continued && !state.standalone && !state.isFollower
              && state.index === endIndex && state.offset === endOffset
              && trackKey(state.queue[state.index]) === endKey && audio.ended) {
              desiredAutoplay = false;
              pendingAutoResume = false;
              state.serverPaused = true;
              updatePlayButtons(false);
              reportProgress(true);
            }
          });
        }
        return;
      }
      desiredAutoplay = false;
      pendingAutoResume = false;
      state.serverPaused = true;
      if (isAudioBoundToCurrentTrack()) reportQueueEnd();
      reportProgress(true);
      return;
    }
    desiredAutoplay = false;
    pendingAutoResume = false;
    state.serverPaused = true;
    syncToServer(state.index, { paused: true, ended: Boolean(audio.ended) });
    reportProgress(true);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!pendingAutoResume || state.isFollower || !desiredAutoplay || !audio?.paused) return;
    if (!hasRealAudioSrc()) return;
    pendingAutoResume = false;
    attemptPlay();
  });
  window.addEventListener('pagehide', () => waitKeepalive.stop({ pause: true }));

  consolePlayBtn = $('[data-console-control="play-pause"]');
  consoleFavoriteBtn = $('[data-console-control="favorite"]');
  queueList = $id('queue-list');
  npSeek = $id('np-seek');
  npTimeCur = $id('np-time-cur');
  npTimeDur = $id('np-time-dur');
  npVol = $id('np-vol');
  applyLocalVolume();

  if (queueList) {
    queueList.addEventListener('click', e => {
      const btn = e.target?.dataset?.idx != null ? e.target : e.target?.closest?.('[data-idx]');
      if (!btn) return;
      handleQueueItemClick(Number(btn.dataset.idx));
    });
  }

  audio.addEventListener('timeupdate', () => {
    if (state.isFollower || waitKeepalive.isActive()) return;
    updateSeekBar(audio.currentTime, audio.duration);
    reportProgress();
    if (Number.isFinite(audio.duration) && audio.duration > 0 && (audio.duration - audio.currentTime) <= 30) {
      prefetchNextTrack();
    }
  });
  audio.addEventListener('durationchange', () => {
    if (state.isFollower || waitKeepalive.isActive()) return;
    updateSeekBar(audio.currentTime, audio.duration);
  });
  audio.addEventListener('loadedmetadata', () => {
    if (state.isFollower || waitKeepalive.isActive()) return;
    updateSeekBar(audio.currentTime, audio.duration);
  });
  audio.addEventListener('seeked', () => {
    if (state.isFollower || waitKeepalive.isActive()) return;
    reportProgress(true);
  });

  if (npSeek) {
    const commitSeek = () => {
      if (!isSeeking) return;
      isSeeking = false;
      if (!state.isFollower && Number.isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = (Number(npSeek.value) / 100) * audio.duration;
      }
    };
    npSeek.addEventListener('pointerdown', () => {
      if (!state.isFollower) isSeeking = true;
    });
    npSeek.addEventListener('pointerup', commitSeek);
    npSeek.addEventListener('pointercancel', commitSeek);
    npSeek.addEventListener('change', commitSeek);
    npSeek.addEventListener('input', () => {
      if (state.isFollower || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
      const previewTime = (Number(npSeek.value) / 100) * audio.duration;
      updateSeekBar(previewTime, audio.duration, { fromUser: true });
      if (!isSeeking) audio.currentTime = previewTime;
    });
  }

  if (npVol) {
    npVol.addEventListener('input', () => {
      const volume = Number(npVol.value);
      audio.volume = volume / 100;
      syncVolumeChrome(volume);
      writeLocalVolume(volume);
      reportProgress(true);
      telemetryCtrl.scheduleVolumeTelemetry(volume);
    });
  }

  playHereBtn = $('#play-here-btn');
  if (playHereBtn) {
    playHereBtn.addEventListener('click', () => {
      markActivated();
      if (iAmClaimedLeader()) {
        requestPlaybackHere(false);
        updatePlayHereButton();
        return;
      }
      setPlayHerePending(true);
      requestPlaybackHere(true);
      updatePlayHereButton();
      primePlaybackInGesture();
    });
    updatePlayHereButton();
  }

  bindConsoleControls();
  telemetryCtrl.bindFeedback();
  qualityCtrl.bindQualityPicker();
  hostCtrl.bindIntentForm();
  hostCtrl.bindHostAskForm();
  hostCtrl.bindScenePills();
  updatePlayButtons(false);
  paintHostChrome();
  startEditionClock();

  bootOverlay = $id('boot-overlay');
  bootBtn = $id('boot-btn');
  if (bootBtn) {
    bootBtn.addEventListener('click', () => {
      markActivated();
      dismissBootOverlay();
      const plan = externalUnlockPlan({ queue: state.queue, index: state.index });
      if (plan.dialog) setConsoleDialog(plan.dialog);
      if (plan.playIndex != null) {
        const resume = hasRealAudioSrc() && state.index === plan.playIndex;
        playIndex(plan.playIndex, {
          autoplay: true,
          resume,
          startAt: state.standalone ? 0 : serverProgress,
        });
      }
    });
  }

  window.addEventListener('claudio:queue-replace', e => {
    const queue = Array.isArray(e.detail) ? e.detail : [];
    if (!queue.length) return;
    standaloneCtrl.bumpGeneration();
    resetAutoFailureGuard({ clearRefreshed: true });
    invalidateInFlightPlayLoad();
    state.queue = queue;
    state.index = 0;
    state.offset = 0;
    renderQueuePanel();
    playIndex(0);
  });

  window.addEventListener('claudio:view-shown', e => {
    if (e.detail === 'player') hostCtrl.hydrateMemoryContext({ hasServerVolume: true });
  });
  window.addEventListener('claudio:pixel-host', () => hostCtrl.updatePixelHost());
  hostCtrl.updatePixelHost();

  bootCurrent();
}

export async function syncFromServer(options = {}) {
  return bootCurrent(options);
}

async function bootCurrent({ silent = false, keepOverlay = false } = {}) {
  if (location.protocol === 'file:') return;
  if (state.standalone && (state.queue.length > 0 || isStandaloneDirectSession())) return;

  try {
    const r = await fetch('/api/now');
    if (!r.ok) return;
    const data = await r.json();
    if (state.standalone && (state.queue.length > 0 || isStandaloneDirectSession())) return;
    const prevQueueLength = state.queue.length;
    const prevTrack = prevQueueLength ? state.queue[state.index] : null;
    const prevAbsoluteIndex = prevQueueLength ? state.index + state.offset : -1;
    const prevTrackKey = prevQueueLength ? trackKey(prevTrack) : '';
    const wasAudioBound = isAudioBoundToCurrentTrack();
    const wasAudioEnded = Boolean(audio?.ended);
    const wasPlaying = Boolean(audio && !audio.paused && !audio.ended && hasRealAudioSrc());
    const wasDesiredAutoplay = desiredAutoplay;
    const nextQueue = Array.isArray(data.queue) ? data.queue : [];
    const nextOffset = data.queueOffset || 0;
    const nextIndex = nextQueue.length
      ? Math.max(0, Math.min(Number.isFinite(data.index) ? data.index : 0, nextQueue.length - 1))
      : 0;
    const nextAbsoluteIndex = nextQueue.length ? nextIndex + nextOffset : -1;
    const nextTrackKey = nextQueue.length ? trackKey(nextQueue[nextIndex]) : '';

    state.offset = nextOffset;
    activeAgent = data.activeAgent || null;
    if (data.scene) paintScene(data.scene);
    paintHostChrome();
    if ('continuePool' in data) {
      standaloneCtrl.recordGlobalContinuePool(data.continuePool);
    }
    rememberQueueMeta(
      state.standalone
        ? { ...data, continuePool: standaloneCtrl.effectiveBootPool(data.continuePool) }
        : data,
    );
    if (Number.isFinite(data.volume)) applyHeardVolume(data.volume);
    else ensurePlaybackVolume();
    hostCtrl.hydrateMemoryContext({ hasServerVolume: data.volumeExplicit === true });

    const apiProgress = Number(data.currentTime) || 0;
    serverProgress = resolveBootProgress({
      prevQueueLength,
      prevAbsoluteIndex,
      prevTrackKey,
      nextQueueLength: nextQueue.length,
      nextAbsoluteIndex,
      nextTrackKey,
      localProgress: serverProgress,
      apiProgress,
    });
    if (Number.isFinite(data.duration) && data.duration > 0) state.serverDuration = data.duration;
    state.serverPaused = data.paused === true;
    const plan = planExternalBoot({ queue: data.queue, paused: data.paused === true });
    if (plan.dialog) setConsoleDialog(plan.dialog);
    if (!keepOverlay) dismissBootOverlay();
    if (!nextQueue.length) {
      if (activeEmptyRecoverPromise) return;
      if (shouldRecoverEmptyQueueFromPool({
        standalone: state.standalone,
        isFollower: state.isFollower,
        continuePoolActive: state.continuePoolActive,
        remoteQueueLength: 0,
        hadActivePlayback: wasPlaying || wasDesiredAutoplay || (wasAudioEnded && wasAudioBound),
      })) {
        await recoverEmptyQueueFromPool();
        return;
      }
      state.queue = [];
      state.index = 0;
      if (data.lastSay) {
        appliedSay = data.lastSay;
        setConsoleDialog(data.lastSay);
      }
      renderQueuePanel();
      return;
    }
    const sameTrack = prevQueueLength > 0
      && prevAbsoluteIndex === nextAbsoluteIndex
      && Boolean(prevTrackKey)
      && prevTrackKey === nextTrackKey;
    if (sameTrack && prevTrack) {
      const merged = nextQueue[nextIndex];
      if (merged && merged !== prevTrack) {
        for (const field of ['audioUrl', '_audioFetchedAt', 'audioQuality', '_remoteAudioUrl', '_remoteAudioQuality', '_remoteAudioFetchedAt']) {
          if (merged[field] == null && prevTrack[field] != null) merged[field] = prevTrack[field];
        }
      }
    }
    state.queue = nextQueue;
    state.index = nextIndex;
    const t = state.queue[state.index];
    if (t) {
      setStudioTrack(t);
      npBox.classList.remove('hidden');
    }
    if (data.lastSay && (!state.standalone || !appliedSay)) {
      setHostLineText(data.lastSay);
    }
    if (state.isFollower) {
      syncFollowerStage();
      return;
    }
    renderQueuePanel();
    if (pendingEndReport) {
      if (shouldFlushPendingEnd(pendingEndReport, data, trackKey)) {
        const continued = await reportQueueEnd();
        if (!continued) updatePlayButtons(false);
        return;
      }
      pendingEndReport = null;
    }
    if (shouldRecoverEndedTailOnSync({
      standalone: state.standalone,
      isFollower: state.isFollower,
      continuePoolActive: state.continuePoolActive,
      audioEnded: wasAudioEnded,
      audioBound: wasAudioBound,
      prevAbsoluteIndex,
      prevTrackKey,
      remote: data,
    }, trackKey)) {
      const continued = await reportQueueEnd();
      if (!continued) updatePlayButtons(false);
      return;
    }
    if (sameTrack && wasAudioBound && wasPlaying && !state.serverPaused) {
      prefetchNextTrack();
      return;
    }
    await playIndex(state.index, {
      autoplay: state.standalone ? false : plan.play,
      startAt: state.standalone ? 0 : serverProgress,
    });
  } catch (err) {
    if (!silent) showAlert(`无法连接服务：${err.message}`);
  }
}
