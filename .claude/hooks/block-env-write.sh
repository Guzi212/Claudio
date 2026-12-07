#!/bin/bash
# PreToolUse hook: 阻止直接写入敏感或运行时私有文件（.env*、*.local.*、*.db）
# Claude Code 只把退出码 2 当作拦截。用 Node 解析 JSON，兼容 Windows / macOS / Linux。
fp=$(node -e '
  let s = "";
  process.stdin.on("data", c => s += c);
  process.stdin.on("end", () => {
    try {
      const j = JSON.parse(s || "{}");
      const ti = j.tool_input || {};
      process.stdout.write(String(ti.file_path || ti.path || ""));
    } catch {}
  });
')
fp=${fp//\\//}
basename_fp=$(basename "$fp")

if { [[ "$basename_fp" == .env* ]] && [[ "$basename_fp" != ".env.example" ]]; } \
   || [[ "$basename_fp" == *.local.* ]] \
   || [[ "$basename_fp" == *.db ]] \
   || [[ "$basename_fp" == *.sqlite* ]]; then
  echo "❌ 阻止：禁止直接写入敏感或运行时本地文件 $fp" >&2
  exit 2
fi
exit 0
