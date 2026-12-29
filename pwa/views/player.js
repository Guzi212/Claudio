// Player 视图 · 外部电台播放控制与队列展示。
// 入口：initPlayer() — 在 DOM 就绪后调用一次。
// 对外：applyRuntime(runtime) — 让 app.js 把 WS 推来的 runtime 同步进来。
import { showAlert, clearAlert, toast } from './ui.js';
import { planExternalPlayback } from '../external-playback.js';
import { claimPlayLoad, isOwnEcho, planRuntimeSync } from '../runtime-sync.js';
import {
  collectExcludeTrackIds,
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
  trimStandaloneQueue,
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
import { wantsPlaybackHere, requestPlaybackHere } from '../leader-claim.js';
import { detectStandaloneMobile, detectClientKind, detectClientOrigin } from '../mobile-mode.js';
import { hostSprite, PIXEL_HOST_SPRITES, readPixelHostEnabled } from '../host-mood.js';
import { SILENT_UNLOCK_WAV, isPlaceholderAudioSrc, createWaitKeepalive } from '../wait-keepalive.js';

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 播放音质六档，从高到低；上游没有 viper_tape / super（假档）和魔法音质。
const QUALITY_OPTIONS = [
  { q: 'viper_clear', label: '超清',      hint: '约 130 MB/首' },
  { q: 'viper_atmos', label: '全景声',    hint: '约 42 MB/首'  },
  { q: 'high',        label: 'Hi-Res',    hint: '约 29 MB/首'  },
  { q: 'flac',        label: '无损 FLAC', hint: '约 28 MB/首'  },
  { q: '320',         label: '高品 320k', hint: '约 16 MB/首'  },
  { q: '128',         label: '标准 128k', hint: '约 6 MB/首'   },
];
const QUALITY_LABEL = Object.fromEntries(QUALITY_OPTIONS.map(o => [o.q, o.label]));

export { TRACK_PROVIDER_LABELS, trackProviderLabel };

const $ = sel => document.querySelector(sel);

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

let bootOverlay = null;
let bootBtn = null;
let playHereBtn = null;
// 点过「在此设备播放」等待服务端确认时置真，防重复点击；
// leader 广播到达后清掉；超时未确认自动恢复可点，避免一直禁用。
let playHerePending = false;
let playHerePendingTimer = null;

function iAmClaimedLeader() {
  return Boolean(
    state.leader && state.leader.clientId === getClientId() && state.leader.claimed
  );
}

function setPlayHerePending(pending) {
  playHerePending = pending;
  if (playHerePendingTimer) {
    clearTimeout(playHerePendingTimer);
    playHerePendingTimer = null;
  }
  if (pending) {
    // 请求在途或离线没走通时，8 秒后自动放手让用户可重试。
    playHerePendingTimer = setTimeout(() => {
      playHerePending = false;
      playHerePendingTimer = null;
      updatePlayHereButton();
    }, 8000);
  }
}

// 顶部「在此设备播放 / 归还播放权」按钮的显示与文案：
// follower（别的客户端在出声）→ 显示「在此设备播放」；
// 本端显式认领着 → 显示「归还播放权」（交回默认选举，不一定回电脑）；
// 本端是默认选举出的 leader（没人认领）→ 隐藏，不打扰。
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
    playHereBtn.textContent = '正在切换…';
    return;
  }
  playHereBtn.disabled = false;
  playHereBtn.textContent = iAmClaimedLeader() ? '归还播放权' : '在此设备播放';
}

const LOSSLESS_QUALITIES = new Set(['viper_clear', 'viper_atmos', 'high', 'flac']);
const REMOTE_COMPACT_QUALITY = '128';
let primingGesture = false;
let manualQualitySelected = false;
let currentQuality = 'flac';
let qualitySwitchToken = 0;
// 手机独立端提交点歌或收到定向推歌/播控/文字回复后置真并写入同标签页 sessionStorage，
// 避免断线重连或后台标签页重载时早到的桌面 hello / /api/now 覆盖本机状态。
let standaloneDirectStateReceived = readStandaloneDirectState();

function isStandaloneDirectSession() {
  return standaloneDirectStateReceived || hostAskPending || readStandaloneDirectState();
}

function markStandaloneDirectSession() {
  standaloneDirectStateReceived = true;
  writeStandaloneDirectState();
}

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

function isRemotePlaybackClient() {
  try {
    const loc = globalThis.location;
    if (!loc || (loc.protocol !== 'http:' && loc.protocol !== 'https:')) return false;
    const host = String(loc.hostname || '').toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]';
  } catch {
    return false;
  }
}

function needsRemoteCompactAudio(track) {
  if (!isRemotePlaybackClient() || manualQualitySelected) return false;
  if (!track || track.isTts) return false;
  const id = String(track.kugouId || track.id || '').trim();
  if (!id) return false;
  const q = String(track.audioQuality || '').trim().toLowerCase();
  if (q) return LOSSLESS_QUALITIES.has(q);
  const rawUrl = String(track.audioUrl || '').trim();
  if (rawUrl) return /\.flac(?:$|[?&%])/i.test(rawUrl);
  // 懒解析曲目（如续播池返回 audioUrl: null 且无初始 audioQuality）按当前目标音质一致判定，
  // 避免远程手机首曲误拉无损 FLAC 及预取后 compact 状态翻转错失锁屏同步快路径。
  return LOSSLESS_QUALITIES.has(String(currentQuality || 'flac').toLowerCase());
}

// 「在此设备播放」点击帧内必须完成的事：
// iOS Safari 的自动播放解锁只信手势帧内同步调 audio.play()，
// 不能先 await 网络请求，也不能被 follower 的 play 监听当场 pause 掉。
// 用极短静音 WAV 在手势帧内立刻解锁元素；真正出声等成为 leader 后切到目标直链再播。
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
    // 浏览器仍拒绝（Safari 严格模式）：亮遮罩当显式第二步，
    // 用户点「点击开声」时同一手势帧直接 play，且已认领着、出声即来。
    if (err?.name === 'NotAllowedError') showUnlockOverlay();
  } finally {
    primingGesture = false;
    // play() await 期间可能已被服务端授予 leader 并解静音；
    // 只在仍是 follower 时才把静音改回去。
    if (state.isFollower) audio.muted = wasMuted;
  }
}
let activeAgent = null;
let wsConnected = true;
let activeSession = null;
let volumeReportTimer = null;
let appliedSay = '';
let lastReason = '';
let queuedAt = '';
let lastProgressAt = 0;
const feedbackByTrack = new Map();
const favoriteState = new Map();
let favoriteCheckToken = 0;
// 本次启动是否已套用作息建议音量；之后服务端的默认音量不该再把它盖回去。
let adaptiveVolumeApplied = false;

let hostFlash = null;
let hostFlashTimer = null;
let hostLoadingCount = 0;
let hostPlaying = false;
let lastPixelSpriteSrc = '';

