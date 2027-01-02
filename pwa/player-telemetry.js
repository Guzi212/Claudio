// 播放会话遥测、喜欢/点踩反馈与酷狗红心收藏控制。
import { showAlert, toast } from './views/ui.js';
import { trackKey } from './playback-recovery.js';

export function isKugouTrack(track) {
  if (!track || track.isTts) return false;
  const provider = String(track.provider || '').trim().toLowerCase();
  if (provider && provider !== 'kugou') return false;
  const hash = String(track.kugouId || '').trim();
  if (!hash || hash.startsWith('netease:') || hash.startsWith('qq:')) return false;
  return true;
}

function trackFeedbackKey(track) {
  if (!track) return '';
  if (track.kugouId) return `id:${track.kugouId}`;
  return `t:${track.title || ''}\0${track.artist || ''}`;
}

export function createTelemetryController({
  getAudio,
  getVolInput,
  getFavoriteBtn,
  getCurrentTrack,
  getActiveAgentId,
  getLastReason,
  canAutoSkipOnDislike,
  goNext,
  triggerHostFlash,
}) {
  let activeSession = null;
  let volumeReportTimer = null;
  const feedbackByTrack = new Map();
  const favoriteState = new Map();
  let favoriteCheckToken = 0;

  async function postMemoryTelemetry(payload, { keepalive = false } = {}) {
    if (globalThis.location?.protocol === 'file:') return null;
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

  function scheduleVolumeTelemetry(volume) {
    clearTimeout(volumeReportTimer);
    volumeReportTimer = setTimeout(() => {
      volumeReportTimer = null;
      postMemoryTelemetry({ event: 'volume', volume, trigger: 'manual' });
    }, 600);
  }

  function clearActiveSession() {
    activeSession = null;
  }

  function shouldCountAsUserSkip() {
    if (!activeSession) return false;
    const audio = getAudio();
    const cur = Number(audio?.currentTime) || 0;
    const dur = Number(audio?.duration) || Number(activeSession.durationSec) || 0;
    return !((dur > 0 && cur / dur >= 0.65) || cur >= 90);
  }

  function reportDislikeTelemetry(track) {
    if (!track || track.isTts) return;
    const audio = getAudio();
    const npVol = getVolInput();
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
    const audio = getAudio();
    const npVol = getVolInput();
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
    if (!key || (activeSession && activeSession.key === key)) return;
    const npVol = getVolInput();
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
      reason: track.reason || getLastReason() || '',
      source: track.source || 'external',
      agentId: getActiveAgentId() || null,
      durationSec: Number(track.duration) || 0,
      initialVolume: npVol ? Number(npVol.value) : null,
    });
    if (data?.sessionId && activeSession && activeSession.key === key) {
      activeSession.sessionId = data.sessionId;
    }
  }

  function paintFeedback() {
    const value = feedbackByTrack.get(trackFeedbackKey(getCurrentTrack())) || null;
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
        const track = getCurrentTrack();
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
          if (canAutoSkipOnDislike()) goNext();
          return;
        }
        postFeedback('like', track);
        paintFeedback();
        triggerHostFlash('like');
      });
    });
  }

  function paintFavorite(liked) {
    const favBtn = getFavoriteBtn();
    if (!favBtn) return;
    favBtn.setAttribute('aria-pressed', String(Boolean(liked)));
    favBtn.classList.toggle('active', Boolean(liked));
  }

  async function refreshFavoriteState(track = getCurrentTrack()) {
    const favBtn = getFavoriteBtn();
    if (!favBtn) return;
    const token = ++favoriteCheckToken;
    const hash = String(track?.kugouId || '').trim();
    if (!isKugouTrack(track)) {
      favBtn.disabled = true;
      paintFavorite(false);
      return;
    }
    const cached = favoriteState.get(hash);
    if (typeof cached === 'boolean') {
      favBtn.disabled = false;
      paintFavorite(cached);
      return;
    }
    favBtn.disabled = true;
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
      if (token === favoriteCheckToken && favBtn) favBtn.disabled = false;
    }
  }

  function resetFavoriteState() {
    const favBtn = getFavoriteBtn();
    if (favBtn) {
      favBtn.setAttribute('aria-pressed', 'false');
      favBtn.classList.remove('active');
      favBtn.disabled = true;
    }
    paintFeedback();
    refreshFavoriteState();
  }

  async function toggleFavorite() {
    const favBtn = getFavoriteBtn();
    const track = getCurrentTrack();
    const hash = String(track?.kugouId || '').trim();
    if (!isKugouTrack(track)) {
      showAlert('当前曲目来自非酷狗音源，暂不支持酷狗红心收藏');
      return;
    }
    const current = favBtn?.getAttribute('aria-pressed') === 'true';
    const next = !current;
    const stillCurrent = () => String(getCurrentTrack()?.kugouId || '') === hash;
    paintFavorite(next);
    if (favBtn) favBtn.disabled = true;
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
      if (favBtn && stillCurrent()) favBtn.disabled = false;
    }
  }

  return {
    scheduleVolumeTelemetry,
    clearActiveSession,
    shouldCountAsUserSkip,
    reportDislikeTelemetry,
    settleActiveSession,
    startTelemetrySession,
    paintFeedback,
    bindFeedback,
    refreshFavoriteState,
    resetFavoriteState,
    toggleFavorite,
  };
}
