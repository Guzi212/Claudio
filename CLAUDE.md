# Claudio

给外部 AI Agent 用的多音源音乐播放器壳：Agent 负责选歌主持，Claudio 负责检索、直链、出声与展示。

- 验证：`npm run check`；修改 `pwa/` 资源后执行 `npm run sw:stamp`。
- 边界：保持公开 API 与 `README.md` 向后兼容；用户配置须有设置页入口；不做内置选歌与纯 SDK DRM 音源。