function updatePixelHost() {
  const enabled = readPixelHostEnabled();
  const nextSrc = hostSprite({
    playing: hostPlaying,
    loading: hostLoadingCount > 0,
    queueEmpty: state.queue.length === 0,
    flash: hostFlash,
  });
  const spriteEl = document.getElementById('pixel-host-sprite');
  if (spriteEl && spriteEl.getAttribute('src') !== nextSrc) {
    spriteEl.setAttribute('src', nextSrc);
    if (lastPixelSpriteSrc && typeof spriteEl.animate === 'function'
      && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      spriteEl.animate(
        [
          { opacity: 0.72, transform: 'translateY(4px) scale(0.96)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 200, easing: 'cubic-bezier(.2, .8, .2, 1)' },
      );
    }
    lastPixelSpriteSrc = nextSrc;
  }
  const waitingEl = document.getElementById('pixel-host-waiting');
  if (waitingEl) {
    const waitSrc = enabled ? PIXEL_HOST_SPRITES.wave : PIXEL_HOST_SPRITES.head;
    if (waitingEl.getAttribute('src') !== waitSrc) {
      waitingEl.setAttribute('src', waitSrc);
    }
  }
}

function triggerHostFlash(kind) {
  hostFlash = kind;
  clearTimeout(hostFlashTimer);
  hostFlashTimer = setTimeout(() => {
    hostFlash = null;
    hostFlashTimer = null;
    updatePixelHost();
  }, 1200);
  updatePixelHost();
}

function setHostLoading(delta) {
  hostLoadingCount = Math.max(0, hostLoadingCount + delta);
  updatePixelHost();
}

let audio, npBox, npTitle, npArtist, consolePlayBtn, consoleFavoriteBtn, queueList, npSeek, npTimeCur, npTimeDur, npVol;

function fmtTime(s) {
  if (!isFinite(s) || s < 0) return '0:00';
  const m = Math.floor(s / 60);
  const sec = String(Math.floor(s % 60)).padStart(2, '0');
  return `${m}:${sec}`;
}

function updateSeekBar(cur, dur) {
  const pct = dur > 0 ? (cur / dur) * 100 : 0;
  if (npSeek) {
    const fill = `${pct.toFixed(2)}%`;
    npSeek.style.setProperty('--seek-pct', fill);
    npSeek.style.setProperty('--fill', fill);
    npSeek.value = pct;
  }
  if (npTimeCur) npTimeCur.textContent = fmtTime(cur);
  if (npTimeDur) npTimeDur.textContent = fmtTime(dur);
}

// 成功出过一次声之后就是 true。遮罩只在 play() 返回 NotAllowedError 时才盖上。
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
let standaloneQueueGeneration = 0;
let standaloneContinueInFlight = null;
let standaloneEndPrefetch = null;
let lastGlobalContinuePool = null;
let lastGlobalContinuePoolDefSig = '';
let lastDedicatedContinuePool = null;
let lastDedicatedContinuePoolDefSig = '';
let activeStandaloneContinuePoolScope = 'global';
function markActivated() { userActivated = true; }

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

// 替换整条队列时使旧队列在途取链失效，避免新旧队列同为 index 0 触发 claimPlayLoad(0, 0) 死锁。
function invalidateInFlightPlayLoad() {
  playLoadIndex = null;
  activePlayLoadSeq = ++playLoadSeq;
  suppressPauseSync = false;
}

function trackResolvableId(track) {
  if (!track || track.isTts) return '';
  return String(track.kugouId || track.id || '').trim();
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
  bootBtn.textContent = '▶ 点击开声';
  bootOverlay.classList.remove('hidden');
}

async function attemptPlay({ expectedSeq = null } = {}) {
  if (!audio || state.isFollower) return false;
  audio.muted = false;
  ensurePlaybackVolume();
  try {
    // 注意：必须在进入任何 await 之前同步调用 audio.play()，
    // 这样在 ended/手势快路径里调用 attemptPlay() 时可保住移动端锁屏/后台音频会话。
    await audio.play();
    pendingAutoResume = false;
    const outcome = planPlayError(null);
    if (outcome.userActivated) markActivated();
    if (!outcome.showOverlay) dismissBootOverlay();
    return true;
  } catch (err) {
    // 被新切歌打断的旧 play() 静默忽略，不弹报错横幅。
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
    npVol.style.setProperty('--vol-pct', `${volume}%`);
    npVol.style.setProperty('--fill', `${volume}%`);
  }
  const out = document.getElementById('np-vol-out');
  if (out) out.textContent = String(volume);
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
// clientId 会跟着广播回来；这份页面看到自己的 origin 就不再改播放。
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

// 空队列且续播池活跃时的自动恢复：复用同请求 promise、最多 3 次退避，避免误停在 queue=[] + paused=true。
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
      if (res?.ok && res.continued === false && !res.stale) {
        break;
      }
      if (attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
      }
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

// 队尾结束上报：带同请求复用、最多 2 次退避重试（含同位置瞬态 stale），以及 WS 漏广播时的 HTTP 回拉兜底。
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
        if (attempt < 2) {
          await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
        }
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

function clearStandaloneEndPrefetch() {
  standaloneEndPrefetch = null;
}

function continuePoolDefSignature(pool) {
  if (!pool) return 'null';
  return [
    pool.setAt || '',
    pool.size ?? pool.tracks?.length ?? 0,
    pool.loop ? '1' : '0',
    pool.shuffle ? '1' : '0',
    pool.name || '',
  ].join('|');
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

// 手机独立端播放队尾最后一首期间提前预取下一批续播曲目及首曲直链（或确认空池后预热本地循环首曲），
// 让 ended 触发时能在同一同步调用栈内直接换 src + audio.play()，保住锁屏后台音频会话且不闪报 paused。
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
    const resolvedScope = syncStandaloneContinuePoolFromResponse(data);
    entry.poolScope = resolvedScope;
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
  // 单曲队列播放失败时不再对着同一首坏曲盲目自循环，交由错误提示止损。
  if (reason === 'error' && loopIdx === state.index) return null;
  clearStandaloneEndPrefetch();
  return playIndex(loopIdx, { autoplay: true, restart: true, outcomeHint });
}

// 手机独立端队尾续播与兜底列表循环：
// 1. 若队尾预取已就绪（有续播批或已确认空池/关闭自动续播），在首个 await 之前同步发起 playIndex 命中锁屏快路径；
// 2. 若预取仍在途或尚未发起，则等待预取/向 /api/runtime/continue 按本机 clientId 隔离拉取下一批不重复曲目；
// 3. 当后端续播池为空、耗尽、关闭或网络失败时，自动降级为前端本地列表循环（回到首支非 TTS 歌曲继续播放）。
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

    // 同步快路径 A：队尾续播批次已预取就绪 → 零前置 await 直接追加并切歌起播。
    if (state.standaloneAutoContinue && prefetched?.status === 'ready' && prefetched.tracks.length) {
      const playPromise = applyStandaloneContinueBatch(prefetched.tracks, { outcomeHint });
      await playPromise;
      return true;
    }

    // 同步快路径 B：未开自动续播，或预取已确认续播池为空/耗尽 → 零前置 await 直接本地列表循环。
    if (!state.standaloneAutoContinue || prefetched?.status === 'empty') {
      const loopPromise = playStandaloneLoopFallback({ reason, outcomeHint });
      if (!loopPromise) return false;
      await loopPromise;
      return true;
    }

    // 异步回退路径：等待在途预取或立即发起 /api/runtime/continue 拉取。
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
    standaloneContinueEnabled: canStandaloneContinueAtEnd(),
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
      ? await continueStandaloneQueue({ reason: 'error' })
      : await reportQueueEnd();
    if (!continued && state.index >= state.queue.length - 1) showAlert(reason);
    return continued;
  }
  showAlert(reason);
  return false;
}

function setConsoleDialog(text) {
  // 主持人口播只认 lastSay。接下来播放 / 回到电台 这类切歌提示不写进 #host-line。
  const el = document.getElementById('console-dialog-text');
  if (!el || !text) return;
  el.textContent = text.length > 72 ? `${text.slice(0, 70)}…` : text;
}

function editionLabelFor(date = new Date()) {
  const hour = date.getHours();
  if (hour >= 5 && hour < 11) return '清晨场';
  if (hour >= 11 && hour < 14) return '午间场';
  if (hour >= 14 && hour < 17) return '下午场';
  if (hour >= 17 && hour < 21) return '傍晚场';
  return '深夜场';
}

// Ink palette follows the same hour bands as the edition label.
function daypartFor(date = new Date()) {
  const hour = date.getHours();
  if (hour >= 5 && hour < 11) return 'dawn';
  if (hour >= 11 && hour < 14) return 'noon';
  if (hour >= 14 && hour < 17) return 'afternoon';
  if (hour >= 17 && hour < 21) return 'dusk';
  return 'night';
}

function paintEdition() {
  const now = new Date();
  const el = document.getElementById('edition-label');
  if (el) el.textContent = editionLabelFor(now);
  const daypart = daypartFor(now);
  const root = document.documentElement;
  if (root.dataset.daypart !== daypart) root.dataset.daypart = daypart;
  const symbol = document.getElementById('edition-symbol');
  if (symbol) symbol.setAttribute('href', daypart === 'night' ? '#moon' : '#sun');
}

let inkedTrackKey = '';
// One-shot fade on track change; Web Animations keeps it on the compositor without forcing a reflow.
function inkInTrack(track) {
  const key = `${track?.title || ''}\0${track?.artist || ''}`;
  if (key === inkedTrackKey) return;
  const first = inkedTrackKey === '';
  inkedTrackKey = key;
  if (first || typeof Element.prototype.animate !== 'function') return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const timing = { duration: 300, easing: 'cubic-bezier(.2, .7, .2, 1)' };
  document.getElementById('np-cover')?.animate(
    [{ opacity: 0.35, transform: 'scale(1.015)' }, { opacity: 1, transform: 'none' }], timing);
  document.querySelector('#now-playing .track-info')?.animate(
    [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], timing);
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
  const agentName = activeAgent?.name || 'Claudio';
  const agentNameEl = document.getElementById('host-agent-name');
  if (agentNameEl) agentNameEl.textContent = agentName;
  const roleChipEl = document.getElementById('host-role-chip');
  if (roleChipEl) {
    roleChipEl.textContent = '电台主持人';
  }
  const footerStatusEl = document.getElementById('footer-agent-status');
  if (footerStatusEl) {
    footerStatusEl.textContent = wsConnected ? `${agentName} 在线` : `${agentName} 离线`;
    footerStatusEl.closest('.connection')?.classList.toggle('is-offline', !wsConnected);
  }

  const line = document.getElementById('host-line');
  const time = document.getElementById('host-time');
  if (line) {
    const text = String(appliedSay || '').trim();
    if (text) line.textContent = text;
    else if (!state.queue.length) line.textContent = '我在。让我挑一首适合现在的歌。';
    else line.textContent = '';
  }
  if (!time) return;
  if (queuedAt) {
    const when = new Date(queuedAt);
    if (!Number.isNaN(when.getTime())) {
      const hh = String(when.getHours()).padStart(2, '0');
      const mm = String(when.getMinutes()).padStart(2, '0');
      time.hidden = false;
      time.textContent = `· ${hh}:${mm} 点歌`;
      return;
    }
  }
  if (!state.queue.length) {
    time.hidden = false;
    time.textContent = wsConnected ? '· 在线' : '· 离线';
    return;
  }
  time.hidden = true;
  time.textContent = '';
}

export function applyConnectionState(connected) {
  wsConnected = Boolean(connected);
  paintHostChrome();
}

function paintTrackProvider(track) {
  const el = document.getElementById('np-provider');
  if (!el) return;
  const label = trackProviderLabel(track);
  el.textContent = label;
  el.hidden = !label;
}

function paintAudioQuality(track) {
  const el = document.getElementById('np-quality');
  if (!el) return;
  // 角标显示实际拿到的档（回落时显示真实值，不显示用户想要的档）
  const q = String(track?.audioQuality || '').toLowerCase();
  const label = QUALITY_LABEL[q] || '';
  el.textContent = label;
  el.hidden = !label;
}

// ────── 播放页音质切换 ──────
function qualityMenuItems() {
  const actual = String(currentTrack()?.audioQuality || '').toLowerCase();
  return QUALITY_OPTIONS.map(o => ({
    ...o,
    current: o.q === currentQuality,
    actual: o.q === actual,
  }));
}

function renderQualityMenu() {
  const menu = document.getElementById('np-quality-menu');
  if (!menu) return;
  menu.innerHTML = '';
  for (const it of qualityMenuItems()) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'quality-option' + (it.current ? ' current' : '');
    const name = document.createElement('span');
    name.className = 'q-name';
    name.textContent = `${it.current ? '✓ ' : ''}${it.label}`;
    const meta = document.createElement('span');
    meta.className = 'q-meta';
    meta.textContent = it.hint + (it.actual ? ' · 实际' : '');
    btn.append(name, meta);
    btn.addEventListener('click', () => {
      closeQualityMenu();
      switchPlaybackQuality(it.q);
    });
    li.append(btn);
    menu.appendChild(li);
  }
}

