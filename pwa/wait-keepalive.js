// 手机端 PWA 点歌等待期轻量音频会话保活：
// 利用用户点「发送」时的同步手势帧播放 1 秒无声 PCM WAV 循环，
// 在等待主持人选歌期间尽量保住移动端后台音频会话与 WebSocket；
// 收到新歌无缝交棒给真实曲目，收到文字回复/失败/超时/离页则立即释放，避免耗电或霸占媒体控制中心。

export const SILENT_UNLOCK_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';
export const WAIT_KEEPALIVE_TIMEOUT_MS = 180_000;

let cachedSilentKeepaliveUrl = '';

function encodeBase64(bytes) {
  if (typeof globalThis.btoa === 'function') {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) {
      bin += String.fromCharCode(bytes[i]);
    }
    return globalThis.btoa(bin);
  }
  if (typeof globalThis.Buffer === 'function') {
    return globalThis.Buffer.from(bytes).toString('base64');
  }
  return '';
}

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

export function buildSilentKeepaliveWavDataUrl({ durationSec = 1, sampleRate = 8000 } = {}) {
  const safeRate = Number.isFinite(sampleRate) && sampleRate >= 8000 ? Math.trunc(sampleRate) : 8000;
  const safeDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 1;
  const dataSize = Math.max(800, Math.round(safeRate * safeDuration));
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, safeRate, true);
  view.setUint32(28, safeRate, true); // byteRate (8-bit mono)
  view.setUint16(32, 1, true); // blockAlign
  view.setUint16(34, 8, true); // 8-bit unsigned PCM
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);
  bytes.fill(0x80, 44); // 0x80 为 8-bit unsigned PCM 绝对静音零点

  const b64 = encodeBase64(bytes);
  return b64 ? `data:audio/wav;base64,${b64}` : SILENT_UNLOCK_WAV;
}

export function getSilentKeepaliveWavDataUrl() {
  if (!cachedSilentKeepaliveUrl) {
    cachedSilentKeepaliveUrl = buildSilentKeepaliveWavDataUrl();
  }
  return cachedSilentKeepaliveUrl;
}

export function isPlaceholderAudioSrc(src) {
  const value = typeof src === 'string' ? src.trim() : '';
  if (!value) return false;
  return value === SILENT_UNLOCK_WAV || value === getSilentKeepaliveWavDataUrl();
}

export function createWaitKeepalive({
  getAudio = () => null,
  canActivate = () => false,
  isRealAudioPlaying = () => false,
  ensureVolume = () => {},
  onActivated = () => {},
  timeoutMs = WAIT_KEEPALIVE_TIMEOUT_MS,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = id => clearTimeout(id),
} = {}) {
  const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : WAIT_KEEPALIVE_TIMEOUT_MS;
  let active = false;
  let timer = null;

  function clearReleaseTimer() {
    if (timer != null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function armReleaseTimer() {
    clearReleaseTimer();
    timer = setTimer(() => {
      timer = null;
      stop({ pause: true });
    }, safeTimeoutMs);
  }

  function start() {
    if (!canActivate()) return false;
    const audio = getAudio();
    if (!audio) return false;
    // 真实歌曲已在播放时保持原播不打断，无需覆盖 audio.src。
    if (isRealAudioPlaying(audio)) return false;

    if (active) {
      armReleaseTimer();
      return true;
    }

    active = true;
    if (audio.dataset) audio.dataset.keepalive = 'true';
    audio.loop = true;
    audio.muted = false;
    ensureVolume();
    try {
      audio.src = getSilentKeepaliveWavDataUrl();
    } catch {
      stop({ pause: true });
      return false;
    }

    armReleaseTimer();

    try {
      const result = audio.play?.();
      if (result && typeof result.then === 'function') {
        result
          .then(() => { if (active) onActivated(); })
          .catch(() => { if (active) stop({ pause: true }); });
      } else {
        onActivated();
      }
    } catch {
      stop({ pause: true });
      return false;
    }
    return true;
  }

  function stop({ pause = true } = {}) {
    clearReleaseTimer();
    const wasActive = active;
    active = false;
    const audio = getAudio();
    if (!audio) return wasActive;

    const curSrc = audio.getAttribute?.('src') || audio.src || '';
    const hasKeepaliveFlag = audio.dataset?.keepalive === 'true';
    const isPlaceholder = isPlaceholderAudioSrc(curSrc);
    const isKeepalive = wasActive || hasKeepaliveFlag || isPlaceholder;
    if (!isKeepalive) return false;

    audio.loop = false;
    if (audio.dataset) delete audio.dataset.keepalive;

    if (pause && (hasKeepaliveFlag || isPlaceholder)) {
      try { if (!audio.paused) audio.pause?.(); } catch { /* ignore */ }
      if (isPlaceholder) {
        try {
          audio.removeAttribute?.('src');
          audio.load?.();
        } catch { /* ignore */ }
      }
    }
    return wasActive;
  }

  return {
    start,
    stop,
    isActive: () => active,
  };
}
