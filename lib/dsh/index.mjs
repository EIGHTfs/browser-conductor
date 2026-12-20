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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildToolTable } from '../index.js';
import { createService } from '../core/index.js';
import { shouldSyncMcpClient, syncMcpClientOnStart } from './sync-mcp-client.mjs';
import { selfHealConfigOnStart, shouldSelfHealConfig } from './self-heal-config.mjs';

/** 工具名前缀：与 MCP 面的 `mcp__browser_conductor__` 对齐（只是 DSH 面不需要 mcp__ 那层）。 */
export const TOOL_PREFIX = 'browser_conductor__';

/** 桥接层自己的名字（宿主日志/插件清单里显示用）。 */
export const name = 'browser-conductor-dsh';

/** 日志前缀：一眼看出是哪个插件在说话。 */
const LOG_PREFIX = '[browser-conductor]';

/**
 * 插件日志：宿主 logger **同时**写 stderr。
 *
 * 为什么必须双写：宿主 `logger.info` 走 `console.log` → **stdout**；而本机实例的 stdout
 * 是 s6 接走的 socket（`/proc/PID/fd/1` → `socket:[...]`），**不落盘**。只有 stderr
 * （`/proc/PID/fd/2` → 宿主日志文件）才可见。
 *
 * 实测踩过：注册行在日志里始终找不到，排查方向一直在「是不是没加载」，实际是**通道不对**——
 * 功能是好的，日志写进了没人看的地方。所以关键事件（注册/卸载/失败）必须同时落 stderr，
 * 否则「装了但没生效」和「装好了」在日志上完全一样。
 *
 * 不用 `console.log`：它会混进 stdio 协议流，MCP 面上直接坏帧（这里用 `process.stderr` 是另一条通道）。
 */
function makeLogger(ctx) {
  const toStderr = (text) => {
    try {
      process.stderr.write(`${text}\n`);
    } catch {
      /* 日志失败不能影响注册：日志不是功能 */
    }
  };
  const info = typeof ctx?.logger?.info === 'function' ? ctx.logger.info.bind(ctx.logger) : () => {};
  const warn = typeof ctx?.logger?.warn === 'function' ? ctx.logger.warn.bind(ctx.logger) : info;
  return {
    // message 已自带 `[browser-conductor]` 前缀（见 LOG_PREFIX 的用法），这里不再加
    info: (message) => { info(message); toStderr(message); },
    warn: (message) => { warn(message); toStderr(message); },
  };
}

/** 日志里的固定展示顺序（与文档一致）：顺序稳定，日志才好 diff。 */
const DISPLAY_ORDER = ['conductor', 'status', 'snapshot', 'a11y', 'read', 'observe', 'auth'];

/**
 * 工具名清单的可读形式：首个全名，其余用 `__<裸名>`（日志要能直接看出"几个、哪几个"）。
 * 顺序按 DISPLAY_ORDER 固定，未登记的名字排在末尾——**不用表里的目录扫描顺序**（那个不稳定）。
 * @param {string[]} names 完整工具名
 */
function describeNames(names) {
  const bare = names.map((fullName) => fullName.slice(TOOL_PREFIX.length));
  const rank = (item) => {
    const index = DISPLAY_ORDER.indexOf(item);
    return index === -1 ? DISPLAY_ORDER.length : index;
  };
  const sorted = [...bare].sort((left, right) => rank(left) - rank(right) || left.localeCompare(right));
  if (sorted.length === 0) return '(无)';
  return [`${TOOL_PREFIX}${sorted[0]}`, ...sorted.slice(1).map((item) => `__${item}`)].join(', ');
}

/** 硬依赖 tools 服务：没有它这个壳没有意义，宁可装载时明确失败，也不要静默什么都不注册。 */
export const inject = ['tools'];

/**
 * 内联 base64 截图的落盘处理。
 *
 * 为什么必须落盘：DSH 的 `ContentBlock` 虽然声明了 `image` 类型，但 `ImageBlock` 需要
 * 附件服务的 `AttachmentRef`，而且当前生产适配器声明 text-only 输出（见
 * `@deepseek-ai/dsh-llm` 的 types.ts：only user messages may carry images）。
 * 也就是说**工具结果里放图片块在当前 DSH 上不生效**。
 *
 * 那原样回吐 base64 会怎样：AI 看不到图，却要为几十万字符付 token 钱 —— 纯负面。
 * 落盘成文件后，AI 用 `read_image` 看，用户也能直接打开，token 从几十万降到几十字节。
 *
 * 只在 DSH 壳里做：MCP 面的 base64 会被协议映射成 image content，那边保持原样。
 */
