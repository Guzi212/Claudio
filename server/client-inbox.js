// 定向客户端短时离线信箱（in-memory）：
// 当 targetClientId 对应的 WS 暂不在线（如手机切后台或锁屏断连）时，
// 暂存 external-queue / client-control / host-reply，待该 clientId 重连 identify 后自动按序补发并清空。

export const DEFAULT_INBOX_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_PER_CLIENT = 20;
export const DEFAULT_MAX_CLIENTS = 200;

export function normalizeClientDelivery(result) {
  if (typeof result === 'number') {
    const delivered = Number.isFinite(result) && result > 0 ? Math.trunc(result) : 0;
    return { delivered, queued: false, pending: 0 };
  }
  if (result && typeof result === 'object') {
    const delivered = Number.isFinite(result.delivered) && result.delivered > 0
      ? Math.trunc(result.delivered)
      : 0;
    const pending = Number.isFinite(result.pending) && result.pending > 0
      ? Math.trunc(result.pending)
      : 0;
    return { delivered, queued: Boolean(result.queued), pending };
  }
  return { delivered: 0, queued: false, pending: 0 };
}

function normalizeClientId(clientId) {
  return typeof clientId === 'string' ? clientId.trim() : '';
}

const COLLAPSIBLE_PREF_CONTROLS = new Set(['volume', 'loop', 'auto-continue']);

function isQueueBoundControl(event) {
  if (!event || event.type !== 'client-control') return false;
  return !COLLAPSIBLE_PREF_CONTROLS.has(event.command);
}

function isPlayPauseControl(event) {
  if (!event || event.type !== 'client-control') return false;
  return event.command === 'play' || event.command === 'pause';
}

