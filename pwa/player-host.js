// 播放页主持人口播栏、时辰昼夜切换、场景胶囊、临时意图、提问表单与像素小人状态控制。
import { showAlert, toast, parseBoolSetting } from './views/ui.js';
import { getClientId } from './client-id.js';
import { detectClientKind, detectClientOrigin } from './mobile-mode.js';
import { hostSprite, PIXEL_HOST_SPRITES, readPixelHostEnabled } from './host-mood.js';

export function editionLabelFor(date = new Date()) {
  const hour = date.getHours();
  if (hour >= 5 && hour < 11) return '清晨场';
  if (hour >= 11 && hour < 14) return '午间场';
  if (hour >= 14 && hour < 17) return '下午场';
  if (hour >= 17 && hour < 21) return '傍晚场';
  return '深夜场';
}

// Ink palette follows the same hour bands as the edition label.
export function daypartFor(date = new Date()) {
  const hour = date.getHours();
  if (hour >= 5 && hour < 11) return 'dawn';
  if (hour >= 11 && hour < 14) return 'noon';
  if (hour >= 14 && hour < 17) return 'afternoon';
  if (hour >= 17 && hour < 21) return 'dusk';
  return 'night';
}

let editionIntervalId = null;

export function paintEdition() {
  const now = new Date();
  const el = document.getElementById('edition-label');
  const nextLabel = editionLabelFor(now);
  if (el && el.textContent !== nextLabel) el.textContent = nextLabel;
  const daypart = daypartFor(now);
  const root = document.documentElement;
  if (root && root.dataset && root.dataset.daypart !== daypart) {
    root.dataset.daypart = daypart;
  }
  const symbol = document.getElementById('edition-symbol');
  const nextSymbol = daypart === 'night' ? '#moon' : '#sun';
  if (symbol && symbol.getAttribute('href') !== nextSymbol) {
    symbol.setAttribute('href', nextSymbol);
  }
}

export function startEditionClock() {
  paintEdition();
  if (editionIntervalId) clearInterval(editionIntervalId);
  editionIntervalId = setInterval(() => {
    if (globalThis.document?.visibilityState === 'hidden') return;
    paintEdition();
  }, 60 * 1000);
}

