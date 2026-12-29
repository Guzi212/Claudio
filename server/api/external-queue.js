// Bot 点歌入口。不调用内置模型。
// 每首歌走 music.resolveTrack：按配置模式选源或依次回落（酷狗 → 网易云 → QQ），失败记 unmatched。
import { dbApi as defaultDb } from '../db.js';
import { resolveTrack as defaultResolveTrack, normalizeProviderName } from '../services/music.js';
import { writeTracksToPlaylist as defaultWriteTracks } from '../services/kugou-playlist-write.js';
import { markQueueSource, queueFinished } from '../queue-source.js';
import { synthesize as defaultSynthesize } from '../tts.js';
import { mojibakeField, mojibakeError, COVER_MISSING_WARNING } from '../utf8-guard.js';
import { normalizeClientDelivery } from '../client-inbox.js';

export const DEFAULT_PLAYLIST_NAME = 'Claudio推荐';
const MAX_TRACKS = 100;
const MAX_REASON = 200;
const MAX_SAY = 500;
const MAX_SOURCE = 40;

function clipText(value, max) {
  const text = String(value ?? '').trim();
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, max).join('');
}
const TARGETS = new Set(['queue', 'kugou_playlist', 'both']);
const QUEUE_MODES = new Set(['replace', 'append']);
const PLAYLIST_MODES = new Set(['append', 'rewrite']);

function toQueueItem(track, { reason = '', queuedAt = '', source = 'bot' } = {}) {
  const provider = track.provider || 'kugou';
  const item = {
    title: track.title,
    artist: track.artist,
    album: track.album || '',
    duration: track.duration || 0,
    provider,
    id: track.providerTrackId || track.kugouId || '',
    kugouId: track.kugouId,
    audioUrl: track.upstreamUrl
      ? `/api/proxy?u=${encodeURIComponent(track.upstreamUrl)}`
      : null,
    audioQuality: track.audioQuality || null,
    comment: '',
    source: source || 'bot',
    queuedAt,
  };
  if (track.cover) item.cover = track.cover;
  const songReason = String(reason || '').trim();
  if (songReason) item.reason = songReason;
  return item;
}

function matchedView(want, track) {
  return {
    provider: track.provider || 'kugou',
    id: track.providerTrackId || track.kugouId || '',
    title: track.title,
    artist: track.artist,
    kugouId: track.kugouId,
    score: track.score ?? null,
    requested: {
      title: want.title,
      artist: want.artist || '',
    },
  };
}