const INLINE_IMAGE_MIN_CHARS = 256;   // 比这还小的 data 不可能是真截图，不值得落盘
const SCREENSHOT_DIR_FALLBACK = 'dsh-screenshots';

/** 把 `{ mimeType: 'image/*', data: <base64> }` 落盘，返回带 path 的同形对象；失败也不回吐 base64。 */
function saveInlineImage(shot, { downloadDir, counter }) {
  const dropData = () => {
    const { data: _dropped, ...rest } = shot;
    return rest;
  };
  try {
    const targetDir = downloadDir ? path.join(downloadDir, SCREENSHOT_DIR_FALLBACK) : path.join(os.tmpdir(), SCREENSHOT_DIR_FALLBACK);
    fs.mkdirSync(targetDir, { recursive: true });
    const extension = shot.mimeType === 'image/jpeg' ? 'jpg' : 'png';
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    // 同一次调用里可能有多张图，用计数避免互相覆盖
    const serial = counter.value++;
    const targetPath = path.join(targetDir, `screenshot-${stamp}-${serial}.${extension}`);
    fs.writeFileSync(targetPath, Buffer.from(shot.data, 'base64'));
    return { ...dropData(), path: targetPath, offloaded: true };
  } catch {
    return {
      ...dropData(),
      offloaded: false,
      hint: '内联截图在 DSH 工具结果里无法渲染、也无法落盘；需要看图请传 savePath 指定保存路径后重试',
    };
  }
}

/** 递归把结果里的内联截图换掉（只认截图那层形状，不搬任意 base64 字段）。 */
function offloadInlineImages(node, options) {
  if (Array.isArray(node)) return node.map((item) => offloadInlineImages(item, options));
  if (!node || typeof node !== 'object') return node;

  const looksLikeScreenshot = typeof node.data === 'string'
    && typeof node.mimeType === 'string'
    && node.mimeType.startsWith('image/')
    && node.data.length >= INLINE_IMAGE_MIN_CHARS;
  if (looksLikeScreenshot) return saveInlineImage(node, options);

  const rewritten = {};
  for (const [key, child] of Object.entries(node)) rewritten[key] = offloadInlineImages(child, options);
  return rewritten;
}

/**
 * 把工具结果包成 DSH 的 ContentBlock：文本 + JSON。
 * 为什么不用更花哨的卡片：DSH 的 `output.present*` 属于宿主展示层（DSH 专用），
 * 主包保持中立——结构化结果给 JSON 文本，谁想渲染由宿主/外置 UI 决定。
 */
