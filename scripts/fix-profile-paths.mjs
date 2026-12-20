/**
 * CLI 入口：升级 DSH 后检查/修复 profile 里写死的旧版本路径。
 *
 * 用法：
 *   node scripts/fix-profile-paths.mjs            # 只检查
 *   node scripts/fix-profile-paths.mjs --apply    # 真改（自动备份）
 *
 * 实现在 lib/shared/profile-paths.mjs —— 那样 can 被 lib/dsh 的自愈模块 import，
 * 且不会破坏 packaging 契约（scripts/ 不进 npm 包）。
 */
import { derivePaths, rewriteVersionPaths, findConfigFiles } from '../lib/shared/profile-paths.mjs';
import fs from 'node:fs';
import path from 'node:path';

const APPLY = process.argv.includes('--apply');

function main() {
  const derived = derivePaths();
  if (!derived) {
    console.error('无法从 process.execPath 推导 DSH 版本（不是 DSH 的 node 环境？）');
    process.exit(1);
  }
  console.log(`DSH 版本: ${derived.version}`);
  console.log(`数据根  : ${derived.dataRoot}`);
  console.log(`wrapper : ${derived.wrapper ?? '(未找到)'}\n`);

  let total = 0;
  for (const file of findConfigFiles(derived)) {
    const original = fs.readFileSync(file, 'utf8');
    const { text, count } = rewriteVersionPaths(original, derived);
    const label = path.relative(derived.dshHome, file);
    if (count === 0) {
      console.log(`✓ ${label}: 无需改`);
      continue;
    }
    total += count;
    console.log(`${APPLY ? '已修' : '待修'} ${label}: ${count} 处`);
    if (APPLY) {
      const backup = `${file}.bak-${Date.now()}`;
      fs.writeFileSync(backup, original);
      fs.writeFileSync(file, text);
      console.log(`  备份: ${path.basename(backup)}`);
    }
  }
  console.log(`\n${APPLY ? '已修' : '待修'} ${total} 处${APPLY ? '' : '（加 --apply 真改）'}`);
}

main();
