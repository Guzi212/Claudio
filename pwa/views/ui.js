// 全局 UI 帮手：错误条 / 状态栏 / toast / 布尔配置解析 / 按钮防重入。各视图共用。
const getEl = id => globalThis.document?.getElementById?.(id) || null;

export function showAlert(msg) {
  const alertBar = getEl('alert-bar');
  if (!alertBar) return;
  alertBar.textContent = msg;
  alertBar.classList.remove('hidden');
}

export function clearAlert() {
  const alertBar = getEl('alert-bar');
  if (!alertBar) return;
  alertBar.classList.add('hidden');
}

export function setStatus(text) {
  const statusEl = getEl('status');
  if (!statusEl) return;
  if (statusEl.textContent !== text) statusEl.textContent = text;
}

let toastTimer = null;
export function toast(msg, { duration = 1800 } = {}) {
  const toastEl = getEl('toast');
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastTimer = null;
    toastEl.classList.add('hidden');
  }, duration);
}

export function parseBoolSetting(raw, fallback = true) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return fallback;
  if (['1', 'true', 'on', 'yes'].includes(s)) return true;
  if (['0', 'false', 'off', 'no'].includes(s)) return false;
  return fallback;
}

export async function withBusyButton(btn, busyText, task) {
  if (!btn) return task();
  btn.disabled = true;
  const original = btn.textContent;
  if (busyText) btn.textContent = busyText;
  try {
    return await task();
  } finally {
    if (busyText) btn.textContent = original;
    btn.disabled = false;
  }
}
