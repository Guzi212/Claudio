// 播放页六档音质菜单、远程轻量音频判定与无缝换档控制。
import { showAlert, toast } from './views/ui.js';
import { trackResolvableId } from './playback-recovery.js';

// 播放音质六档，从高到低；上游没有 viper_tape / super（假档）和魔法音质。
export const QUALITY_OPTIONS = [
  { q: 'viper_clear', label: '超清',      hint: '约 130 MB/首' },
  { q: 'viper_atmos', label: '全景声',    hint: '约 42 MB/首'  },
  { q: 'high',        label: 'Hi-Res',    hint: '约 29 MB/首'  },
  { q: 'flac',        label: '无损 FLAC', hint: '约 28 MB/首'  },
  { q: '320',         label: '高品 320k', hint: '约 16 MB/首'  },
  { q: '128',         label: '标准 128k', hint: '约 6 MB/首'   },
];
export const QUALITY_LABEL = Object.fromEntries(QUALITY_OPTIONS.map(o => [o.q, o.label]));
export const LOSSLESS_QUALITIES = new Set(['viper_clear', 'viper_atmos', 'high', 'flac']);
export const REMOTE_COMPACT_QUALITY = '128';

export function isRemotePlaybackClient() {
  try {
    const loc = globalThis.location;
    if (!loc || (loc.protocol !== 'http:' && loc.protocol !== 'https:')) return false;
    const host = String(loc.hostname || '').toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]';
  } catch {
    return false;
  }
}

export function createQualityController({
  getAudio,
  getCurrentTrack,
  resolveTrackUrl,
  seamlessSrcChange,
  prefetchNextTrack,
  getQualityEl = () => document.getElementById('np-quality'),
}) {
  let manualQualitySelected = false;
  let currentQuality = 'flac';
  let qualitySwitchToken = 0;

  function needsRemoteCompactAudio(track) {
    if (!isRemotePlaybackClient() || manualQualitySelected) return false;
    if (!track || track.isTts) return false;
    if (!trackResolvableId(track)) return false;
    const q = String(track.audioQuality || '').trim().toLowerCase();
    if (q) return LOSSLESS_QUALITIES.has(q);
    const rawUrl = String(track.audioUrl || '').trim();
    if (rawUrl) return /\.flac(?:$|[?&%])/i.test(rawUrl);
    return LOSSLESS_QUALITIES.has(String(currentQuality || 'flac').toLowerCase());
  }

  function paintAudioQuality(track) {
    const el = getQualityEl();
    if (!el) return;
    const q = String(track?.audioQuality || '').toLowerCase();
    const label = QUALITY_LABEL[q] || '';
    if (el.textContent !== label) el.textContent = label;
    el.hidden = !label;
  }

  function closeQualityMenu() {
    const menu = document.getElementById('np-quality-menu');
    const btn = document.getElementById('np-quality-btn');
    if (menu) menu.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function renderQualityMenu() {
    const menu = document.getElementById('np-quality-menu');
    if (!menu) return;
    const actual = String(getCurrentTrack()?.audioQuality || '').toLowerCase();
    menu.innerHTML = '';
    for (const opt of QUALITY_OPTIONS) {
      const isCurrent = opt.q === currentQuality;
      const isActual = opt.q === actual;
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quality-option' + (isCurrent ? ' current' : '');
      const name = document.createElement('span');
      name.className = 'q-name';
      name.textContent = `${isCurrent ? '✓ ' : ''}${opt.label}`;
      const meta = document.createElement('span');
      meta.className = 'q-meta';
      meta.textContent = opt.hint + (isActual ? ' · 实际' : '');
      btn.append(name, meta);
      btn.addEventListener('click', () => {
        closeQualityMenu();
        switchPlaybackQuality(opt.q);
      });
      li.append(btn);
      menu.appendChild(li);
    }
  }

  function toggleQualityMenu() {
    const menu = document.getElementById('np-quality-menu');
    const btn = document.getElementById('np-quality-btn');
    if (!menu || !btn) return;
    if (menu.hidden) {
      renderQualityMenu();
      menu.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
    } else {
      closeQualityMenu();
    }
  }

  async function switchPlaybackQuality(q, { track = null } = {}) {
    const opt = QUALITY_OPTIONS.find(o => o.q === q);
    if (!opt) return { ok: false, error: 'unknown quality' };
    manualQualitySelected = true;
    const token = ++qualitySwitchToken;

    try {
      await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playback_quality: q }),
      });
      currentQuality = q;
    } catch { /* 设置写失败不挡切换 */ }

    const t = track || getCurrentTrack();
    if (!t || !t.kugouId) {
      toast('当前没有在播曲目，新档位从下一首生效');
      return { ok: true, applied: q, deferred: true };
    }

    const audio = getAudio();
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
      if (!e.target?.closest?.('.quality-picker')) closeQualityMenu();
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') closeQualityMenu();
    });
    fetch('/api/settings')
      .then(r => (r.ok ? r.json() : null))
      .then(s => {
        const q = String(s?.playback_quality || 'flac').toLowerCase();
        if (QUALITY_LABEL[q]) currentQuality = q;
      })
      .catch(() => {});
  }

  return {
    needsRemoteCompactAudio,
    paintAudioQuality,
    switchPlaybackQuality,
    bindQualityPicker,
  };
}
