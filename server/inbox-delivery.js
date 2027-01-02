// 定向客户端投递与离线信箱补发/退避重排协调器（从 server/app.js 拆出）。

const DEFAULT_INBOX_FLUSH_RETRY_DELAYS_MS = [50, 100, 200, 400, 800];

export function createInboxDelivery({
  clientInbox,
  wsClients,
  flushRetryDelaysMs,
  transformFlushedEvent = (evt) => evt,
}) {
  const flushRetryDelays = Array.isArray(flushRetryDelaysMs)
    ? flushRetryDelaysMs.filter(ms => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0)
    : DEFAULT_INBOX_FLUSH_RETRY_DELAYS_MS;
  const pendingFlushTimers = new Map();
  const pendingRequeues = new Map();

  function clearFlushTimer(clientId) {
    const entry = pendingFlushTimers.get(clientId);
    if (entry) {
      clearTimeout(entry.timer);
      pendingFlushTimers.delete(clientId);
    }
  }

  function clearFlushTimerForSocket(clientId, ws) {
    if (!clientId) return;
    const pending = pendingFlushTimers.get(clientId);
    if (pending && pending.ws === ws) clearFlushTimer(clientId);
  }

  function clearRequeueEntry(clientId) {
    const entry = pendingRequeues.get(clientId);
    if (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      pendingRequeues.delete(clientId);
    }
  }

  function clearAllTimers() {
    for (const entry of pendingFlushTimers.values()) clearTimeout(entry.timer);
    pendingFlushTimers.clear();
    for (const entry of pendingRequeues.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    pendingRequeues.clear();
  }

  function retryRequeueFront(clientId, attempt) {
    const entry = pendingRequeues.get(clientId);
    if (!entry) return;
    entry.timer = null;
    const res = clientInbox.requeueFront(clientId, entry.events);
    if (res.ok) {
      pendingRequeues.delete(clientId);
      return;
    }
    if (res.busy && attempt < flushRetryDelays.length) {
      const timer = setTimeout(() => {
        retryRequeueFront(clientId, attempt + 1);
      }, flushRetryDelays[attempt]);
      timer.unref?.();
      entry.timer = timer;
      return;
    }
    pendingRequeues.delete(clientId);
  }

  function scheduleRequeueFront(clientId, events) {
    if (!clientId || !Array.isArray(events) || !events.length) return;
    const existing = pendingRequeues.get(clientId);
    if (existing?.timer) clearTimeout(existing.timer);
    const combined = existing ? [...existing.events, ...events] : events;
    const res = clientInbox.requeueFront(clientId, combined);
    if (res.ok) {
      pendingRequeues.delete(clientId);
      return;
    }
    if (res.busy && flushRetryDelays.length > 0) {
      const timer = setTimeout(() => {
        retryRequeueFront(clientId, 1);
      }, flushRetryDelays[0]);
      timer.unref?.();
      pendingRequeues.set(clientId, { events: combined, timer });
      return;
    }
    pendingRequeues.delete(clientId);
  }

  function flushPendingToClient(clientId, ws, attempt = 0) {
    clearFlushTimer(clientId);
    if (!clientId || !ws || ws.readyState !== 1) return 0;

    if (pendingRequeues.has(clientId)) {
      const rq = pendingRequeues.get(clientId);
      const rqRes = clientInbox.requeueFront(clientId, rq.events);
      if (!rqRes.ok) {
        if (rqRes.busy && attempt < flushRetryDelays.length) {
          const timer = setTimeout(() => {
            flushPendingToClient(clientId, ws, attempt + 1);
          }, flushRetryDelays[attempt]);
          timer.unref?.();
          pendingFlushTimers.set(clientId, { timer, ws });
        }
        return 0;
      }
      clearRequeueEntry(clientId);
    }

    const claimed = clientInbox.claim(clientId);
    if (!claimed.ok) {
      if (claimed.busy && attempt < flushRetryDelays.length) {
        const timer = setTimeout(() => {
          flushPendingToClient(clientId, ws, attempt + 1);
        }, flushRetryDelays[attempt]);
        timer.unref?.();
        pendingFlushTimers.set(clientId, { timer, ws });
      }
      return 0;
    }

    const events = claimed.events;
    if (!events.length) return 0;

    let flushed = 0;
    for (let i = 0; i < events.length; i += 1) {
      if (ws.readyState !== 1) {
        scheduleRequeueFront(clientId, events.slice(i));
        break;
      }
      const evt = transformFlushedEvent(events[i], clientId);
      try {
        ws.send(JSON.stringify(evt));
        flushed += 1;
      } catch {
        scheduleRequeueFront(clientId, events.slice(i));
        break;
      }
    }
    return flushed;
  }

  function sendToClient(clientId, event) {
    const id = typeof clientId === 'string' ? clientId.trim() : '';
    if (!id) return { delivered: 0, queued: false, pending: 0 };

    const openTargets = [];
    for (const ws of wsClients.clientsForId(id)) {
      if (ws.readyState === 1) openTargets.push(ws);
    }

    if (openTargets.length > 0 && (clientInbox.pendingCount(id) > 0 || pendingRequeues.has(id))) {
      flushPendingToClient(id, openTargets[0]);
    }

    if (openTargets.length > 0 && clientInbox.pendingCount(id) === 0 && !pendingRequeues.has(id)) {
      const payload = JSON.stringify(event);
      let delivered = 0;
      for (const ws of openTargets) {
        if (ws.readyState === 1) {
          try {
            ws.send(payload);
            delivered += 1;
          } catch { /* ignore */ }
        }
      }
      if (delivered > 0) {
        return { delivered, queued: false, pending: clientInbox.pendingCount(id) };
      }
    }

    const queued = clientInbox.enqueue(id, event);
    if (queued.ok === false) {
      return {
        ok: false,
        delivered: 0,
        queued: false,
        pending: queued.pending,
        busy: Boolean(queued.busy),
        error: queued.error,
      };
    }
    return { delivered: 0, queued: queued.queued, pending: queued.pending };
  }

  return {
    sendToClient,
    flushPendingToClient,
    clearFlushTimerForSocket,
    clearAllTimers,
  };
}
