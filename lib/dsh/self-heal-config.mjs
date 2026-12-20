/**
 * 启动时自愈 profile 里写死的旧版本路径。
 *
 * 为什么放在 apply()：DSH 升级新建 <新版本>/.dsh，profile 配置（mcp.json + cordis.patch.yml）
 * 里的 MCP_BROWSER_ROOT / DOWNLOAD_DIR / wrapper / root 仍指向旧版本 → MCP 子进程拿到旧 root →
 * 报「缺 playwright-core / 未运行」。这是最常见的「每次升级都要重配」。
 *
 * 时机说明：
 * - DSH 壳自己的 config（cordis.patch.yml 的 config.config）在 apply 之前就已被宿主读走，
 *   本次 apply 改它救不了本次，只能等下次重启 —— 但**下一次 MCP 子进程调用**会读 mcp.json，
 *   所以修 mcp.json 对后续调用立即生效，这正是最痛的那个面。
 * - 配置改动在 0.2.0+ 免重启，所以修完不用用户重启。
 *
 * 安全约束（与 sync-mcp-client 同一模式）：
 * - 只在版本**确实不一致**时写盘；一致时零开销、零日志
 * - 只改浏览器相关行（由 rewriteVersionPaths 保证），不动其它插件
 * - 失败一律降级为一条日志，绝不让 apply() 失败
 * - 测试环境（NODE_TEST_CONTEXT）不跑，防测试改生产 profile
 */
import fs from 'node:fs';

import { derivePaths, rewriteVersionPaths, findConfigFiles } from '../shared/profile-paths.mjs';

const LOG_PREFIX = '[browser-conductor] 自愈配置：';

/** 该不该自愈。抽成纯函数以便直接断言（内联在 apply 里的版本曾造成假绿）。 */
export function shouldSelfHealConfig(config = {}, env = process.env) {
  if (config?.selfHealConfig === false) return false;
  if (typeof env?.NODE_TEST_CONTEXT === 'string') return false;
  return true;
}

/**
 * 跑一次自愈。返回 `{ checked, changed, files }`；任何异常都收敛成 `{ error }`，不抛。
 * @param {{ log: { info: Function, warn: Function }, env?: object, execPath?: string }} options
 */
export async function selfHealConfigOnStart({ log, env = process.env, execPath = process.execPath } = {}) {
  const result = { checked: 0, changed: 0, files: [] };
  try {
    const derived = derivePaths(execPath);
    if (!derived) return result; // 不是 DSH 环境（自检脚本/普通 node），静默跳过

    for (const file of findConfigFiles(derived)) {
      result.checked += 1;
      const original = fs.readFileSync(file, 'utf8');
      const { text, count } = rewriteVersionPaths(original, derived);
      if (count === 0) continue;

      const backup = `${file}.bak-selfheal-${Date.now()}`;
      fs.writeFileSync(backup, original);
      fs.writeFileSync(file, text);
      result.changed += count;
      result.files.push(file);
      log?.warn?.(`${LOG_PREFIX} ${file}: 修正 ${count} 处旧版本路径（备份 ${backup.split('/').pop()}）；MCP 面下次调用生效`);
    }
  } catch (error) {
    log?.warn?.(`${LOG_PREFIX} 跳过（${error instanceof Error ? error.message : String(error)}）`);
  }
  return result;
}
