/**
 * 内核探测（零写死）。
 *
 * 顺序固定（见 docs/internal-api.md 第 4 节）：
 *   env(MCP_BROWSER_CHROME / MCP_BROWSER_WRAPPER)
 *   → 配置文件 kernel/wrapper
 *   → 从 process.execPath 推导安装根（<install>/bin/node ⇒ 找 <install>/.browser/chrome-headless-shell）
 *   → PATH 扫描（6 个常见名）
 *   → 为空则报错并给安装建议。
 *
 * **禁止写死任何用户目录**：所有候选都由 env、execPath、PATH 或配置推导出来。
 */
import { accessSync, constants, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** PATH 里按这个顺序找；前两个是 headless 专用包，命中概率最高。 */
export const PATH_KERNEL_NAMES = Object.freeze([
  'chrome-headless-shell',
  'chrome',
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
  'msedge',
]);

/**
 * 从 node 可执行文件推导「安装根」下的内核候选。
 * 装机布局常见两种：<install>/bin/node → <install>/.browser/…，以及扁平布局 <dir>/node → <dir>/.browser/…。
 */
function installKernelCandidates(execPath = process.execPath) {
  if (!execPath || basename(execPath).replace(/\.exe$/i, '') !== 'node') return [];
  const binDir = dirname(execPath);
  const roots = [dirname(binDir), binDir];
  const relatives = [
    join('.browser', 'chrome-headless-shell'),
    join('.browser', 'chromium', 'chrome-headless-shell'),
    join('.browser', 'chromium-wrapper.sh'),
    join('.browser', 'chromium-wrapper'),
  ];
  const out = [];
  for (const root of roots) {
    for (const relative of relatives) {
      const path = join(root, relative);
      out.push({ kind: basename(path).startsWith('chromium-wrapper') ? 'wrapper' : 'chrome', path, source: 'install' });
    }
  }
  return out;
}

/**
 * 探测候选内核（按优先级排列，去重）。
 * @param {NodeJS.ProcessEnv} env 环境变量
 * @param {(path: string) => boolean} exists 存在性判定（测试可注入）
 * @param {object} [configFile] $ROOT/config.json 的内容（第二优先级）
 * @returns {{kind: 'wrapper'|'chrome', path: string, source: 'env'|'config'|'install'|'path'}[]}
 */
export function detectKernels(env = process.env, exists = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false, configFile = {}) {
  const out = [];
  const add = (kind, path, source) => {
    if (typeof path !== 'string' || path.length === 0) return;
    if (!exists(path)) return;
    if (out.some((candidate) => candidate.path === path)) return;
    out.push({ kind, path, source });
  };

  // 1) env：显式指定优先
  add('wrapper', env.MCP_BROWSER_WRAPPER, 'env');
  add('chrome', env.MCP_BROWSER_CHROME, 'env');

  // 2) 配置文件
  add('wrapper', configFile.wrapper, 'config');
  add('chrome', configFile.kernel, 'config');

  // 3) 从 node 安装根推导
  for (const candidate of installKernelCandidates()) add(candidate.kind, candidate.path, candidate.source);

  // 4) PATH 扫描
  for (const dir of String(env.PATH ?? '').split(':')) {
    if (!dir) continue;
    for (const name of PATH_KERNEL_NAMES) add('chrome', join(dir, name), 'path');
  }
  return out;
}

/**
 * 内核必须：存在 → 是普通文件 → 有可执行位。
 * 不满足直接报错，**不降级**（内核起不来时静默降级只会把问题推到几十秒后）。
 */
export function assertExecutable(path) {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    throw new Error(`浏览器内核不存在：${path}`);
  }
  if (!stat.isFile()) throw new Error(`浏览器内核不是普通文件：${path}`);
  try {
    accessSync(path, constants.X_OK);
  } catch {
    throw new Error(`浏览器内核不可执行：${path}`);
  }
  return path;
}