function closeQualityMenu() {
  const menu = document.getElementById('np-quality-menu');
  const btn = document.getElementById('np-quality-btn');
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function toggleQualityMenu() {
  const menu = document.getElementById('np-quality-menu');
  const btn = document.getElementById('np-quality-btn');
  if (!menu || !btn) return;
  const opening = menu.hidden;
  if (opening) {
    renderQualityMenu();
    menu.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
  } else {
    closeQualityMenu();
  }
}

// 无缝换 src：保持 currentTime，原本在播就续播。换 src 会先触发一次 pause，
// suppressPauseSync 挡住它，等 play / 超时再放开。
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
      if (autoplay) {
        audio.play().then(done).catch(done);
      } else {
        done();
      }
    };
    const timer = setTimeout(done, 8000); // 兜底：加载卡住也别永远压住 pause 同步
    audio.addEventListener('loadedmetadata', onMeta, { once: true });
    audio.addEventListener('canplay', onMeta, { once: true });
    audioBoundToken = currentAudioToken();
    audio.src = src;
    audio.load();
  });
}

// 切换音质：立刻作用于正在播的这首——重新取直链、seek 回切换前位置。
// 新档整链拿不到 → 保持原播放并报错；拿到但低于目标 → 标实际档并提示回落。
export async function switchPlaybackQuality(q, { track = null } = {}) {
  const opt = QUALITY_OPTIONS.find(o => o.q === q);
  if (!opt) return { ok: false, error: 'unknown quality' };
  manualQualitySelected = true;
  const token = ++qualitySwitchToken;

  // 目标档写进设置（后续新解析沿用）。失败不阻塞本次切换。
  try {
    await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playback_quality: q }),
    });
    currentQuality = q;
  } catch { /* 设置写失败不挡切换 */ }

  const t = track || currentTrack();
  if (!t || !t.kugouId) {
    toast('当前没有在播曲目，新档位从下一首生效');
    return { ok: true, applied: q, deferred: true };
  }

  const resumeAt = Number.isFinite(audio?.currentTime) ? audio.currentTime : 0;
  const wasPlaying = Boolean(audio && !audio.paused && !audio.ended);
  const resolved = await resolveTrackUrl(t.kugouId, q);
  if (token !== qualitySwitchToken) return { ok: false, cancelled: true };
  if (!resolved?.url) {
    showAlert(`切到「${opt.label}」失败：所有档位都拿不到，保持原档`);
    return { ok: false, error: 'resolve failed' };
  }

  t.audioUrl = resolved.url;
  t.audioQuality = resolved.audioQuality || q;
  t._audioFetchedAt = Date.now();
  delete t._remoteAudioUrl;
  delete t._remoteAudioQuality;
  delete t._remoteAudioFetchedAt;
  paintAudioQuality(t);
  const actualLabel = QUALITY_LABEL[t.audioQuality] || t.audioQuality;

  if (audio) {
    await seamlessSrcChange(resolved.url, resumeAt, { autoplay: wasPlaying });
    if (token !== qualitySwitchToken) return { ok: false, cancelled: true };
  }
  prefetchNextTrack();
  if (t.audioQuality !== q) {
    toast(`已回落到 ${actualLabel}（该曲无「${opt.label}」）`);
  }
  return { ok: true, applied: t.audioQuality, requested: q, resumedAt: resumeAt };
}

