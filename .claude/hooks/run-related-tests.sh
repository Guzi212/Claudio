#!/bin/bash
# PostToolUse hook: 编辑 server/ 文件后自动运行对应单测（跨平台 Node 解析）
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
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0

if [[ "$fp" != *"/server/"* ]] || [[ "$fp" != *.js ]]; then
  exit 0
fi

name=$(basename "${fp%.js}")
test_file="tests/${name}.test.js"

if [ -f "$test_file" ]; then
  echo "🧪 自动运行相关测试: $test_file"
  npx vitest run "$test_file" --reporter=verbose 2>&1 | tail -25
fi
exit 0
