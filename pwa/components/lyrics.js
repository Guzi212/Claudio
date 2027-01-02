// 歌词面板 · LRC 解析 + 当前行/邻近行景深高亮 + 手动滚动暂避
const META_TAGS = new Set(['ti', 'ar', 'al', 'by', 'offset', 're', 've', 'au', 'la']);
const MANUAL_SCROLL_PAUSE_MS = 3000;

export function parseLRC(text) {
  if (typeof text !== 'string' || !text) return [];

  const TS_RE = /\[(\d{1,3}):(\d{1,2})(?:\.(\d{1,3}))?\]/g;
  const META_RE = /^\[([a-zA-Z]+):[^\]]*\]\s*$/;

  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const metaMatch = META_RE.exec(line);
    if (metaMatch && META_TAGS.has(metaMatch[1].toLowerCase())) continue;

    const timestamps = [];
    let lastEnd = 0;
    let m;
    TS_RE.lastIndex = 0;
    while ((m = TS_RE.exec(line)) !== null) {
      if (m.index !== lastEnd) break;
      const mm = parseInt(m[1], 10);
      const ss = parseInt(m[2], 10);
      const frac = m[3] ? parseInt(m[3], 10) / Math.pow(10, m[3].length) : 0;
      timestamps.push(mm * 60 + ss + frac);
      lastEnd = TS_RE.lastIndex;
    }

    if (timestamps.length === 0) continue;

    const lyricText = line.slice(lastEnd).trim();
    for (const t of timestamps) out.push({ time: t, text: lyricText });
  }

  out.sort((a, b) => a.time - b.time);
  return out;
}

let initialized = false;

