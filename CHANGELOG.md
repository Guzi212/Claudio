# 更新日志

## 未发布

- **全栈极简重构与前端交互动效升级**：移除未引用的历史遗留组件（`studio-visual.js`、`env-strip.js`）及孤立样式与废弃 CSS 变量；后端提取共享 SQLite 容错/容量淘汰辅助 `server/sqlite-helpers.js`、统一三源低频续期巡检控制器至 `server/services/renew-status.js`、抽离离线投递协调器 `server/inbox-delivery.js` 并收敛桌面端 `desktop/supervisor.cjs` 三音源拉起模板；前端将 `pwa/views/player.js` 拆分为音质、遥测反馈、主持人口播与手机独立续播四个高内聚子模块，单次缓存高频 DOM 引用并改用脏值比对与队列事件委托；样式层拆出独立 `pwa/styles-pixel.css`，建立顶层统一动效令牌（仅合成层属性过渡且完整兼容 `prefers-reduced-motion`），升级切歌错峰过渡、进度条拖拽防抢拉预览、歌词景深聚焦与手动滚动冷却暂避，以及后台/非电台页雾带低功耗暂停。
- **根因修复上游短暂断连被误记为续期失败及端口冲突提前污染状态**：`server/services/renew-status.js` 新增严格纯直连瞬时错误识别（兼容 Node `AggregateError` / `ECONNREFUSED` / 超时等且排除真实 HTTP 错误响应）与续期失败来源标记，仅清理明确识别为历史纯直连断连的残留报错，完整保留已确认的业务/代理续期失败；酷狗、网易云、QQ 登录探活与自动续期区分「凭证失效」与「本地上游暂不可达」，断连时不再强制调续期或落盘假失败，探活有效但到期续期瞬时断连时仍透传重试信号并支持最多 2 次短延迟自愈重试；健康接口新增 `upstreamReachable` 状态且不把含断连关键词的 HTTP 代理报错误标为未启动；`server/db.js` 开启 `busy_timeout = 5000`，`server/app.js` 改为先完成端口绑定再执行启动登录检查与续期。
- **持久化播放队列并在空队列/重启场景自动续播恢复**：`server/runtime-store.js` 与 `server/app.js` 将非空播放队列、索引、偏移、进度与播放态节流/即时持久化至 SQLite `prefs`（15 分钟内重启保留原播放态、超时安全暂停、超过 30 分钟清空待刷新播放地址、超 200 首按当前索引裁剪保持绝对位置），`server/db.js` 启用 `PRAGMA busy_timeout = 5000` 消除瞬态锁库；`server/api/runtime.js`、`server/continue-pool.js` 与 `server/playback-control.js` 补齐空队列遇到活跃续播池的 `state(ended)`/`advance`/`play`/`toggle`/`next` 续播兜底与并发防双发；`pwa/playback-recovery.js` 与 `pwa/views/player.js` 在桌面端原活跃播放收到异常空队列时自动向服务端拉起续播而非停死在空队列暂停态，重连同曲保留本地直链零中断播放。
- **加固桌面端队尾自动续播并在点踩后移出续播池**：`pwa/app.js` 与 `pwa/views/player.js` 在 WS 握手等待本次 `identify` 期间忽略服务端占位 `anon-*` 身份以防重连误判 follower 静音暂停，`resumeAsLeader` 与 `bootCurrent` 补齐已结束队尾续播恢复，`reportQueueEnd` 复用同请求 promise 并对同位置瞬态 `stale` 自动重试，`pause(ended)` 在活跃续播池下延后落成暂停态避免跨通道竞态；`pwa/playback-recovery.js` 按 `queuedAt` 识别过期预解析直链，`resolveTrackUrl` / `syncToServer` 增加超时防挂起且懒解析回写同步当前队列引用；`server/api/external-queue.js` 在队尾结束或暂停态 `append` 时同步推进索引并解除暂停避免广播撕裂；`server/continue-pool.js`、`server/api/plays.js` 与 `server/api/memory.js` 在收到 `dislike` 反馈/遥测时立即从续播池移除并持久化广播，循环洗牌绕回时避开队尾同曲首尾连放；`desktop/main.cjs` 启用 `backgroundThrottling: false`。
- **持久化手机独立端离线信箱与专属续播池至 SQLite**：`server/client-inbox.js` 与 `server/continue-pool.js` 新增基于 `state.db` 的 `client_inbox` / `client_continue_pools` 表同步落盘与启动恢复，写库成功后再提交内存与响应（忙锁/写失败明确报错并支持有限重试，离线池变更通知写失败自动回滚且补发前按权威池校正元数据，不丢弃待发消息或复活已删专属池），同步持久化专属续播池真实游标、洗牌顺序、累计数及最后续播时间，并在前端区分 `client` / `global` 续播作用域以防止重启重连全局 `hello` 清空已预取的专属批次，严格保留原 TTL、去重合并、重启不重放与桌面隔离语义。
- **修复桌面端对话框消息被误判为手机端并支持按真实发送端标注与路由**：`server/api/host-ask.js` 新增 `resolveClientOrigin()`，按前端上报的 `clientOrigin`/`clientKind`、`standalone` 布尔值与服务端 `wsClients.clientInfoForId()`（`electron` 优先兜底，来源未知不猜测为手机）区分 `desktop`（`Claudio桌面端`）、`mobile`（`Claudio手机端`）、`web`（`Claudio网页端`）与 `unknown`（`Claudio`），仅真实手机独立端附带 `targetClientId` 定向说明；`pwa/views/player.js` 提交 `/api/host/ask` 时携带 `clientKind` 与 `clientOrigin`，并在桌面推歌后释放发送等待状态、独立手机端忽略非定向广播文字回复。
- **修复酷狗自动续期代理冲突并暴露三源续期失败诊断字段**：`scripts/dev.js` 与 `desktop/supervisor.cjs` 拉起 `KuGouMusicApi` 时显式剥离宿主 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`（含小写变体），保留显式 `KUGOU_PROXY` → `KUGOU_API_PROXY` 转发，消除 `ALL_PROXY=socks5://` 触发 HTTP 续期接口 `/login/token` `ERR_ASSERTION` 502 的根因；酷狗、网易云与 QQ 登录续期失败时在 `state.db` 持久化脱敏错误原因与时间戳，并通过 `GET /api/health/integrations` 统一暴露 `lastRenewError` / `lastRenewFailedAt` 字段。
- **修复手机端切后台/锁屏等待推歌丢包并增加等待期保活与重连自动补发**：服务端新增按 `targetClientId` 隔离的短时离线信箱（默认 15 分钟 TTL、单端容量上限、队列替换自动去重取最新与连续追加合并），定向调用 `/api/queue/external`、`/api/control`、`/api/host/reply` 时目标端不在线自动暂存并返回兼容的 `delivered: 0` + `queued` / `pending` 状态，该客户端重连 `identify` 后自动按序补发并清空缓存，同时 WS 心跳主动回收半开僵死连接；手机端 PWA 在点歌发送手势帧内启动轻量无声 PCM 保活（不打断已播曲目、不污染媒体控制中心、收到新歌无缝交棒、收到文字回复/失败/超时自动释放），`clientId` 改存单标签页 `sessionStorage` 防后台重载丢失，切回前台时立即探活/重连并防止桌面 `/api/now` 覆盖手机补发歌单。
- **修复手机端播完一首后切下一首暂停卡住及锁屏播控失效**：当前曲目加载/播放及临近结尾时提前预取下一首可播直链（远程端默认预取轻量 128k 且 `sync=0` 不污染桌面队列），`playIndex` 命中缓存时走同步快路径，在 `ended` 同一调用栈内复用原 `<audio>` 换 `src` 并直接调用 `audio.play()`，避免异步取链导致移动端锁屏/后台被系统挂起或拦截自动连播；队内自然播完的 `pause(ended=true)` 不再抢先翻成暂停态或向系统锁屏闪报 `paused`；修复 `installMediaSession` 忽略自定义 `postControl` 的缺陷，使手机独立模式下锁屏与耳机按键控制本机而非误控桌面，且不被桌面状态广播覆盖锁屏元数据与播放状态。
- **修复桌面端自启漏拉网易云/QQ 上游、状态栏离在线冲突与队尾展示**：桌面端 `desktop/main.cjs` 启动前自动读取 `.env`，`desktop/supervisor.cjs` 并行拉起/复用酷狗、网易云、QQ 三个本机音源服务（QQ 自动剥离宿主代理环境变量）后再启动 Claudio 主服务，解决桌面端拉起后网易云曲目无法取链的问题；桌面壳快捷键/托盘控制不再把电台主持人身份覆写为 `Desktop Shell`；顶部与底部状态栏同步响应 WebSocket 断连状态且窗口重新聚焦时立刻重连；切歌时先更新「接下来」队列并在队尾启用续播池时提示待续播状态。
- **修复 Windows 后台/助手会话启动桌面端无窗口、命令退出即关与托盘报错**：`scripts/open-player.ps1` 与 `npm run desktop` 优先经由 Windows Explorer 桌面 Shell COM 持久拉起（自动落入 `WinSta0\Default`、脱离瞬时命令 Job Object 且不含继承的 `ELECTRON_RUN_AS_NODE`，并保留 `WinSta0\Default` `CreateProcessW` 兜底），启动前自动清理困在隐藏桌面的无窗僵尸进程，启动后校验真实可见窗口句柄（拉不起直接报错退出，不再假成功或静默改开浏览器）；Electron 主进程补齐窗口显式唤醒兜底与托盘容错。
- **队尾自动续播与过期直链恢复加固**：直链过期加载报错时自动强刷一次（暂停态仅静默刷新不误播）；队尾报错/取链失败、WS 瞬断漏广播、断网重连及队尾切下一首/恢复播放均正确衔接活跃续播池，并加入连续失败 3 次熔断保护。
- **手机登录态持久化**：`claudio_session` 会话改由本地 SQLite（`state.db`）持久化保存（仅存会话哈希与令牌指纹），服务或电脑重启后 30 天内无需重新输入 token 登录；更换 `CLAUDIO_API_TOKEN` 后旧会话自动失效。
- **移除旧 `internal` 选歌模式**：不再支持旧 `internal` 模式的内置选歌、开机推荐和定时推歌，选歌交给外部 Agent；此前配置为 `internal` 的用户启动时会收到提示并自动按 `external` 模式运行。
- **移除常驻 DJ（常驻主持人）**：自动续歌请改用续播池（`PUT /api/continue-pool`）或让外部 Agent 追加；原先开启常驻 DJ 的用户启动时会收到提示，服务照常启动。
- **移除 DeepSeek / Claude 模型设置与歌单候选池**：删除设置页的电台引擎与 AI 模型配置项、歌单页候选池以及 `/api/dj/*`、`/api/kugou/playlists/pool`、`/api/test/ai` 接口。
- **移除日程 / 日历功能**：移除 Google Calendar 与飞书日历集成及相关设置项；`GET /api/health/integrations` 中的 `lark`、`calendar`、`ai`、`dj` 字段暂保留一个版本并固定返回 `removed` 状态。
- **接口弃用与提示更新**：`POST /api/chat` 与 `POST /api/boot` 进入弃用过渡期，播放控制请改用 `POST /api/control`，这两个接口将在下个版本移除；`POST /api/chat` 普通文字提示文案更新为「当前为外部主持模式，请通过已接入的 Agent 点歌。」。

