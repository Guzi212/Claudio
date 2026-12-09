// 每个页面一份，不进 localStorage。别的标签页不是「自己」，不能共用这份 id。
// 使用按标签页隔离的 sessionStorage 保底，避免手机切后台被系统重载后丢失 targetClientId 无法收到离线补发。
const SESSION_KEY = 'claudio_client_id';
const DIRECT_STATE_KEY = 'claudio_standalone_direct';

function readSessionClientId(root) {
  try {
    const raw = root.sessionStorage?.getItem?.(SESSION_KEY);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
  } catch {
    return '';
  }
}

function writeSessionClientId(root, id) {
  try {
    root.sessionStorage?.setItem?.(SESSION_KEY, id);
  } catch { /* 隐私模式或非浏览器环境忽略 */ }
}

export function readStandaloneDirectState(root = globalThis) {
  try {
    return root.sessionStorage?.getItem?.(DIRECT_STATE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeStandaloneDirectState(root = globalThis) {
  try {
    root.sessionStorage?.setItem?.(DIRECT_STATE_KEY, '1');
  } catch { /* 隐私模式或非浏览器环境忽略 */ }
}

export function getClientId() {
  const root = globalThis;
  if (!root.__claudioClientId) {
    const persisted = readSessionClientId(root);
    if (persisted) {
      root.__claudioClientId = persisted;
    } else {
      const randomUUID = root.crypto?.randomUUID?.bind(root.crypto);
      root.__claudioClientId = randomUUID
        ? randomUUID()
        : `claudio-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      writeSessionClientId(root, root.__claudioClientId);
    }
  }
  return root.__claudioClientId;
}
