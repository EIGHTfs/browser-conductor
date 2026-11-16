/**
 * 包入口：把 7 个工具组装成一张工具表（status / snapshot / a11y / read / observe / auth / conductor）。
 *
 * 为什么「目录即真相」但要读 name：工具名出现在三处（DSH 工具面、MCP tools/list、HTTP 文档），
 * 手写名单一定会漏；但工具名又不能再等于目录名——**目录按历史保留 `browser_xxx` 命名，工具名是裸名**
 * （`open`、`snapshot`…，前缀由各协议面自己加：MCP 面是 `mcp__<server>__`，DSH 壳是自己那一层）。
 * 所以扫目录、从模块导出的 `name` 取真实工具名，并校验唯一性。
 *
 * 组装时统一包三件事（都在这一处，避免 7 个壳各写一遍）：
 *   1) 参数校验（按各工具自己的 parameters）；
 *   2) 默认值填充：契约给每个可选参数写了 default，必须真有人用上；
 *   3) 异常收敛：工具层不得向上抛异常（internal-api §3），失败一律 `{ ok:false, error }`。
 */

import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { converge } from './tools/_internal/result.mjs';
import { applyDefaults, describeErrors, validateArgs } from './tools/_internal/schema.mjs';

/** 工具目录：本文件所在目录下的 tools/（用 import.meta.url 推导，不写死绝对路径）。 */
const TOOLS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'tools');

/**
 * 列出工具目录名（按目录扫，跳过 `_` 开头的内部模块）。
 * 注意：**目录名不等于工具名**——目录保留了历史 `browser_xxx` 命名，工具名从模块的 `name` 字段取。
 */
export async function listToolDirs() {
  const entries = await readdir(TOOLS_DIR, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_'))
    .map((entry) => entry.name)
    .sort();
}

/** 列出真实工具名（来自各模块导出的 `name`，按字母序）。 */
export async function listToolNames() {
  const modules = await loadToolModules();
  return modules.map((tool) => tool.name).sort();
}

/** 逐个动态导入工具模块（`{ name, description, parameters, run }`）。 */
export async function loadToolModules() {
  const dirs = await listToolDirs();
  const modules = [];
  const seen = new Set();
  for (const dir of dirs) {
    const loaded = await import(new URL(`./tools/${dir}/index.js`, import.meta.url));
    // 工具名必须显式声明：目录名是历史命名，不再兼作工具名（否则协议面前缀会重复成 mcp__x__browser_open）。
    if (typeof loaded.name !== 'string' || loaded.name === '') {
      throw new Error(`工具模块 ${dir} 缺少 name 导出（工具名必须是裸名，如 open / snapshot）`);
    }
    if (loaded.name.startsWith('browser_')) {
      throw new Error(`工具模块 ${dir} 的 name 仍是旧前缀：${loaded.name}（契约要求裸名）`);
    }
    if (seen.has(loaded.name)) {
      throw new Error(`工具名重复：${loaded.name}（来自目录 ${dir}）`);
    }
    seen.add(loaded.name);
    modules.push({ name: loaded.name, dir, description: loaded.description, parameters: loaded.parameters, run: loaded.run });
  }
  return modules;
}

/**
 * 组装工具表。
 *
 * @param {object} service 能力层门面（lib/core/index.js 的 createService 结果）
 * @param {{ config?: object, log?: (message: string) => void }} [options]
 * @returns {Promise<Array<{ name: string, description: string, parameters: object, run: (args?: object) => Promise<object> }>>}
 *
 * `run(args)` 返回**对象**且**永不抛异常**：DSH 侧由宿主序列化，MCP 侧由 tools/call 包 content，
 * HTTP 侧由路由挑状态码——三个消费者共用同一个契约面。
 */
export async function buildToolTable(service, { config = {}, log = () => {} } = {}) {
  const modules = await loadToolModules();

  return modules.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    run: (args = {}) =>
      converge(async () => {
        const given = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
        // 先校验类型/枚举，再填默认值：反过来的话默认值会掩盖「传了 null」这类错误。
        const checked = validateArgs(tool.parameters, given);
        if (checked.ok === false) {
          return {
            ok: false,
            error: {
              code: 'BROWSER_TARGET_INVALID',
              message: `参数不合法：${describeErrors(checked.errors)}`,
              hint: '对照该工具的 parameters（JSON Schema）逐字段检查；省略的字段会用默认值',
            },
          };
        }
        return tool.run(applyDefaults(tool.parameters, given), { service, config, log });
      }),
  }));
}

/** 工具表 → 按名字索引（协议层查表用；未知名字返回 undefined 而不是抛错）。 */
export function indexToolTable(table) {
  const map = new Map();
  for (const tool of Array.isArray(table) ? table : []) map.set(tool.name, tool);
  return map;
}