## v0.1.0 — 2026-11-23

- **多音源搜索与播放**：支持酷狗、网易云、QQ 音乐三源聚合搜索与自动回落播放，播放页显示曲目来源平台。
- **扫码登录与自动续期**：设置页支持酷狗、网易云、QQ 音乐（含微信）统一扫码登录，凭证保存在你自己运行 Claudio 的机器上，支持续期的会尝试自动续期。
- **外部 Agent 点歌接口**：支持接入外部 AI Agent 点歌、切歌、调音、查询播放状态与写入歌单。
- **续播池**：播放队列结束后自动从预设歌单或曲目池续播，支持顺序、随机与循环模式。
- **单点播放**：多个窗口同时打开时自动保持单端出声，避免多端同时播放重音。
- **音质与歌词**：支持无损 FLAC、Hi-Res、全景声等 6 档音质选择与播放页即时切换，所选音质不可用时自动尝试其他可用档位；支持封面下方实时滚动歌词、红心收藏与歌单搜索播放。
- **桌面窗口与快捷键**：提供独立桌面窗口，支持标准窗口与迷你置顶窗口切换、关闭窗口时可收进托盘、键盘媒体键与全局快捷键控制。
- **主题与个性化**：支持浅色宣纸水墨、深色、跟随系统及像素数码四种主题，水墨界面随时辰自动变换配色；支持听歌场景切换与品味记忆管理。
- **问题反馈入口**：设置页提供直达 GitHub Issues 的反馈入口。
