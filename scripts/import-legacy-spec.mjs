/**
 * 把参考实现的验收断言翻译成可执行的规格测试。
 *
 * 为什么这么做：参考实现的价值不在于代码，而在于它用 27 条缺陷换来的断言条件。
 * 直接抄代码会继承它的结构问题；只抄断言名与来源行号，则既保住规格、又不继承实现。
 *
 * 产出的测试全部是 `test.todo(...)`：
 *   - 能跑（`node --test` 通过），不会因为实现还没写就红；
 *   - 每条带来源（文件 + 行号），实现到哪条就把哪条改成真断言；
 *   - 数量可统计，避免"以为写全了其实漏了一半"。
 *
 * 用法：node scripts/import-legacy-spec.mjs <参考实现根目录>
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** 参考实现里的四套验收脚本 → 本项目的规格文件。 */
const SOURCES = [
  { file: 'scripts/verify-daemon.mjs', out: 'test/spec/daemon.spec.mjs', area: '守护进程与回环代理' },
  { file: 'scripts/verify-provider.mjs', out: 'test/spec/page.spec.mjs', area: '页面能力（导航/快照/读取/操作/求值）' },
  { file: 'scripts/verify-data.mjs', out: 'test/spec/observe.spec.mjs', area: '观测、登录态与面板路由' },
  { file: 'scripts/verify-bundle.mjs', out: 'test/spec/assembly.spec.mjs', area: '插件装配与客户端半边' },
];

/** 从一份验收脚本里抽出断言名与行号（只认 `check('…'` 这个固定写法）。 */
export function extractChecks(text) {
  const found = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    for (const match of lines[index].matchAll(/check\(\s*'([^']+)'/g)) {
      found.push({ name: match[1].trim(), line: index + 1 });
    }
  }
  return found;
}

/** 生成一个规格文件的内容。 */
function renderSpec({ area, legacyName, checks }) {
  const head = [
    `/**`,
    ` * 规格：${area}`,
    ` *`,
    ` * 全部来自参考实现的 ${legacyName}（共 ${checks.length} 条断言）。`,
    ` * 现在是 test.todo：实现到哪条，就把那条改成真断言并删掉 todo。`,
    ` * 判定标准请照抄原断言的语义，不要"差不多就行"——这些是历史缺陷换来的。`,
    ` */`,
    `import { test } from 'node:test';`,
    ``,
  ];
  const body = checks.map((item) => {
    const safe = item.name.replace(/'/g, "\\'");
    return `test.todo('${safe}');   // 来源: ${legacyName}:L${item.line}`;
  });
  return `${[...head, ...body].join('\n')}\n`;
}

function main() {
  const legacyRoot = process.argv[2];
  if (!legacyRoot) {
    console.error('用法: node scripts/import-legacy-spec.mjs <参考实现根目录>');
    process.exitCode = 1;
    return;
  }
  const legacy = resolve(legacyRoot);
  if (!existsSync(legacy)) {
    console.error(`找不到参考实现目录：${legacy}`);
    process.exitCode = 1;
    return;
  }

  let total = 0;
  for (const source of SOURCES) {
    const file = join(legacy, source.file);
    if (!existsSync(file)) {
      console.warn(`跳过（不存在）：${source.file}`);
      continue;
    }
    const checks = extractChecks(readFileSync(file, 'utf8'));
    total += checks.length;
    writeFileSync(join(REPO_ROOT, source.out), renderSpec({ ...source, legacyName: source.file.split('/').pop(), checks }));
    console.log(`✓ ${source.out}：${checks.length} 条（来自 ${source.file}）`);
  }
  console.log(`合计 ${total} 条规格已翻译为 test.todo`);
}

main();
