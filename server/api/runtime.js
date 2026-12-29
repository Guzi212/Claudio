import { playbackStatus, queueFinished } from '../playback-control.js';
import { applyRuntimePlayback, reportedQueueIndex } from '../queue-source.js';
import { stateBroadcast } from '../runtime-events.js';
import { activeContinueBoundary, continueFromPool, takeContinueBatchForClient } from '../continue-pool.js';

export function mountRuntimeRoutes(app, { runtime, broadcast, db, random, statusOptions = () => ({}), canReportState = () => true, onRuntimeChange = () => {} }) {
  for (const path of ['/api/status', '/api/now']) {
    app.get(path, (_req, res) => res.json(playbackStatus(runtime, statusOptions())));
  }

  function finish(req, res, stale = false, { allowEmptyContinue = false } = {}) {
    const emptyEnded = allowEmptyContinue && (!Array.isArray(runtime.queue) || runtime.queue.length === 0);
    const continued = Boolean((queueFinished(runtime) || emptyEnded) && continueFromPool(runtime, { db }));
    if (!stale || continued) onRuntimeChange();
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
    const stale = index < 0 || (edge && ((ended === true && (edge.fromEmpty && edge.awaitingPlayback || !Number.isInteger(index) || absolute < edge.index))
      || (edge.awaitingPlayback && typeof index === 'number' && absolute < edge.index)));
    if (!stale) {
      applyRuntimePlayback(runtime, { index, paused, ended });
      if (edge && ended !== true && paused === false && index === runtime.index) edge.awaitingPlayback = false;
    }
    finish(req, res, Boolean(stale), { allowEmptyContinue: !stale && ended === true });
  });

  // 手机独立端隔离续播接口：按 clientId 从专属续播池或全局续播池只读副本拉取下一批不重复曲目，
  // 严禁改写电脑端全局 runtime 队列、播放进度或全局续播池游标。
  app.post('/api/runtime/continue', (req, res) => {
    const body = req.body || {};
    const clientId = typeof body.clientId === 'string' ? body.clientId.trim().slice(0, 80) : '';
    if (!clientId) {
      res.status(400).json({ ok: false, error: 'clientId 不能为空' });
      return;
    }
    if (body.excludeIds != null && !Array.isArray(body.excludeIds)) {
      res.status(400).json({ ok: false, error: 'excludeIds 必须是数组' });
      return;
    }
    if (body.batchSize != null && (!Number.isInteger(body.batchSize) || body.batchSize < 1 || body.batchSize > 50)) {
      res.status(400).json({ ok: false, error: 'batchSize 必须是 1 到 50 的整数' });
      return;
    }
    const currentTrackId = typeof body.currentTrackId === 'string' ? body.currentTrackId.trim().slice(0, 200) : '';
    const result = takeContinueBatchForClient(runtime, clientId, {
      excludeIds: body.excludeIds || [],
      currentTrackId,
      batchSize: body.batchSize,
      db,
      ...(typeof random === 'function' ? { random } : {}),
    });
    if (result.ok === false) {
      res.status(result.busy ? 503 : 500).json({
        ok: false,
        clientId,
        continued: false,
        tracks: [],
        reason: result.reason || 'storage_error',
        ...(result.poolScope ? { poolScope: result.poolScope } : {}),
        error: '续播池进度保存失败，请稍后重试',
        continuePool: result.continuePool,
      });
      return;
    }
    res.json({
      ok: true,
      clientId,
      continued: result.continued,
      tracks: result.tracks,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.poolScope ? { poolScope: result.poolScope } : {}),
      continuePool: result.continuePool,
    });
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
      } else {
        return finish(req, res, false, { allowEmptyContinue: true });
      }
    }
    finish(req, res);
  });
}