export function renderToolResult(_args, value, context = {}) {
  let text;
  try {
    const normalized = offloadInlineImages(value ?? null, { downloadDir: context.downloadDir ?? '', counter: { value: 0 } });
    text = JSON.stringify(normalized);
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
  const log = makeLogger(ctx);
  const registry = ctx?.tools;
  if (!registry || typeof registry.register !== 'function') {
    // 明确打出"为什么没注册"：否则日志里一片安静，"装了没生效"和"没装"看起来一样
    log.warn(`${LOG_PREFIX} 注册失败：ctx.tools 不可用（缺少 tools 服务或 register 方法），本次未注册任何工具`);
    throw new Error('DSH 命令壳需要 tools 服务（ctx.tools.register）；请确认插件 inject 了 tools，或宿主版本过低');
  }

  // config.log 只作为「传给能力层/工具层」的日志出口；插件自身日志永远走宿主 logger
  const forwardLog = typeof config.log === 'function' ? config.log : (message) => log.info(`${LOG_PREFIX} ${String(message)}`);
  const ownsService = !config.service;
  let service;
  let table;
  try {
    service = config.service ?? (await createService({ config: config.config, log: forwardLog }));
    table = await buildToolTable(service, { config: config.config ?? {}, log: forwardLog });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log.warn(`${LOG_PREFIX} 注册失败：能力层/工具表初始化出错 —— ${reason}`);
    // 「装上了但没生效」最难查，所以这里直接把三段自查顺序打出来，省得去翻文档。
    log.warn(`${LOG_PREFIX} 自查：① profile 里 browser-conductor-dsh 的 config.config.root 是否存在且可写；②内核/wrapper 是否可执行（跑 npm run selfcheck）；③端口是否被别的 root 的守护占着`);
    throw error;
  }

  // 生效配置写进日志：排查「它到底读了哪套配置」时不必再猜（日志是本机的，不必脱敏）。
  // 注意内核在 daemon.status() 里，不在 config.snapshot()（后者只有 root/port/下载目录等配置项）。
  const settings = typeof service?.config?.snapshot === 'function' ? service.config.snapshot() : {};
  let daemonState = {};
  try {
    daemonState = typeof service?.daemon?.status === 'function' ? await service.daemon.status() : {};
  } catch {
    // 守护状态取不到不该影响工具注册，日志少一段内核信息而已
  }
  log.info(`${LOG_PREFIX} 生效配置：root=${settings.root ?? '(未解析)'} 内核=${daemonState.kernel ?? '(未探测到)'}(${daemonState.kernelKind ?? 'n/a'}) 端口=${settings.port ?? daemonState.port ?? 'n/a'} 守护=${daemonState.running === true ? 'running' : 'stopped'}`);

  const disposers = table.map((tool) => registry.register({
    // 前缀 + 裸名（裸名来自工具模块导出的 name，不猜目录名）
    name: `${TOOL_PREFIX}${tool.name}`,
    description: tool.description,
    // 与 MCP 面同一份 JSON Schema（同源，不复制）
    parameters: tool.parameters,
    // ToolDefinition 必填字段：output.schema + output.render
    output: {
      schema: { type: 'object' },
      render: (args, value) => renderToolResult(args, value, { downloadDir: settings.downloadDir }),
    },
    // 工具薄壳已经把参数校验/默认值/异常收敛都做完，这里只做转发
    execute: async (args) => tool.run(args),
  }));

  // 注册成功必须留一行：日志里能直接看出"几个、哪几个"，否则"装了没生效"无法与"没装"区分
  log.info(`${LOG_PREFIX} DSH 壳已注册 ${table.length} 个工具：${describeNames(table.map((tool) => `${TOOL_PREFIX}${tool.name}`))}`);

  // 顺手对齐 MCP 面的客户端版本。
  //
  // 为什么要在这里做：`dsh-mcp-client` 的 peerDependencies 精确锁死宿主核心包版本，
  // 宿主一升级它就必然被禁用 —— 表现是 MCP 面那套工具全消失，而 DSH 壳（本插件）照常，
  // 很容易被误判成"插件坏了"。放到注册成功后做，是因为此时已确认插件本身是好的。
  //
  // 不 await：pnpm 安装可能几十秒，绝不能阻塞宿主启动。版本一致时它会立刻返回。
  // 用 `void` 明确表示"这是后台增强，失败也不影响注册"。
  //
  // 判定抽成纯函数（`shouldSyncMcpClient`）而不是写在这行里：写在 apply 内部时
  // 无法单测，只能靠"跑一遍看有没有改文件"间接验证 —— 那种断言在探测不到安装根时
  // 会变成假绿（什么都不做也"通过"），起不到防线作用。
  if (shouldSyncMcpClient(config, process.env)) {
    void syncMcpClientOnStart({ log });
  }

  // 顺手自愈 profile 里写死的旧版本路径（DSH 升级后最常见的一类「要重新配置」）。
  //
  // 与 syncMcpClient 同样是 fire-and-forget：写盘可能碰到几个配置文件，不能阻塞注册。
  // 版本一致时零开销；改的是 mcp.json 的 MCP_BROWSER_* 与 cordis.patch.yml 的浏览器行，
  // 配置改动在 0.2.0+ 免重启，MCP 面下次调用就能读到正确路径。
  // 可用 config.selfHealConfig = false 关掉；NODE_TEST_CONTEXT 存在时永远不跑。
  if (shouldSelfHealConfig(config, process.env)) {
    void selfHealConfigOnStart({ log });
  }

  // 宿主会把返回的函数当卸载钩子（热重载/禁用插件时调用）
  return async function dispose() {
    log.info(`${LOG_PREFIX} DSH 壳开始卸载（将注销 ${disposers.length} 个工具）`);
    for (const unregister of disposers.reverse()) {
      try {
        unregister();
      } catch (error) {
        log(`注销工具失败：${error?.message ?? error}`);
      }
    }
    // 只关闭自己创建的 service（注入进来的由调用方负责）
    if (ownsService) await service.close?.().catch?.((error) => forwardLog(`关闭 service 失败：${error?.message ?? error}`));
    log.info(`${LOG_PREFIX} DSH 壳已卸载（注销 ${disposers.length} 个工具）`);
  };
}