export function createClientInbox({
  ttlMs = DEFAULT_INBOX_TTL_MS,
  maxPerClient = DEFAULT_MAX_PER_CLIENT,
  maxClients = DEFAULT_MAX_CLIENTS,
  now = () => Date.now(),
} = {}) {
  const safeTtlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_INBOX_TTL_MS;
  const safeMaxPerClient = Number.isInteger(maxPerClient) && maxPerClient > 0
    ? maxPerClient
    : DEFAULT_MAX_PER_CLIENT;
  const safeMaxClients = Number.isInteger(maxClients) && maxClients > 0
    ? maxClients
    : DEFAULT_MAX_CLIENTS;

  /** @type {Map<string, { items: Array<{ event: any, queuedAt: number, expiresAt: number }>, updatedAt: number }>} */
  const buckets = new Map();

  function currentTime(overrideNow) {
    return typeof overrideNow === 'number' && Number.isFinite(overrideNow)
      ? overrideNow
      : now();
  }

  function pruneBucket(id, t) {
    const bucket = buckets.get(id);
    if (!bucket) return null;
    const alive = bucket.items.filter(item => item.expiresAt > t);
    if (!alive.length) {
      buckets.delete(id);
      return null;
    }
    bucket.items = alive;
    return bucket;
  }

  function prune({ now: overrideNow } = {}) {
    const t = currentTime(overrideNow);
    let removed = 0;
    for (const [id, bucket] of buckets) {
      const before = bucket.items.length;
      const alive = bucket.items.filter(item => item.expiresAt > t);
      removed += before - alive.length;
      if (!alive.length) buckets.delete(id);
      else bucket.items = alive;
    }
    return removed;
  }

  function evictOverflowClients(t) {
    if (buckets.size <= safeMaxClients) return;
    prune({ now: t });
    while (buckets.size > safeMaxClients) {
      let oldestId = null;
      let oldestTs = Infinity;
      for (const [id, bucket] of buckets) {
        if (bucket.updatedAt < oldestTs) {
          oldestTs = bucket.updatedAt;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      buckets.delete(oldestId);
    }
  }

  function enqueue(clientId, event, { now: overrideNow } = {}) {
    const id = normalizeClientId(clientId);
    if (!id || !event || typeof event !== 'object') {
      return { queued: false, pending: 0, expiresAt: null };
    }
    const t = currentTime(overrideNow);
    let bucket = pruneBucket(id, t);
    if (!bucket) {
      bucket = { items: [], updatedAt: t };
      buckets.set(id, bucket);
    }

    const expiresAt = t + safeTtlMs;
    const items = bucket.items;

    if (event.type === 'external-queue') {
      if (event.mode !== 'append') {
        // 替换歌单：丢弃更早的待发歌单及依赖旧队列的播控指令，保留文字回复与音量控制。
        bucket.items = items.filter(entry =>
          entry.event?.type !== 'external-queue' && !isQueueBoundControl(entry.event),
        );
        bucket.items.push({ event, queuedAt: t, expiresAt });
      } else {
        // 连续 append 或 replace 后紧跟 append：合并到队尾同批 external-queue，避免重连瞬发竞态跳歌。
        const last = items[items.length - 1];
        if (last?.event?.type === 'external-queue') {
          const prev = last.event;
          const mergedTracks = [
            ...(Array.isArray(prev.tracks) ? prev.tracks : []),
            ...(Array.isArray(event.tracks) ? event.tracks : []),
          ];
          last.event = {
            ...prev,
            tracks: mergedTracks,
            ...(event.say ? { say: event.say } : {}),
            ...(event.reason ? { reason: event.reason } : {}),
            ...(event.queuedAt ? { queuedAt: event.queuedAt } : {}),
            ...(event.agentId ? { agentId: event.agentId } : {}),
            ...(event.agentName ? { agentName: event.agentName } : {}),
            ...(typeof event.autoContinue === 'boolean' ? { autoContinue: event.autoContinue } : {}),
            ...(typeof event.loop === 'boolean' ? { loop: event.loop } : {}),
          };
          last.queuedAt = t;
          last.expiresAt = expiresAt;
        } else {
          bucket.items.push({ event, queuedAt: t, expiresAt });
        }
      }
    } else if (event.type === 'client-control' && COLLAPSIBLE_PREF_CONTROLS.has(event.command)) {
      bucket.items = items.filter(entry =>
        !(entry.event?.type === 'client-control' && entry.event?.command === event.command),
      );
      bucket.items.push({ event, queuedAt: t, expiresAt });
    } else if (event.type === 'continue-pool') {
      bucket.items = items.filter(entry => entry.event?.type !== 'continue-pool');
      bucket.items.push({ event, queuedAt: t, expiresAt });
    } else if (isPlayPauseControl(event)) {
      const last = items[items.length - 1];
      if (last && isPlayPauseControl(last.event)) {
        last.event = event;
        last.queuedAt = t;
        last.expiresAt = expiresAt;
      } else {
        bucket.items.push({ event, queuedAt: t, expiresAt });
      }
    } else {
      bucket.items.push({ event, queuedAt: t, expiresAt });
    }

    if (bucket.items.length > safeMaxPerClient) {
      bucket.items.splice(0, bucket.items.length - safeMaxPerClient);
    }
    bucket.updatedAt = t;
    evictOverflowClients(t);

    return {
      queued: true,
      pending: bucket.items.length,
      expiresAt,
    };
  }

  function drain(clientId, { now: overrideNow } = {}) {
    const id = normalizeClientId(clientId);
    if (!id) return [];
    const t = currentTime(overrideNow);
    const bucket = buckets.get(id);
    if (!bucket) return [];
    buckets.delete(id);
    return bucket.items
      .filter(item => item.expiresAt > t)
      .map(item => item.event);
  }

  function requeueFront(clientId, events, { now: overrideNow } = {}) {
    const id = normalizeClientId(clientId);
    if (!id || !Array.isArray(events) || !events.length) return 0;
    const t = currentTime(overrideNow);
    const existing = pruneBucket(id, t);
    const front = events
      .filter(evt => evt && typeof evt === 'object')
      .map(event => ({ event, queuedAt: t, expiresAt: t + safeTtlMs }));
    if (!front.length) return existing?.items.length || 0;
    const merged = existing ? [...front, ...existing.items] : front;
    const trimmed = merged.length > safeMaxPerClient
      ? merged.slice(merged.length - safeMaxPerClient)
      : merged;
    buckets.set(id, { items: trimmed, updatedAt: t });
    evictOverflowClients(t);
    return trimmed.length;
  }

  function peek(clientId, { now: overrideNow } = {}) {
    const id = normalizeClientId(clientId);
    if (!id) return [];
    const t = currentTime(overrideNow);
    const bucket = pruneBucket(id, t);
    return bucket ? bucket.items.map(item => item.event) : [];
  }

  function pendingCount(clientId, { now: overrideNow } = {}) {
    const id = normalizeClientId(clientId);
    if (!id) return 0;
    const t = currentTime(overrideNow);
    const bucket = pruneBucket(id, t);
    return bucket ? bucket.items.length : 0;
  }

  function stats({ now: overrideNow } = {}) {
    prune({ now: overrideNow });
    let pending = 0;
    for (const bucket of buckets.values()) pending += bucket.items.length;
    return { clients: buckets.size, pending };
  }

  return {
    enqueue,
    drain,
    requeueFront,
    peek,
    pendingCount,
    prune,
    stats,
  };
}