function bindQualityPicker() {
  const btn = document.getElementById('np-quality-btn');
  if (!btn) return;
  btn.addEventListener('click', e => {
    e.stopPropagation();
    toggleQualityMenu();
  });
  document.addEventListener('click', e => {
    const picker = e.target.closest?.('.quality-picker');
    if (!picker) closeQualityMenu();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeQualityMenu();
  });
  // 读当前设置档，给菜单打勾
  fetch('/api/settings').then(r => r.ok ? r.json() : null).then(s => {
    const q = String(s?.playback_quality || 'flac').toLowerCase();
    if (QUALITY_LABEL[q]) currentQuality = q;
  }).catch(() => {});
}

function paintCover(track) {
  const img = document.getElementById('np-cover-img');
  const fallback = document.getElementById('np-cover-fallback');
  const title = document.getElementById('np-cover-title');
  const artist = document.getElementById('np-cover-artist');
  if (title) title.textContent = track?.title || '';
  if (artist) artist.textContent = track?.artist || '';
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
  if (img.getAttribute('src') !== cover) img.src = cover;
  img.hidden = false;
  if (fallback) fallback.hidden = true;
}

function paintTrackReason(track) {
  const el = document.getElementById('track-reason');
  if (!el) return;
  const own = String(track?.reason || '').trim();
  const text = own || (track && track === currentTrack() ? String(lastReason || '').trim() : '');
  if (!text) {
    el.textContent = '';
    el.hidden = true;
    return;
  }
  el.textContent = text;
  el.hidden = false;
}

function trackFeedbackKey(track) {
  if (!track) return '';
  if (track.kugouId) return `id:${track.kugouId}`;
  return `t:${track.title || ''}\0${track.artist || ''}`;
}

function paintFeedback() {
  const value = feedbackByTrack.get(trackFeedbackKey(currentTrack())) || null;
  document.querySelectorAll('[data-feedback]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(value === btn.dataset.feedback));
  });
}

function postFeedback(kind, track) {
  fetch('/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind,
      title: track?.title || '',
      artist: track?.artist || '',
      kugouId: track?.kugouId || '',
    }),
  }).catch(() => {});
}

function bindFeedback() {
  document.querySelectorAll('[data-feedback]').forEach(btn => {
    btn.addEventListener('click', () => {
      const track = currentTrack();
      const key = trackFeedbackKey(track);
      if (!key) return;
      const choice = btn.dataset.feedback === 'dislike' ? 'dislike' : 'like';
      const current = feedbackByTrack.get(key) || null;
      if (current === choice) {
        feedbackByTrack.delete(key);
        if (choice === 'like') postFeedback('unlike', track);
        paintFeedback();
        return;
      }
      feedbackByTrack.set(key, choice);
      if (choice === 'dislike') {
        postFeedback('dislike', track);
        reportDislikeTelemetry(track);
        paintFeedback();
        triggerHostFlash('dislike');
        if (state.index < state.queue.length - 1 || (!state.isFollower && (state.standalone ? canStandaloneContinueAtEnd() : state.continuePoolActive))) goNext();
        return;
      }
      postFeedback('like', track);
      paintFeedback();
      triggerHostFlash('like');
    });
  });
}

function setStudioTrack(track) {
  if (!track) return;
  if (npTitle) npTitle.textContent = track.title || '';
  if (npArtist) npArtist.textContent = track.artist || '';
  const info = document.querySelector('#now-playing .track-info');
  if (info) info.classList.toggle('long-title', String(track.title || '').length > 4);
  paintTrackProvider(track);
  paintAudioQuality(track);
  paintTrackReason(track);
  paintCover(track);
  inkInTrack(track);
}

function currentTrack() {
  return state.queue[state.index] || null;
}

function paintFavorite(liked) {
  if (!consoleFavoriteBtn) return;
  consoleFavoriteBtn.setAttribute('aria-pressed', String(Boolean(liked)));
  consoleFavoriteBtn.classList.toggle('active', Boolean(liked));
}

function isKugouTrack(track) {
  if (!track || track.isTts) return false;
  const provider = String(track.provider || '').trim().toLowerCase();
  if (provider && provider !== 'kugou') return false;
  const hash = String(track.kugouId || '').trim();
  if (!hash || hash.startsWith('netease:') || hash.startsWith('qq:')) return false;
  return true;
}

async function refreshFavoriteState(track = currentTrack()) {
  if (!consoleFavoriteBtn) return;
  const token = ++favoriteCheckToken;
  const hash = String(track?.kugouId || '').trim();
  if (!isKugouTrack(track)) {
    consoleFavoriteBtn.disabled = true;
    paintFavorite(false);
    return;
  }
  consoleFavoriteBtn.disabled = false;
  const cached = favoriteState.get(hash);
  if (typeof cached === 'boolean') {
    consoleFavoriteBtn.disabled = false;
    paintFavorite(cached);
    return;
  }
  consoleFavoriteBtn.disabled = true;
  try {
    const r = await fetch(`/api/kugou/favorite?hash=${encodeURIComponent(hash)}`);
    const data = await r.json();
    if (token !== favoriteCheckToken) return;
    if (data.ok) {
      favoriteState.set(hash, Boolean(data.liked));
      paintFavorite(Boolean(data.liked));
    }
  } catch {
    // 查询失败时保持当前状态，用户仍可以点收藏。
  } finally {
    if (token === favoriteCheckToken && consoleFavoriteBtn) consoleFavoriteBtn.disabled = false;
  }
}

function resetFavoriteState() {
  if (consoleFavoriteBtn) {
    consoleFavoriteBtn.setAttribute('aria-pressed', 'false');
    consoleFavoriteBtn.classList.remove('active');
    consoleFavoriteBtn.disabled = true;
  }
  paintFeedback();
  refreshFavoriteState();
}