export function mountExternalQueueRoutes(app, deps = {}) {
  const resolveTrack = deps.resolveTrack || defaultResolveTrack;
  const writeTracks = deps.writeTracks || defaultWriteTracks;
  const db = deps.db || defaultDb;
  const getRuntime = typeof deps.getRuntime === 'function'
    ? deps.getRuntime
    : () => deps.runtime;
  const broadcast = typeof deps.broadcast === 'function' ? deps.broadcast : () => {};
  const sendToClient = typeof deps.sendToClient === 'function' ? deps.sendToClient : () => 0;
  const synthesize = deps.synthesize || defaultSynthesize;
  const onRuntimeChange = typeof deps.onRuntimeChange === 'function' ? deps.onRuntimeChange : () => {};

  app.post('/api/queue/external', async (req, res) => {
    const body = req.body || {};
    const target = body.target == null || body.target === '' ? 'queue' : String(body.target);
    const mode = body.mode == null || body.mode === '' ? 'replace' : String(body.mode);
    const targetClientId = clipText(body.targetClientId, 80);
    const playlistMode = body.playlistMode == null || body.playlistMode === ''
      ? 'append'
      : String(body.playlistMode);
    const playlistName = String(body.playlistName == null || body.playlistName === ''
      ? DEFAULT_PLAYLIST_NAME
      : body.playlistName).trim() || DEFAULT_PLAYLIST_NAME;
    const say = clipText(body.say, MAX_SAY);
    const reason = clipText(body.reason, MAX_REASON);
    const requestSource = clipText(body.source, MAX_SOURCE) || 'bot';
    const agentId = clipText(body.agentId, 60) || requestSource;
    const agentName = clipText(body.agentName, 60)
      || (body.agentId ? agentId : (requestSource === 'bot' ? '外部 Agent' : requestSource));
    const queuedAt = new Date().toISOString();

    if (!TARGETS.has(target)) {
      res.status(400).json({ ok: false, error: "target 只能是 queue、kugou_playlist 或 both" });
      return;
    }
    if (!QUEUE_MODES.has(mode)) {
      res.status(400).json({ ok: false, error: "mode 只能是 replace 或 append" });
      return;
    }
    if (!PLAYLIST_MODES.has(playlistMode)) {
      res.status(400).json({ ok: false, error: "playlistMode 只能是 append 或 rewrite" });
      return;
    }
    if (body.autoContinue != null && typeof body.autoContinue !== 'boolean') {
      res.status(400).json({ ok: false, error: 'autoContinue 必须是布尔值' });
      return;
    }
    if (body.loop != null && typeof body.loop !== 'boolean') {
      res.status(400).json({ ok: false, error: 'loop 必须是布尔值' });
      return;
    }
    if (!Array.isArray(body.tracks) || body.tracks.length === 0) {
      res.status(400).json({ ok: false, error: 'tracks 必须是非空数组' });
      return;
    }
    const rawBatchProvider = body.provider == null ? '' : String(body.provider).trim();
    const batchProvider = rawBatchProvider ? normalizeProviderName(rawBatchProvider, { allowMulti: true }) : '';
    if (rawBatchProvider && !batchProvider) {
      res.status(400).json({ ok: false, error: `未知音乐源: ${rawBatchProvider}` });
      return;
    }
    if (body.tracks.length > MAX_TRACKS) {
      res.status(400).json({ ok: false, error: `tracks 最多 ${MAX_TRACKS} 首` });
      return;
    }

    const wants = [];
    const failed = [];
    for (const raw of body.tracks) {
      const title = String(raw?.title || '').trim();
      const artist = String(raw?.artist || '').trim();
      const hint = String(raw?.hint || '').trim();
      const id = String(raw?.id || '').trim();
      const hash = String(raw?.hash || raw?.kugouId || '').trim();
      const rawTrackProvider = raw?.provider == null ? '' : String(raw.provider).trim();
      const trackProvider = rawTrackProvider
        ? normalizeProviderName(rawTrackProvider, { allowMulti: true })
        : '';
      if (rawTrackProvider && !trackProvider) {
        failed.push({ title, artist, reason: `unknown provider: ${rawTrackProvider}` });
        continue;
      }
      if (!title && !hash && !id) {
        failed.push({ title: '', artist, reason: 'title required' });
        continue;
      }
      const badField = mojibakeField(raw);
      if (badField) {
        res.status(400).json(mojibakeError(badField));
        return;
      }
      const want = {
        title,
        artist,
        hint,
        reason: clipText(raw?.reason, MAX_REASON),
      };
      if (hash) want.hash = hash;
      if (id) want.id = id;
      const effectiveProvider = trackProvider || batchProvider;
      if (effectiveProvider) want.provider = effectiveProvider;
      wants.push(want);
    }
    if (!wants.length) {
      res.status(400).json({ ok: false, error: 'tracks 里至少要有一首带 title 或 hash 的歌', failed });
      return;
    }

    const resolved = await Promise.all(wants.map(async want => {
      const track = await resolveTrack(want);
      return { want, track };
    }));

    const matched = [];
    const queueItems = [];
    for (const { want, track } of resolved) {
      if (!track) {
        // resolveTrack 已经把失败写进 unmatched。
        failed.push({ title: want.title, artist: want.artist, reason: 'unmatched' });
        continue;
      }
      matched.push(matchedView(want, track));
      queueItems.push(toQueueItem(track, {
        reason: want.reason,
        queuedAt,
        source: requestSource,
      }));
    }

    const touchQueue = target === 'queue' || target === 'both';
    const touchPlaylist = target === 'kugou_playlist' || target === 'both';
    let queueResult = null;
    let playlistResult = null;

    let delivered = null;
    if (touchQueue && queueItems.length) {
      if (say) {
        try {
          const voice = await synthesize(say);
          if (voice?.url) {
            queueItems.unshift({
              title: '🔊 ' + say.slice(0, 40),
              artist: 'Claudio',
              album: '',
              duration: 0,
              kugouId: '',
              audioUrl: voice.url,
              comment: '',
              source: requestSource,
              queuedAt,
              isTts: true,
            });
          }
        } catch (err) {
          console.warn('[external-queue] tts skipped:', err.message);
        }
      }

      // 定向推给指定独立客户端（例如手机独立播放页）：不改写电脑端全局队列与播放状态。
      if (targetClientId) {
        const delivery = normalizeClientDelivery(sendToClient(targetClientId, {
          type: 'external-queue',
          targetClientId,
          mode,
          tracks: queueItems,
          say,
          reason,
          queuedAt,
          source: requestSource,
          agentId,
          agentName,
          ...(typeof body.autoContinue === 'boolean' ? { autoContinue: body.autoContinue } : {}),
          ...(typeof body.loop === 'boolean' ? { loop: body.loop } : {}),
        }));
        if (delivery.ok === false) {
          res.status(delivery.busy ? 503 : 500).json({
            ok: false,
            error: '离线暂存写入失败，请稍后重试',
            target,
            say,
            reason,
            matched,
            failed,
            queue: {
              mode,
              added: 0,
              length: 0,
              targetClientId,
              delivered: 0,
              queued: false,
              pending: delivery.pending,
              ok: false,
            },
            playlist: null,
          });
          return;
        }
        for (const item of queueItems) {
          if (item.isTts) continue;
          try {
            db.addPlay({
              kugouId: item.kugouId,
              title: item.title,
              artist: item.artist,
              reason: reason || null,
              source: 'bot',
              quality: 'queued',
              agentId,
            });
          } catch { /* ignore non-critical play log failure */ }
        }
        delivered = delivery.delivered;
        queueResult = {
          mode,
          added: queueItems.length,
          length: queueItems.length,
          targetClientId,
          delivered: delivery.delivered,
          queued: delivery.queued,
          pending: delivery.pending,
          ...(typeof body.autoContinue === 'boolean' ? { autoContinue: body.autoContinue } : {}),
          ...(typeof body.loop === 'boolean' ? { loop: body.loop } : {}),
        };
      } else {
        const runtime = getRuntime();
        if (!runtime) {
          res.status(500).json({ ok: false, error: 'runtime 不可用' });
          return;
        }
        // 点歌请求在合成语音之后才改队列。音量快照放在这段同步改动之前，
        // 这样等待搜索/语音时用户调过的音量不会被后面的还原盖掉。
        const savedVolume = runtime.volume;
        const keepSavedVolume = body.volume == null || body.volume === '';
        if (mode === 'replace') {
          runtime.queue = queueItems;
          runtime.queueOffset = 0;
          runtime.index = 0;
          runtime.paused = false;
          runtime.currentTime = 0;
          runtime.duration = 0;
          markQueueSource(runtime, 'bot');
        } else {
          const prevLen = Array.isArray(runtime.queue) ? runtime.queue.length : 0;
          const wasEmpty = prevLen === 0;
          const wasFinished = !wasEmpty && queueFinished(runtime);
          runtime.queue = [...(runtime.queue || []), ...queueItems];
          if (wasEmpty) {
            runtime.index = 0;
            runtime.paused = false;
            runtime.currentTime = 0;
            runtime.duration = 0;
            markQueueSource(runtime, 'bot');
          } else if (wasFinished) {
            runtime.index = prevLen;
            runtime.paused = false;
            runtime.trackEnded = false;
            runtime.currentTime = 0;
            runtime.duration = 0;
            markQueueSource(runtime, 'bot');
          } else if (runtime.paused === true) {
            runtime.paused = false;
            runtime.queueSource = 'bot';
          } else {
            // 接到正在播的队列后面：来源改成 bot，避免开机/定时任务把还没放的歌清掉。
            runtime.queueSource = 'bot';
          }
        }
        if (say) runtime.lastSay = say;
        if (reason) runtime.lastReason = reason;
        runtime.queuedAt = queuedAt;
        runtime.queuedSource = requestSource;
        runtime.activeAgent = { id: agentId, name: agentName, updatedAt: queuedAt };
        for (const item of queueItems) {
          if (item.isTts) continue;
          db.addPlay({
            kugouId: item.kugouId,
            title: item.title,
            artist: item.artist,
            reason: reason || null,
            source: 'bot',
            quality: 'queued',
            agentId,
          });
        }
        // 缺省、null、空字符串都不是调音量。这个接口不写 prefs。
        if (keepSavedVolume) runtime.volume = savedVolume;
        onRuntimeChange();
        broadcast({
          type: 'external-queue',
          mode,
          tracks: queueItems,
          say,
          reason,
          queuedAt,
          source: requestSource,
        });
        broadcast({ type: 'state', runtime });
        queueResult = { mode, added: queueItems.length, length: runtime.queue.length };
      }
    } else if (touchQueue) {
      queueResult = { mode, added: 0, length: targetClientId ? 0 : (getRuntime()?.queue?.length || 0) };
    }

    if (touchPlaylist) {
      const playlistTracks = resolved
        .filter(item => item.track && (!item.track.provider || item.track.provider === 'kugou'))
        .map(item => item.track);
      playlistResult = await writeTracks({
        name: playlistName,
        mode: playlistMode,
        tracks: playlistTracks,
      });
    }

    const playlistFailed = Boolean(
      touchPlaylist && playlistResult && playlistResult.ok === false && !playlistResult.skipped,
    );
    // 歌单写入失败也返回 200，让 bot 看 body 里的 playlist.ok / failed，
    // 避免 HTTP 客户端自动重试把已经写进酷狗的歌再写一遍。
    const noCoverCount = queueItems.filter(item => !item.isTts && !item.cover).length;
    res.status(200).json({
      ok: !playlistFailed,
      target,
      say,
      reason,
      matched,
      failed,
      queue: queueResult,
      playlist: playlistResult,
      ...(noCoverCount > 0 ? { warning: COVER_MISSING_WARNING } : {}),
    });
  });
}