export function createHostController({
  getQueueLength,
  getCurrentTrack,
  isStandalone,
  markActivated,
  markStandaloneDirectSession,
  waitKeepalive,
  applyAdaptiveVolume,
}) {
  let activeAgent = null;
  let wsConnected = true;
  let appliedSay = '';
  let lastReason = '';
  let queuedAt = '';
  let hostFlash = null;
  let hostFlashTimer = null;
  let hostLoadingCount = 0;
  let hostPlaying = false;
  let lastPixelSpriteSrc = '';
  let hostAskPending = false;
  let hostAskTimer = null;

  function setConsoleDialog(text) {
    const el = document.getElementById('console-dialog-text');
    if (!el || !text) return;
    el.textContent = text.length > 72 ? `${text.slice(0, 70)}…` : text;
  }

  function updatePixelHost() {
    const enabled = readPixelHostEnabled();
    const nextSrc = hostSprite({
      playing: hostPlaying,
      loading: hostLoadingCount > 0,
      queueEmpty: getQueueLength() === 0,
      flash: hostFlash,
    });
    const spriteEl = document.getElementById('pixel-host-sprite');
    if (spriteEl && spriteEl.getAttribute('src') !== nextSrc) {
      spriteEl.setAttribute('src', nextSrc);
      if (lastPixelSpriteSrc && typeof spriteEl.animate === 'function'
        && !globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        spriteEl.animate(
          [
            { opacity: 0.72, transform: 'translateY(4px) scale(0.96)' },
            { opacity: 1, transform: 'none' },
          ],
          { duration: 200, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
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

  function setHostPlaying(isPlaying) {
    hostPlaying = Boolean(isPlaying);
    updatePixelHost();
  }

  function paintHostChrome() {
    const agentName = activeAgent?.name || 'Claudio';
    const agentNameEl = document.getElementById('host-agent-name');
    if (agentNameEl && agentNameEl.textContent !== agentName) agentNameEl.textContent = agentName;
    const roleChipEl = document.getElementById('host-role-chip');
    if (roleChipEl && roleChipEl.textContent !== '电台主持人') {
      roleChipEl.textContent = '电台主持人';
    }
    const footerStatusEl = document.getElementById('footer-agent-status');
    if (footerStatusEl) {
      const nextStatus = wsConnected ? `${agentName} 在线` : `${agentName} 离线`;
      if (footerStatusEl.textContent !== nextStatus) footerStatusEl.textContent = nextStatus;
      footerStatusEl.closest('.connection')?.classList.toggle('is-offline', !wsConnected);
    }

    const queueLen = getQueueLength();
    const line = document.getElementById('host-line');
    if (line) {
      const text = String(appliedSay || '').trim();
      const nextLine = text || (!queueLen ? '我在。让我挑一首适合现在的歌。' : '');
      if (line.textContent !== nextLine) line.textContent = nextLine;
    }
    const time = document.getElementById('host-time');
    if (!time) return;
    if (queuedAt) {
      const when = new Date(queuedAt);
      if (!Number.isNaN(when.getTime())) {
        const hh = String(when.getHours()).padStart(2, '0');
        const mm = String(when.getMinutes()).padStart(2, '0');
        time.hidden = false;
        const nextTime = `· ${hh}:${mm} 点歌`;
        if (time.textContent !== nextTime) time.textContent = nextTime;
        return;
      }
    }
    if (!queueLen) {
      time.hidden = false;
      const nextOnline = wsConnected ? '· 在线' : '· 离线';
      if (time.textContent !== nextOnline) time.textContent = nextOnline;
      return;
    }
    time.hidden = true;
    time.textContent = '';
  }

  function applyConnectionState(connected) {
    wsConnected = Boolean(connected);
    paintHostChrome();
  }

  function setHostLineText(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    appliedSay = clean;
    setConsoleDialog(clean);
    const line = document.getElementById('host-line');
    if (line && line.textContent !== clean) line.textContent = clean;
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

  function paintScene(scene) {
    const id = typeof scene === 'string' ? scene : String(scene?.id || 'auto');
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

  async function hydrateMemoryContext({ hasServerVolume = false } = {}) {
    if (globalThis.location?.protocol === 'file:') return;
    try {
      const [briefRes, settingsRes] = await Promise.allSettled([
        fetch('/api/memory/brief').then(r => (r.ok ? r.json() : null)),
        fetch('/api/settings').then(r => (r.ok ? r.json() : null)),
      ]);
      const brief = briefRes.status === 'fulfilled' ? briefRes.value : null;
      const settings = settingsRes.status === 'fulfilled' ? settingsRes.value : null;
      if (!brief) return;
      syncIntentUi(brief.activeIntent?.text || '');
      if (brief.scene) paintScene(brief.scene);
      const adaptiveOn = parseBoolSetting(settings?.adaptive_volume_enabled, true);
      const suggested = brief.context?.suggestedVolume;
      if (!hasServerVolume && adaptiveOn && !brief.context?.coldStart && Number.isFinite(suggested)) {
        applyAdaptiveVolume(suggested);
      }
    } catch { /* ignore */ }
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
      const keepaliveStarted = waitKeepalive.start();
      setHostAskPending(true, '', { buttonText: '发送中…' });
      const cur = getCurrentTrack();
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
            standalone: isStandalone(),
            nowPlaying: cur ? { title: cur.title || '', artist: cur.artist || '' } : null,
          }),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.ok) {
          throw new Error(data.error || `HTTP ${r.status}`);
        }
        input.value = '';
        if (isStandalone()) markStandaloneDirectSession();
        setHostAskPending(true, '已发给主持人，正在为你处理…');
      } catch (err) {
        if (keepaliveStarted || waitKeepalive.isActive()) waitKeepalive.stop({ pause: true });
        setHostAskPending(false);
        showAlert(`发送给主持人失败：${err.message}`);
      }
    });
  }

  return {
    getActiveAgent: () => activeAgent,
    setActiveAgent: next => { activeAgent = next || null; },
    getAppliedSay: () => appliedSay,
    setAppliedSay: next => { appliedSay = String(next || ''); },
    getLastReason: () => lastReason,
    setLastReason: next => { lastReason = String(next || ''); },
    getQueuedAt: () => queuedAt,
    setQueuedAt: next => { queuedAt = String(next || ''); },
    isHostAskPending: () => hostAskPending,
    setHostAskPending,
    setConsoleDialog,
    setHostLineText,
    paintHostChrome,
    applyConnectionState,
    updatePixelHost,
    triggerHostFlash,
    setHostLoading,
    setHostPlaying,
    paintScene,
    bindScenePills,
    bindIntentForm,
    hydrateMemoryContext,
    bindHostAskForm,
  };
}