function updatePlayButtons(isPlaying) {
  const label = isPlaying ? '暂停' : '播放';
  if (consolePlayBtn) {
    consolePlayBtn.setAttribute('aria-label', label);
    const symbol = document.getElementById('play-symbol');
    if (symbol) symbol.setAttribute('href', isPlaying ? '#pause' : '#play-icon');
  }
  const playingLabel = document.getElementById('playing-label');
  if (playingLabel) playingLabel.textContent = isPlaying ? '正在播放' : '已暂停';
  document.body?.classList.toggle('paused', state.queue.length > 0 && !isPlaying);
  document.body?.classList.toggle('is-playing', isPlaying);
  hostPlaying = Boolean(isPlaying);
  updatePixelHost();
}

function dismissBootOverlay() {
  if (bootOverlay) bootOverlay.classList.add('hidden');
}

// 歌单队列只带 hash，播到这首时才向服务端换直链（避免大歌单一上来解析几百条）。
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
  // 远程手机端（如经 Tailscale DERP）默认用 128k MP3（~4MB/首、audio/mpeg），
  // 避免 30MB 无损 FLAC 在高延迟链路上缓冲几秒即卡住；sync=0 不覆盖电脑端无损队列。
  const compact = needsRemoteCompactAudio(track);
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
    // 兼容旧后端只回 {url} 或直接 string 的情况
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
      if (q) {
        // 懒解析档位到手晚于首屏渲染，补一次（仅限当前曲，不覆盖正在播的角标）
        if (trackStillCurrent(track)) paintAudioQuality(track);
      }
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
      prefetchStandaloneQueueEnd();
    }
    return;
  }
  const compact = needsRemoteCompactAudio(nextTrack);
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

function trackKey(track) {
  if (!track) return '';
  if (track.kugouId) return `id:${track.kugouId}`;
  if (track.audioUrl) return `url:${track.audioUrl}`;
  return `t:${track.title || ''}\0${track.artist || ''}`;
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
  const expected = needsRemoteCompactAudio(track) ? track._remoteAudioUrl : track.audioUrl;
  return Boolean(expected) && src === expected;
}

