/**
 * 包入口：把 16 个工具薄壳组装成一张工具表。
 *
 * 为什么要「目录即真相」：工具名在三个地方出现（DSH 工具面、MCP tools/list、HTTP 文档），
 * 手写一份名单就一定会漏。这里扫 lib/tools 下所有 browser_ 前缀目录（目录名即工具名），
 * 于是新增/删除工具只改目录，不需要同步任何名单。
 *
 * 组装时统一包两件事（都在这一处，避免 16 个壳各写一遍）：
 *   1) 默认值填充：契约 §2 给每个可选参数写了 default，必须真有人用上；
 *   2) 异常收敛：工具层不得向上抛异常（internal-api §3），失败一律 `{ ok:false, error }`。
 */

import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { converge } from './tools/_internal/result.mjs';
import { applyDefaults, describeErrors, validateArgs } from './tools/_internal/schema.mjs';

/** 工具目录：本文件所在目录下的 tools/（用 import.meta.url 推导，不写死绝对路径）。 */
const TOOLS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'tools');

/** 工具名前缀：两个协议面都保留该前缀，避免多 server / 多插件并存时撞名（契约 §4.3）。 */
export const TOOL_PREFIX = 'browser_';

/**
 * 列出工具目录名（= 工具名），按字母序稳定输出。
 * 只认 `browser_` 前缀目录；`_internal` 这类以 _ 开头的是公共模块，必须排除。
 */
export async function listToolNames() {
  const entries = await readdir(TOOLS_DIR, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(TOOL_PREFIX))
    .map((entry) => entry.name)
    .sort();
}

/** 逐个动态导入工具模块（`{ description, parameters, run }`）。 */
export async function loadToolModules() {
  const names = await listToolNames();
  const modules = [];
  for (const name of names) {
    const loaded = await import(new URL(`./tools/${name}/index.js`, import.meta.url));
    modules.push({ name, description: loaded.description, parameters: loaded.parameters, run: loaded.run });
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
