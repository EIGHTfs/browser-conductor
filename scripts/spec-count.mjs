/**
 * 规格进度统计：还有多少条是 `test.todo`（未实现）、多少条已是真断言。
 *
 * 为什么单独做这个：规格文件很容易"看着很长其实没动"，todo 数量才是真实进度。
 * 输出按文件分组，最后给总体比例；退出码始终为 0（它只是统计，不参与门禁）。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SPEC_DIR = join(REPO_ROOT, 'test', 'spec');

/** 统计一个文件里的 todo 与已实现断言数。 */
function countIn(text) {
  const todo = [...text.matchAll(/^test\.todo\(/gm)].length;
  // 已实现的用例：行首 test(' 或 test("
  const done = [...text.matchAll(/^test\(['"]/gm)].length;
  return { todo, done };
}

function main() {
  let totalTodo = 0;
  let totalDone = 0;
  const rows = [];
  for (const file of readdirSync(SPEC_DIR).filter((name) => name.endsWith('.mjs')).sort()) {
    const { todo, done } = countIn(readFileSync(join(SPEC_DIR, file), 'utf8'));
    totalTodo += todo;
    totalDone += done;
    rows.push({ file, todo, done });
  }
  const total = totalTodo + totalDone;
  const width = Math.max(...rows.map((row) => row.file.length), 4);
  console.log(`${'文件'.padEnd(width)}  待实现  已实现`);
  for (const row of rows) {
    console.log(`${row.file.padEnd(width)}  ${String(row.todo).padStart(6)}  ${String(row.done).padStart(6)}`);
  }
  const pct = total ? ((totalDone / total) * 100).toFixed(1) : '0.0';
  console.log(`\n合计 ${total} 条：已实现 ${totalDone}（${pct}%），待实现 ${totalTodo}`);
}

main();
