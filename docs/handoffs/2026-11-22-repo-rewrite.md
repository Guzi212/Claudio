
## 2026-11-22 仓库脱敏重写（开源前清理）

**背景**：仓库开源前清理历史中的个人数据与本机路径，经仓库维护者批准执行 force push。

**已清除（全历史，filter-repo）**：
- 删除路径：`user/taste.md`、`user/routines.md`、`user/music/kugou_raw.md`、`user/music/kugou_taste_summary.md`、`HANDOVER.md`、`.serena/`
- 文本替换：历史记录中的本机用户目录路径、本地工作区根目录路径及私有笔记库名均已统一替换为 `<user>` / `<workspace>` / `<vault>` 等占位符

**当前机制**：`user/*.local.md`、`user/music/*.local.*` 已入 `.gitignore`；代码内建 `.local` 优先读取（`server/services/user-files.js`）。本机真实数据保留在本地忽略文件（`user/*.local.md`），不进入 git。

**遗留风险**：已合并 PR #4/#5/#21/#29/#41 的 diff 视图仍含历史缓存，需通过 GitHub Support（https://support.github.com/contact/private-information）手动清理。

**备份**：本地保留离线 `--mirror` 镜像备份（不入库，到期按计划清理）。

**影响**：全部远程分支已 force push 重写后历史。open PR #39（feat/play-window-mode）mergeable=CONFLICTING，merge 时需重开或 rebase。各 worktree 的本地分支 ref 已重写，checkout 的 worktree 需 `git fetch` + reset 到新 ref 才能继续工作。
