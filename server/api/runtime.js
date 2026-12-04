import { playbackStatus, queueFinished } from '../playback-control.js';
import { applyRuntimePlayback, reportedQueueIndex } from '../queue-source.js';
import { stateBroadcast } from '../runtime-events.js';
import { activeContinueBoundary, continueFromPool } from '../continue-pool.js';

export function mountRuntimeRoutes(app, { runtime, broadcast, db, statusOptions = () => ({}), canReportState = () => true }) {
  for (const path of ['/api/status', '/api/now']) {
    app.get(path, (_req, res) => res.json(playbackStatus(runtime, statusOptions())));
  }

  function finish(req, res, stale = false) {
    const continued = queueFinished(runtime) && continueFromPool(runtime, { db });
    // 续播是服务端的新播放指令，不能让报告 ended 的页面把它当作自己的回声。
    broadcast(stateBroadcast(runtime, continued ? undefined : req.body?.clientId));
    res.json({ ok: true, index: runtime.index, queueOffset: runtime.queueOffset || 0, paused: playbackStatus(runtime).paused, continued, stale });
  }

  app.post('/api/runtime/state', (req, res) => {
    const { paused, ended, clientId } = req.body || {};
    if (clientId && !canReportState(clientId)) {
      res.json({ ok: true, index: runtime.index, queueOffset: runtime.queueOffset || 0, paused: playbackStatus(runtime).paused, continued: false, stale: true });
      return;
    }
    const index = reportedQueueIndex(runtime, req.body);
    const absolute = index + (runtime.queueOffset || 0);
    const edge = activeContinueBoundary(runtime);
    const stale = index < 0 || (edge && ((ended === true && (!Number.isInteger(index) || absolute < edge.index))
      || (edge.awaitingPlayback && typeof index === 'number' && absolute < edge.index)));
    if (!stale) {
      applyRuntimePlayback(runtime, { index, paused, ended });
      if (edge && ended === false && paused === false && index === runtime.index) edge.awaitingPlayback = false;
    }
    finish(req, res, Boolean(stale));
  });

  app.post('/api/runtime/advance', (req, res) => {
    const explicit = reportedQueueIndex(runtime, req.body);
    const edge = activeContinueBoundary(runtime);
    if (explicit < 0) return finish(req, res, true);
    if (typeof explicit === 'number' && Number.isFinite(explicit)) {
      applyRuntimePlayback(runtime, { index: explicit, ended: false });
    } else if (!edge?.awaitingPlayback) {
      if (runtime.index < runtime.queue.length - 1) {
        applyRuntimePlayback(runtime, { index: runtime.index + 1, ended: false });
      } else if (runtime.queue.length) {
        applyRuntimePlayback(runtime, { paused: true, ended: true });
      }
    }
    finish(req, res);
  });
}