function shouldCountAsUserSkip() {
  if (!activeSession) return false;
  const cur = Number(audio?.currentTime) || 0;
  const dur = Number(audio?.duration) || Number(activeSession.durationSec) || 0;
  return !((dur > 0 && cur / dur >= 0.65) || cur >= 90);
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
    if (Math.abs((audio.currentTime || 0) - targetSec) > 0.8) {
      applySeek();
    }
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
  if (npTitle) npTitle.textContent = t.title || '';
  if (npArtist) npArtist.textContent = t.artist || '';
  setStudioTrack(t);
  if (npBox) npBox.classList.remove('hidden');
  if (changed) {
    resetFavoriteState();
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
  // 若点歌等待期静音保活仍在运行，无缝交棒给真实曲目直链，不先 pause 切断后台音频会话。
  waitKeepalive.stop({ pause: false });
  audio.muted = false;
  audioBoundToken = currentAudioToken();
  audio.src = src;
  const seekTo = restart ? 0 : (Number.isFinite(startAt) ? startAt : 0);
  if (seekTo > 0) {
    seekAudioSafely(seekTo, t);
  } else if (restart || audio.ended) {
    try { audio.currentTime = 0; } catch { /* 还不能 seek 时，play() 会从 0 开始 */ }
  }
  // 通知 components/lyrics.js 与 media-session.js 当前是哪首
  window.dispatchEvent(new CustomEvent('claudio:trackchange', { detail: t }));
  ensurePlaybackVolume();
  npBox.classList.remove('hidden');
  renderQueuePanel();
  prefetchNextTrack();
  // 直接试 play()，被浏览器拒绝才盖遮罩；同步快路径下 audio.play() 在当前调用栈立即发起。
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
  settleActiveSession(outcomeHint);
  suppressPauseSync = true;
  setHostLoading(1);
  try {
    state.index = i;
    const t = state.queue[i];
    updateSeekBar(0, 0);
    resetFavoriteState();
    npTitle.textContent = t.title;
    npArtist.textContent = t.artist;
    setStudioTrack(t);
    npBox.classList.remove('hidden');
    renderQueuePanel();
    if (!t.isTts) {
      setConsoleDialog(`接下来播放 ${t.title} — ${t.artist}。`);
    }

    // 同步快路径：下一首直链已预取命中时，不经过任何 await，直接在 ended / 手势同一调用栈内
    // 复用当前 <audio> 换 src 并调用 audio.play()，保住移动端锁屏与后台自动连播。
    const compact = needsRemoteCompactAudio(t);
    const cached = forceRefresh ? null : peekCachedTrackSrc(t, { compact });
    if (cached?.url) {
      if (compact && cached.quality) {
        paintAudioQuality({ ...t, audioQuality: cached.quality });
      }
      await bindAndStartTrack(t, cached.url, { autoplay, startAt, restart, expectedSeq: mySeq });
      return;
    }

    const src = await resolveAudioSrc(t, { forceRefresh });
    // await 期间用户可能又点了别的曲目，确认当前目标没变再写 src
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
    setHostLoading(-1);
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
    if (canStandaloneContinueAtEnd()) {
      continueStandaloneQueue({ reason: 'next', outcomeHint }).then(continued => {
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

async function toggleFavorite() {
  const track = currentTrack();
  const hash = String(track?.kugouId || '').trim();
  if (!isKugouTrack(track)) {
    showAlert('当前曲目来自非酷狗音源，暂不支持酷狗红心收藏');
    return;
  }
  const current = consoleFavoriteBtn?.getAttribute('aria-pressed') === 'true';
  const next = !current;
  const stillCurrent = () => String(currentTrack()?.kugouId || '') === hash;
  paintFavorite(next);
  if (consoleFavoriteBtn) consoleFavoriteBtn.disabled = true;
  try {
    const r = await fetch('/api/kugou/favorite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: next ? 'add' : 'remove',
        track: {
          hash,
          title: track.title || '',
          artist: track.artist || '',
          album: track.album || '',
          albumId: track.albumId || '',
          mixsongid: track.mixsongid || '',
        },
      }),
    });
    const data = await r.json();
    if (!data.ok) throw new Error(data.error || `HTTP ${r.status}`);
    favoriteState.set(hash, Boolean(data.liked));
    if (stillCurrent()) paintFavorite(Boolean(data.liked));
    const targetName = data.playlist?.name || '我喜欢';
    if (next) {
      toast(data.duplicate ? `已在「${targetName}」：${track.title}` : `已加入「${targetName}」：${track.title}`);
    } else {
      toast(`已从「${targetName}」移除：${track.title}`);
    }
  } catch (err) {
    if (stillCurrent()) paintFavorite(current);
    showAlert(`收藏失败：${err.message}`);
  } finally {
    if (consoleFavoriteBtn && stillCurrent()) consoleFavoriteBtn.disabled = false;
  }
}

function renderQueuePanel() {
  document.body?.classList.toggle('is-empty', state.queue.length === 0);
  paintHostChrome();
  updatePixelHost();
  const count = document.getElementById('queue-count');
  const dialogText = document.getElementById('console-dialog-text');
  if (!queueList) return;
  if (!state.queue.length) {
    queueList.innerHTML = '';
    if (count) count.textContent = '0 首';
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
      count.textContent = poolCount > 0 ? `待续播 · 续播池 ${poolCount} 首` : '待续播 · 续播池就绪';
    } else if (upcoming.length === 0 && state.standalone && state.standaloneLoop && findLoopStartIndex(state.queue) >= 0) {
      count.textContent = '列表循环';
    } else {
      count.textContent = `${upcoming.length} 首`;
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
  queueList.querySelectorAll('[data-idx]').forEach(btn => {
    btn.addEventListener('click', () => {
      markActivated();
      const targetIdx = Number(btn.dataset.idx);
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
    });
  });
  bindQueueCoverFallbacks();
}

function bindQueueCoverFallbacks() {
  queueList.querySelectorAll('.mini-cover img').forEach(img => {
    const removeBrokenCover = () => img.remove();
    img.addEventListener('error', removeBrokenCover, { once: true });
    if (img.complete && img.naturalWidth === 0) removeBrokenCover();
  });
}

function bindConsoleControls() {
  const controls = document.querySelectorAll('[data-console-control]');
  controls.forEach(btn => {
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
      if (action === 'favorite') toggleFavorite();
    });
  });
}

async function postMemoryTelemetry(payload, { keepalive = false } = {}) {
  if (location.protocol === 'file:') return null;
  try {
    const r = await fetch('/api/memory/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      ...(keepalive ? { keepalive: true } : {}),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

function reportDislikeTelemetry(track) {
  if (!track || track.isTts) return;
  const sessionId = activeSession?.sessionId || null;
  activeSession = null;
  postMemoryTelemetry({
    event: 'dislike',
    sessionId,
    title: track.title || '',
    artist: track.artist || '',
    kugouId: track.kugouId || '',
    listenedSec: Math.round(Number(audio?.currentTime) || 0),
    durationSec: Math.round(Number(audio?.duration) || Number(track.duration) || 0),
    finalVolume: npVol ? Number(npVol.value) : null,
  }, { keepalive: true });
}

function settleActiveSession(outcomeHint = 'switch') {
  const session = activeSession;
  if (!session) return;
  activeSession = null;
  const listenedSec = Math.max(0, Math.round(Number(audio?.currentTime) || 0));
  const durationSec = Math.max(0, Math.round(Number(audio?.duration) || Number(session.durationSec) || 0));
  let outcome = outcomeHint;
  if (outcomeHint === 'switch') {
    if ((durationSec > 0 && listenedSec / durationSec >= 0.65) || listenedSec >= 90) {
      outcome = 'completed';
    } else if (listenedSec < 25) {
      outcome = 'skipped';
    } else {
      outcome = 'interrupted';
    }
  }
  postMemoryTelemetry({
    event: 'session_end',
    sessionId: session.sessionId,
    title: session.title,
    artist: session.artist,
    kugouId: session.kugouId,
    listenedSec,
    durationSec,
    outcome,
    finalVolume: npVol ? Number(npVol.value) : null,
  }, { keepalive: true });
}

async function startTelemetrySession(track) {
  if (!track || track.isTts) return;
  const key = trackKey(track);
  if (!key) return;
  if (activeSession && activeSession.key === key) return;
  const pendingKey = key;
  activeSession = {
    key,
    sessionId: null,
    title: track.title || '',
    artist: track.artist || '',
    kugouId: track.kugouId || '',
    durationSec: Number(track.duration) || 0,
  };
  const data = await postMemoryTelemetry({
    event: 'session_start',
    title: track.title || '',
    artist: track.artist || '',
    kugouId: track.kugouId || '',
    reason: track.reason || lastReason || '',
    source: track.source || 'external',
    agentId: activeAgent?.id || null,
    durationSec: Number(track.duration) || 0,
    initialVolume: npVol ? Number(npVol.value) : null,
  });
  if (data?.sessionId && activeSession && activeSession.key === pendingKey) {
    activeSession.sessionId = data.sessionId;
  }
}

function paintScene(scene) {
  const id = typeof scene === 'string'
    ? scene
    : String(scene?.id || 'auto');
  document.querySelectorAll('#scene-pills [data-scene]').forEach(btn => {
    const active = btn.dataset.scene === id;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

function bindScenePills() {
  const box = document.getElementById('scene-pills');
  if (!box) return;
  box.querySelectorAll('[data-scene]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const scene = btn.dataset.scene;
      if (!scene) return;
      paintScene(scene);
      try {
        const r = await fetch('/api/scene', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scene }),
        });
        const data = await r.json();
        if (!r.ok || !data.ok) throw new Error(data.error || `HTTP ${r.status}`);
        paintScene(data.scene);
        toast(`场景：${data.scene.label}`);
      } catch (err) {
        showAlert(`切换场景失败：${err.message}`);
      }
    });
  });
}

function syncIntentUi(text) {
  const intentInput = document.getElementById('intent-input');
  const intentClear = document.getElementById('intent-clear');
  if (intentInput && document.activeElement !== intentInput) {
    intentInput.value = text || '';
  }
  if (intentClear) {
    intentClear.classList.toggle('hidden', !String(text || '').trim());
  }
}

function bindIntentForm() {
  const form = document.getElementById('intent-form');
  const intentInput = document.getElementById('intent-input');
  const intentClear = document.getElementById('intent-clear');
  if (!form || !intentInput) return;

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const text = intentInput.value.trim();
    if (!text) return;
    try {
      const r = await fetch('/api/memory/intent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, source: 'ui' }),
      });
      const data = await r.json();
      if (!data.ok) throw new Error(data.error || `HTTP ${r.status}`);
      syncIntentUi(data.intent?.text || text);
      toast('已更新当前意图');
    } catch (err) {
      showAlert(`更新意图失败：${err.message}`);
    }
  });

  intentClear?.addEventListener('click', async () => {
    try {
      const r = await fetch('/api/memory/intent', { method: 'DELETE' });
      const data = await r.json();
      if (!data.ok) throw new Error(data.error || `HTTP ${r.status}`);
      intentInput.value = '';
      syncIntentUi('');
      toast('已清除当前意图');
    } catch (err) {
      showAlert(`清除意图失败：${err.message}`);
    }
  });
}

function settingEnabled(value, fallback = true) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'on', 'yes'].includes(raw)) return true;
  if (['0', 'false', 'off', 'no'].includes(raw)) return false;
  return fallback;
}

async function hydrateMemoryContext({ hasServerVolume = false } = {}) {
  if (location.protocol === 'file:') return;
  try {
    const [briefRes, settingsRes] = await Promise.allSettled([
      fetch('/api/memory/brief').then(r => (r.ok ? r.json() : null)),
      fetch('/api/settings').then(r => (r.ok ? r.json() : null)),
    ]);
    const brief = briefRes.status === 'fulfilled' ? briefRes.value : null;
    const settings = settingsRes.status === 'fulfilled' ? settingsRes.value : null;
    if (brief) {
      syncIntentUi(brief.activeIntent?.text || '');
      if (brief.scene) paintScene(brief.scene);
      const adaptiveOn = settingEnabled(settings?.adaptive_volume_enabled, true);
      const suggested = brief.context?.suggestedVolume;
      if (!hasServerVolume && adaptiveOn && !brief.context?.coldStart && Number.isFinite(suggested)) {
        applyHeardVolume(suggested);
        adaptiveVolumeApplied = true;
      }
    }
  } catch { /* ignore */ }
}

let hostAskPending = false;
let hostAskTimer = null;

function setHostLineText(text) {
  const clean = String(text || '').trim();
  if (!clean) return;
  appliedSay = clean;
  setConsoleDialog(clean);
  const line = document.getElementById('host-line');
  if (line) line.textContent = clean;
}

