import { dbApi as defaultDb } from '../db.js';
import { applyControl, SCENE_PREF_KEY } from '../playback-control.js';
import { normalizeClientDelivery } from '../client-inbox.js';

const CLIENT_CONTROL_COMMANDS = new Set(['play', 'pause', 'toggle', 'next', 'prev', 'jump', 'volume', 'loop', 'auto-continue']);

function normalizeToggleControlValue(raw) {
  if (raw == null || raw === '') return 'toggle';
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  if (s === 'toggle') return 'toggle';
  if (s === '1' || s === 'true' || s === 'on' || s === 'yes') return true;
  if (s === '0' || s === 'false' || s === 'off' || s === 'no') return false;
  return null;
}

export function mountControlRoute(app, deps = {}) {
  const db = deps.db || defaultDb;
  const broadcast = typeof deps.broadcast === 'function' ? deps.broadcast : () => {};
  const sendToClient = typeof deps.sendToClient === 'function' ? deps.sendToClient : () => 0;
  const getRuntime = typeof deps.getRuntime === 'function'
    ? deps.getRuntime
    : () => deps.runtime;
  const rememberVolume = typeof deps.rememberVolume === 'function' ? deps.rememberVolume : () => {};
  const onRuntimeChange = typeof deps.onRuntimeChange === 'function' ? deps.onRuntimeChange : () => {};

  app.post('/api/control', (req, res) => {
    const body = req.body || {};
    const targetClientId = typeof body.targetClientId === 'string' ? body.targetClientId.trim().slice(0, 80) : '';
    if (targetClientId) {
      const command = String(body.command || '').trim().toLowerCase();
      if (!CLIENT_CONTROL_COMMANDS.has(command)) {
        res.status(400).json({ ok: false, error: `不支持的定向指令: ${command || '(empty)'}` });
        return;
      }
      let value = body.value ?? body.arg;
      if (command === 'loop' || command === 'auto-continue') {
        const normalized = normalizeToggleControlValue(value);
        if (normalized == null) {
          res.status(400).json({ ok: false, error: `${command} 的 value 必须是布尔值、on/off 或 toggle` });
          return;
        }
        value = normalized;
      }
      const say = typeof body.say === 'string' ? body.say.trim().slice(0, 300) : '';
      const delivery = normalizeClientDelivery(sendToClient(targetClientId, {
        type: 'client-control',
        targetClientId,
        command,
        value,
        ...(say ? { say } : {}),
      }));
      if (delivery.ok === false) {
        res.status(delivery.busy ? 503 : 500).json({
          ok: false,
          error: '离线暂存写入失败，请稍后重试',
          command,
          ...(command === 'loop' || command === 'auto-continue' ? { value } : {}),
          targetClientId,
          delivered: 0,
          queued: false,
          pending: delivery.pending,
        });
        return;
      }
      res.json({
        ok: true,
        command,
        ...(command === 'loop' || command === 'auto-continue' ? { value } : {}),
        targetClientId,
        delivered: delivery.delivered,
        queued: delivery.queued,
        pending: delivery.pending,
      });
      return;
    }

    const runtime = getRuntime();
    if (!runtime) {
      res.status(500).json({ ok: false, error: 'runtime 不可用' });
      return;
    }
    if (body.agentId || body.agentName) {
      const id = String(body.agentId || body.agentName).trim().slice(0, 60);
      const name = String(body.agentName || body.agentId).trim().slice(0, 60);
      if (id && id.toLowerCase() !== 'desktop-shell') {
        runtime.activeAgent = { id, name: name || id, updatedAt: new Date().toISOString() };
      }
    }
    const result = applyControl(runtime, {
      command: body.command,
      value: body.value,
      arg: body.value,
      db,
    });
    if (!result.ok) {
      res.status(result.status || 400).json(result);
      return;
    }
    if (result.feedback) {
      try { db.addFeedback(result.feedback); } catch { /* 反馈写失败不影响控制 */ }
    }
    if (result.command === 'volume') {
      try { rememberVolume(result.volume, { force: true }); } catch { /* 音量记失败不影响这次控制 */ }
      try {
        db.addVolumeObservation?.({
          volume: result.volume,
          trigger: body.trigger === 'adaptive' ? 'adaptive' : 'manual',
        });
      } catch { /* 音量观察失败不影响控制 */ }
    }
    if (result.command === 'scene') {
      try {
        if (result.scene?.id === 'auto') db.delPref?.(SCENE_PREF_KEY);
        else db.setPref?.(SCENE_PREF_KEY, JSON.stringify(result.scene));
      } catch { /* 场景落盘失败不影响控制 */ }
    }
    onRuntimeChange();
    broadcast({ type: 'state', runtime });
    res.json(result);
  });
}