export function init({ audio, container, getCurrentTrack } = {}) {
  if (!audio || !container) return null;
  initialized = true;

  let lines = [];
  let lineEls = [];
  let activeIdx = -1;
  let currentHash = null;
  let lastUpdateAt = 0;
  let externalTime = null;
  let userExpanded = true;
  let manualScrollUntil = 0;

  const noteManualScroll = () => {
    manualScrollUntil = Date.now() + MANUAL_SCROLL_PAUSE_MS;
  };
  container.addEventListener?.('wheel', noteManualScroll, { passive: true });
  container.addEventListener?.('touchmove', noteManualScroll, { passive: true });
  container.addEventListener?.('pointerdown', noteManualScroll, { passive: true });

  const toggle = document.getElementById('lyrics-toggle');
  if (toggle) {
    toggle.hidden = true;
    toggle.setAttribute('aria-expanded', 'true');
    toggle.addEventListener('click', () => {
      userExpanded = !userExpanded;
      manualScrollUntil = 0;
      syncVisibility();
      if (userExpanded) updateHighlight({ recenter: true });
    });
  }

  function syncVisibility() {
    const hasLyrics = lines.length > 0;
    if (toggle) {
      toggle.hidden = !hasLyrics;
      toggle.setAttribute('aria-expanded', String(userExpanded));
      toggle.textContent = userExpanded ? '收起歌词' : '歌词';
    }
    container.classList.toggle('hidden', !hasLyrics || !userExpanded);
  }

  function clearLyrics() {
    lines = [];
    lineEls = [];
    activeIdx = -1;
    manualScrollUntil = 0;
    container.textContent = '';
    syncVisibility();
  }

  async function loadLyric(track) {
    if (!track || track.isTts) {
      currentHash = null;
      clearLyrics();
      return;
    }
    const hash = track.kugouId;
    if (!hash) {
      currentHash = null;
      clearLyrics();
      return;
    }
    if (hash === currentHash) return;
    currentHash = hash;

    let lrcText = '';
    try {
      const res = await fetch(`/api/lyric?hash=${encodeURIComponent(hash)}`);
      if (res.ok) {
        const data = await res.json();
        lrcText = data?.lyric || '';
      }
    } catch {
      lrcText = '';
    }

    if (hash !== currentHash) return;

    lines = parseLRC(lrcText);
    renderLines();
  }

  function renderLines() {
    container.textContent = '';
    lineEls = [];
    manualScrollUntil = 0;
    if (!lines.length) {
      syncVisibility();
      return;
    }
    syncVisibility();
    const frag = document.createDocumentFragment();
    for (let i = 0; i < lines.length; i++) {
      const div = document.createElement('div');
      div.className = 'lyric-line';
      div.dataset.idx = String(i);
      div.textContent = lines[i].text || '\u00a0';
      lineEls.push(div);
      frag.appendChild(div);
    }
    container.appendChild(frag);
    activeIdx = -1;
    updateHighlight({ recenter: true });
  }

  function centerLine(line) {
    const panel = container.getBoundingClientRect();
    const rect = line.getBoundingClientRect();
    const top = container.scrollTop + rect.top - panel.top - container.clientTop
      - (container.clientHeight - rect.height) / 2;
    container.scrollTop = Math.max(0, top);
  }

  function applyDepthClasses(prevIdx, nextIdx) {
    const touched = [prevIdx - 1, prevIdx, prevIdx + 1];
    for (const i of touched) {
      if (i >= 0 && lineEls[i]) {
        lineEls[i].classList.remove('active');
        lineEls[i].classList.remove('near');
      }
    }
    if (nextIdx >= 0 && lineEls[nextIdx]) {
      lineEls[nextIdx].classList.add('active');
      if (nextIdx > 0 && lineEls[nextIdx - 1]) lineEls[nextIdx - 1].classList.add('near');
      if (nextIdx + 1 < lineEls.length && lineEls[nextIdx + 1]) lineEls[nextIdx + 1].classList.add('near');
    }
  }

  function updateHighlight({ recenter = false } = {}) {
    if (!lines.length) return;
    const now = Number.isFinite(externalTime) ? externalTime : (audio.currentTime || 0);

    let idx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].time <= now) idx = i;
      else break;
    }

    if (idx === activeIdx && !recenter) return;
    if (!lineEls.length) lineEls = Array.from(container.querySelectorAll('.lyric-line'));
    applyDepthClasses(activeIdx, idx);
    activeIdx = idx;
    if (idx >= 0 && lineEls[idx] && userExpanded) {
      if (recenter || Date.now() >= manualScrollUntil) {
        centerLine(lineEls[idx]);
      }
    }
  }

  audio.addEventListener('loadedmetadata', () => {
    const track = typeof getCurrentTrack === 'function' ? getCurrentTrack() : null;
    loadLyric(track);
    updateHighlight({ recenter: true });
  });

  audio.addEventListener('timeupdate', () => {
    if (!audio.paused) externalTime = null;
    const t = Date.now();
    if (t - lastUpdateAt < 120) return;
    lastUpdateAt = t;
    updateHighlight();
  });

  audio.addEventListener('seeked', () => {
    externalTime = null;
    manualScrollUntil = 0;
    updateHighlight({ recenter: true });
  });

  audio.addEventListener('emptied', () => {
    currentHash = null;
    externalTime = null;
    clearLyrics();
  });

  function setExternalTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    externalTime = seconds;
    updateHighlight();
  }

  return { loadLyric, refresh: renderLines, setExternalTime };
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const tryAuto = () => {
    if (initialized) return;
    const registry = window.__claudioInit;
    if (registry && registry.lyrics) return;

    const panel = document.getElementById('lyrics-panel');
    const audioEl = document.getElementById('audio');
    if (!panel || !audioEl) return;

    let currentTrack = null;
    const api = init({
      audio: audioEl,
      container: panel,
      getCurrentTrack: () => currentTrack,
    });
    window.addEventListener('claudio:trackchange', (ev) => {
      currentTrack = ev.detail || null;
      api?.loadLyric(currentTrack);
    });
    window.addEventListener('claudio:lyric-time', (ev) => {
      api?.setExternalTime(ev?.detail?.currentTime);
    });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', tryAuto);
  } else {
    tryAuto();
  }
}