function setHostAskPending(pending, statusText = '', { buttonText } = {}) {
  hostAskPending = Boolean(pending);
  if (hostAskTimer) {
    clearTimeout(hostAskTimer);
    hostAskTimer = null;
  }
  const btn = document.getElementById('host-ask-btn');
  if (btn) {
    btn.disabled = hostAskPending;
    btn.textContent = hostAskPending ? (buttonText || '选歌中…') : '发送';
  }
  if (statusText) setHostLineText(statusText);
  if (hostAskPending) {
    hostAskTimer = setTimeout(() => {
      hostAskPending = false;
      hostAskTimer = null;
      const b = document.getElementById('host-ask-btn');
      if (b) {
        b.disabled = false;
        b.textContent = '发送';
      }
    }, 20_000);
  }
}

function bindHostAskForm() {
  const form = document.getElementById('host-ask-form');
  const input = document.getElementById('host-ask-input');
  if (!form || !input) return;

  form.addEventListener('submit', async e => {
    e.preventDefault();
    markActivated();
    const message = input.value.trim();
    if (!message || hostAskPending) return;
    // 在点「发送」的同步手势帧内启动手机端静音保活（若当前未播真实曲目），
    // 尽量在切后台/锁屏等待主持人选歌期间保住音频会话与 WS；收到新歌/回复/失败/超时后自动释放。
    const keepaliveStarted = waitKeepalive.start();
    setHostAskPending(true, '', { buttonText: '发送中…' });
    const cur = currentTrack();
    try {
      const r = await fetch('/api/host/ask', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message,
          clientId: getClientId(),
          clientKind: detectClientKind(),
          clientOrigin: detectClientOrigin(),
          standalone: state.standalone,
          nowPlaying: cur ? { title: cur.title || '', artist: cur.artist || '' } : null,
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${r.status}`);
      }
      input.value = '';
      if (state.standalone) markStandaloneDirectSession();
      setHostAskPending(true, '已发给主持人，正在为你处理…');
    } catch (err) {
      if (keepaliveStarted || waitKeepalive.isActive()) waitKeepalive.stop({ pause: true });
      setHostAskPending(false);
      showAlert(`发送给主持人失败：${err.message}`);
    }
  });
}

// 服务端 WS 推 runtime 时同步进本地状态（仅当本地没有超前播放）
export function applyRuntime(runtime, { origin, targetClientId } = {}) {
  if (!runtime) return;
  if (targetClientId && targetClientId !== getClientId()) return;
  // 自己刚 POST 出去的状态又广播回来时，不再 play / pause / playIndex。
  if (isOwnEcho(origin, getClientId())) return;
  if (state.standalone) {
    const isTargeted = Boolean(targetClientId && targetClientId === getClientId());
    // 手机独立播放模式：按作用域隔离同步续播池元数据；
    // 专属池预取批次不受无关全局 hello/state 广播清空，仅真实定向换池/删池才使旧预取失效；
    // 仅在本端空队列且未进入定向点歌会话时顺手借用一次初始歌单，之后不受电脑端广播打断。
    if ('continuePool' in runtime) {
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
          if (changed) clearStandaloneEndPrefetch();
          if (state.queue.length) {
            renderQueuePanel();
            if (changed && audio && !audio.paused && !audio.ended) prefetchNextTrack();
          }
        } else {
          const hadDedicated = activeStandaloneContinuePoolScope === 'client'
            || lastDedicatedContinuePool !== null
            || lastDedicatedContinuePoolDefSig !== ''
            || standaloneEndPrefetch?.poolScope === 'client';
          activeStandaloneContinuePoolScope = 'global';
          lastDedicatedContinuePool = null;
          lastDedicatedContinuePoolDefSig = '';
          rememberQueueMeta({ continuePool: lastGlobalContinuePool });
          if (hadDedicated) clearStandaloneEndPrefetch();
          if (state.queue.length) {
            renderQueuePanel();
            if (hadDedicated && audio && !audio.paused && !audio.ended) prefetchNextTrack();
          }
        }
      } else {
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
          if (globalChanged) clearStandaloneEndPrefetch();
          if (state.queue.length) {
            renderQueuePanel();
            if (globalChanged && audio && !audio.paused && !audio.ended) prefetchNextTrack();
          }
        }
      }
    }
    if (!state.queue.length && !isStandaloneDirectSession() && Array.isArray(runtime.queue) && runtime.queue.length) {
      if ('activeAgent' in runtime) activeAgent = runtime.activeAgent || null;
      rememberQueueMeta(
        activeStandaloneContinuePoolScope === 'client'
          ? { ...runtime, continuePool: lastDedicatedContinuePool }
          : runtime,
      );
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
  }
  else if (plan.pause === false && audio?.paused && audio.src) {
    desiredAutoplay = true;
    const command = planPlayCommand({ queueLength: state.queue.length, userActivated });
    if (!command.play || command.showOverlay) return;
    if (audio.ended) {
      try { audio.currentTime = 0; } catch { /* ended 元素有时要等 play() 自己回到开头 */ }
    }
    attemptPlay();
  }
}

// 外部 bot 推来的歌。replace 接管当前队列；append 只在没在播时开播。
export function applyExternalQueue({ mode, tracks, say, reason, queuedAt: at, agentId, agentName, targetClientId, autoContinue, loop } = {}) {
  if (targetClientId && targetClientId !== getClientId()) return;
  // 手机独立播放模式下，忽略非定向给本机的全局电脑点歌（除非本机还没歌）。
  if (state.standalone && !targetClientId && state.queue.length > 0) return;
  const list = Array.isArray(tracks) ? tracks.filter(track => track && track.title) : [];
  if (!list.length) return;
  if (targetClientId === getClientId()) {
    markStandaloneDirectSession();
    setHostAskPending(false);
    if (typeof autoContinue === 'boolean') state.standaloneAutoContinue = autoContinue;
    if (typeof loop === 'boolean') state.standaloneLoop = loop;
  } else if (!state.standalone && !targetClientId && hostAskPending) {
    setHostAskPending(false);
  }
  if (agentName || agentId) {
    activeAgent = { id: agentId || null, name: agentName || agentId || null };
  }
  if (say) {
    setHostLineText(say);
  }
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
    clearStandaloneEndPrefetch();
    state.queue = [...state.queue, ...list];
  } else {
    standaloneQueueGeneration += 1;
    clearStandaloneEndPrefetch();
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
    setHostAskPending(false);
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
  if (cmd === 'loop') {
    const next = parseToggleControlValue(evt.value, state.standaloneLoop);
    if (next != null) {
      state.standaloneLoop = next;
      clearStandaloneEndPrefetch();
      renderQueuePanel();
      if (state.standalone && audio && !audio.paused && !audio.ended) prefetchNextTrack();
    }
    return;
  }
  if (cmd === 'auto-continue') {
    const next = parseToggleControlValue(evt.value, state.standaloneAutoContinue);
    if (next != null) {
      state.standaloneAutoContinue = next;
      clearStandaloneEndPrefetch();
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
    // 已有在途自动起播任务（如 [external-queue, host-reply] 连发且首曲正在异步取链）时不提前掐断保活，
    // 交由 bindAndStartTrack 无缝交棒或 playIndex 失败分支兜底释放。
    if (!(playLoadIndex != null && desiredAutoplay)) {
      waitKeepalive.stop({ pause: true });
    }
  }
  setHostAskPending(false, evt.text);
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
  const targetSrc = needsRemoteCompactAudio(t) ? t?._remoteAudioUrl : t?.audioUrl;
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
  const myId = getClientId();
  const nextFollower = Boolean(nextLeader && nextLeader.clientId !== myId);
  state.isFollower = nextFollower;

  if (nextFollower) {
    waitKeepalive.stop({ pause: true });
    setPlayHerePending(false);
    activeSession = null;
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
    settleActiveSession('completed');
    if (state.index < state.queue.length - 1) {
      playIndex(state.index + 1);
      return;
    } else if (state.queue.length) {
      if (state.standalone) {
        const continued = await continueStandaloneQueue({ reason: 'ended' });
        if (!continued) {
          desiredAutoplay = false;
          updatePlayButtons(false);
        }
      } else {
        // 队尾先让服务端接续播池；WS 漏广播或瞬断时自动重试并回拉。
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
    } else {
      if (!state.standalone && !state.isFollower && state.continuePoolActive) {
        await recoverEmptyQueueFromPool();
        return;
      }
      npBox.classList.add('hidden');
      syncToServer(state.index, { paused: true, ended: true });
    }
  });

  // 歌曲加载失败（URL 过期、代理出错等）→ 先刷新一次直链，仍失败则跳下一首或触发队尾续播（连错熔断）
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

  // 真正开始出声后重置连续自动失败计数与已刷新标记，并预取下一首直链
  audio.addEventListener('playing', () => {
    if (primingGesture || state.isFollower || waitKeepalive.isActive()) return;
    desiredAutoplay = true;
    pendingAutoResume = false;
    resetAutoFailureGuard({ clearRefreshed: true });
    prefetchNextTrack();
  });

  // 只对真实歌曲才清除 alert，避免 TTS 播放时把"酷狗搜索失败"之类的错误提示抹掉
  audio.addEventListener('play',  () => {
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
      startTelemetrySession(cur);
    }
  });
  audio.addEventListener('pause', () => {
    if (primingGesture || state.isFollower || waitKeepalive.isActive()) return;
    if (isPlaceholderAudioSrc(audio.getAttribute('src') || '')) return;
    // 队内自然播完时浏览器会先于 ended 触发一次 pause(ended=true)；
    // 紧接着 ended 会同步切到下一首，不提前把播放态和 desiredAutoplay 翻成暂停。
    if (shouldSkipEndedPauseSync({ audioEnded: audio.ended, index: state.index, queueLength: state.queue.length })
      || (audio.ended && state.standalone && canStandaloneContinueAtEnd())) {
      return;
    }
    const deferTailPause = !state.standalone
      && state.continuePoolActive
      && audio.ended
      && state.queue.length > 0
      && state.index >= state.queue.length - 1;
    if (!deferTailPause) updatePlayButtons(false);
    // 换 src 会先冒出一次 pause。这次正在 playIndex 里，真正的暂停由 play 事件或显式 sync 报。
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
  queueList = document.getElementById('queue-list');
  npSeek = document.getElementById('np-seek');
  npTimeCur = document.getElementById('np-time-cur');
  npTimeDur = document.getElementById('np-time-dur');
  npVol = document.getElementById('np-vol');
  applyLocalVolume();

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
    npSeek.addEventListener('input', () => {
      if (state.isFollower) return;
      if (audio.duration) audio.currentTime = (npSeek.value / 100) * audio.duration;
    });
  }

  if (npVol) {
    npVol.addEventListener('input', () => {
      const volume = Number(npVol.value);
      audio.volume = volume / 100;
      syncVolumeChrome(volume);
      writeLocalVolume(volume);
      reportProgress(true);
      clearTimeout(volumeReportTimer);
      volumeReportTimer = setTimeout(() => {
        postMemoryTelemetry({ event: 'volume', volume, trigger: 'manual' });
      }, 600);
    });
  }

  playHereBtn = $('#play-here-btn');
  if (playHereBtn) {
    playHereBtn.addEventListener('click', () => {
      // 点击本身就是移动端 user gesture：手势帧内先把音频元素预热解锁，
      // 再发认领请求；真正出声等 leader 广播。
      markActivated();
      if (iAmClaimedLeader()) {
        // 归还播放权：回到默认选举（桌面在则桌面接）。
        requestPlaybackHere(false);
        updatePlayHereButton();
        return;
      }
      setPlayHerePending(true);
      requestPlaybackHere(true);
      updatePlayHereButton();
      // 手势帧内预热音源并解锁元素；若浏览器仍拒播，遮罩当第二步兜底。
      primePlaybackInGesture();
    });
    updatePlayHereButton();
  }

  bindConsoleControls();
  bindFeedback();
  bindQualityPicker();
  bindIntentForm();
  bindHostAskForm();
  bindScenePills();
  updatePlayButtons(false);
  paintHostChrome();
  paintEdition();
  setInterval(paintEdition, 60 * 1000);

  bootOverlay = document.getElementById('boot-overlay');
  bootBtn = document.getElementById('boot-btn');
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

  // Playlists 视图整单播放：替换本地队列并立即从第一首开始播（点击本身已解锁 autoplay）
  window.addEventListener('claudio:queue-replace', e => {
    const queue = Array.isArray(e.detail) ? e.detail : [];
    if (!queue.length) return;
    standaloneQueueGeneration += 1;
    clearStandaloneEndPrefetch();
    resetAutoFailureGuard({ clearRefreshed: true });
    invalidateInFlightPlayLoad();
    state.queue = queue;
    state.index = 0;
    state.offset = 0;
    renderQueuePanel();
    playIndex(0);
  });

  window.addEventListener('claudio:view-shown', e => {
    if (e.detail === 'player') hydrateMemoryContext({ hasServerVolume: true });
  });
  window.addEventListener('claudio:pixel-host', updatePixelHost);
  updatePixelHost();

  // 启动时拉一下当前队列 / 上次会话
  bootCurrent();
}

// 重连 / 回到前台时用：拉一次服务端全量状态。silent 不弹错误，keepOverlay 不关「点击开声」遮罩。
export async function syncFromServer(options = {}) {
  return bootCurrent(options);
}

async function bootCurrent({ silent = false, keepOverlay = false } = {}) {
  if (location.protocol === 'file:') return;
  // 手机独立播放模式下重连/切回前台时不重置本机队列与播放状态。
  if (state.standalone && (state.queue.length > 0 || isStandaloneDirectSession())) return;

  try {
    const r = await fetch('/api/now');
    if (!r.ok) return;
    const data = await r.json();
    // fetch 期间若手机已提交点歌或通过 WS 离线补发收到定向歌单/回复，绝不用桌面 /api/now 覆写。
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
      lastGlobalContinuePool = data.continuePool;
      lastGlobalContinuePoolDefSig = continuePoolDefSignature(data.continuePool);
    }
    rememberQueueMeta(
      state.standalone && activeStandaloneContinuePoolScope === 'client'
        ? { ...data, continuePool: lastDedicatedContinuePool }
        : data,
    );
    if (Number.isFinite(data.volume)) applyHeardVolume(data.volume);
    else ensurePlaybackVolume();
    // 服务端 volume 总是有限数字（默认 30），只有 volumeExplicit 才代表用户真的设过。
    hydrateMemoryContext({ hasServerVolume: data.volumeExplicit === true });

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
      npTitle.textContent = t.title;
      npArtist.textContent = t.artist;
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
