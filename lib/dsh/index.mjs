/**
 * DSH 命令壳：把 7 个工具**直接注册进 DSH 工具面**（不经过 mcp-client）。
 *
 *   MCP 面   mcp__browser_conductor__<裸名>   ← 走 mcp-client（stdio，另一条路径）
 *   DSH 面   browser_conductor__<裸名>         ← 本文件
 *
 * 为什么值得有第二张面：MCP 面要多一层进程与协议转换；直接注册能少一层、名字也更短。
 * 两张面的**能力与参数必须同源**——都从 `buildToolTable()` 来，这里一个字都不重写，
 * 否则schema 一定会在某次改动里漂移（一面加了参数，另一面不知道）。
 *
 * 不做的事（架构边界）：不做 UI/panel（UI 外置）；不改 core、不改 mcp 面；
 * 不处理"两张面同时装"的优先级（用户自己决定装哪个）。
 */
import { buildToolTable } from '../index.js';
import { createService } from '../core/index.js';

/** 工具名前缀：与 MCP 面的 `mcp__browser_conductor__` 对齐（只是 DSH 面不需要 mcp__ 那层）。 */
export const TOOL_PREFIX = 'browser_conductor__';

/** 桥接层自己的名字（宿主日志/插件清单里显示用）。 */
export const name = 'browser-conductor-dsh';

/** 硬依赖 tools 服务：没有它这个壳没有意义，宁可装载时明确失败，也不要静默什么都不注册。 */
export const inject = ['tools'];

/**
 * 把工具结果包成 DSH 的 ContentBlock：文本 + JSON。
 * 为什么不用更花哨的卡片：DSH 的 `output.present*` 属于宿主展示层（DSH 专用），
 * 主包保持中立——结构化结果给 JSON 文本，谁想渲染由宿主/外置 UI 决定。
 */
function renderToolResult(_args, value) {
  let text;
  try {
    text = JSON.stringify(value ?? null);
  } catch {
    text = JSON.stringify({ ok: false, error: { code: 'BROWSER_INTERNAL', message: '结果不可序列化' } });
  }
  return [{ type: 'text', text }];
}

/**
 * DSH 插件入口。
 * @param {object} ctx Cordis 上下文（需要 `ctx.tools`）
 * @param {{ service?: object, config?: object, log?: Function }} [config]
 *        `service` 仅供测试/嵌入注入（默认进程内 createService：
 *        它会通过状态文件发现已在运行的守护，**不会另起一个守护进程**）。
 * @returns {Promise<() => Promise<void>>} disposer：注销全部工具并释放 service
 */
export async function apply(ctx, config = {}) {
  const registry = ctx?.tools;
  if (!registry || typeof registry.register !== 'function') {
    throw new Error('DSH 命令壳需要 tools 服务（ctx.tools.register）；请确认插件 inject 了 tools，或宿主版本过低');
  }

  const log = typeof config.log === 'function' ? config.log : (message) => ctx?.logger?.info?.(String(message));
  const ownsService = !config.service;
  const service = config.service ?? (await createService({ config: config.config, log }));
  const table = await buildToolTable(service, { config: config.config ?? {}, log });

  const disposers = table.map((tool) => registry.register({
    // 前缀 + 裸名（裸名来自工具模块导出的 name，不猜目录名）
    name: `${TOOL_PREFIX}${tool.name}`,
    description: tool.description,
    // 与 MCP 面同一份 JSON Schema（同源，不复制）
    parameters: tool.parameters,
    // ToolDefinition 必填字段：output.schema + output.render
    output: {
      schema: { type: 'object' },
      render: renderToolResult,
    },
    // 工具薄壳已经把参数校验/默认值/异常收敛都做完，这里只做转发
    execute: async (args) => tool.run(args),
  }));

  // 宿主会把返回的函数当卸载钩子（热重载/禁用插件时调用）
  return async function dispose() {
    for (const unregister of disposers.reverse()) {
      try {
        unregister();
      } catch (error) {
        log(`注销工具失败：${error?.message ?? error}`);
      }
    }
    // 只关闭自己创建的 service（注入进来的由调用方负责）
    if (ownsService) await service.close?.().catch?.((error) => log(`关闭 service 失败：${error?.message ?? error}`));
  };
}
