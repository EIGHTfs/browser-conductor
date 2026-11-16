/**
 * MCP 协议壳：stdio 传输 + JSON-RPC 分发（initialize / tools/list / tools/call）。
 *
 * 为什么不用官方 SDK：本项目是零依赖包（package.json dependencies 为空），
 * 而 MCP 的 tools 面只用到 4 个方法（initialize / notifications/initialized / tools/list / tools/call），
 * 引一整套 SDK 会为 5% 的协议面带来长期升级负担与安装体积。
 *
 * 帧格式：MCP 的 stdio 传输是**换行分隔的 JSON**（不是 LSP 那种 Content-Length 头），
 * 所以 stderr 可以自由打日志、stdout 只准出现协议帧——否则客户端解析必炸。
 *
 * 不提供 prompts / resources（契约 §4.2 明确不做）：各家客户端支持度不一，
 * 承诺了却在某些客户端上不生效，比一开始就没有更糟。
 */

import { createInterface } from 'node:readline';

import { createClientSession } from './client-session.mjs';

/** 我们支持的协议版本；客户端请求别的版本时回我们自己的（MCP 规范允许，让客户端决定是否继续）。 */
export const MCP_PROTOCOL_VERSION = '2024-11-05';

/** JSON-RPC 标准错误码（-32768..-32000 由协议保留，不要自造）。 */
export const RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
};

/**
 * 会报进度的工具：只剩 conductor（它可能串 wait/download 这类长步骤）。
 *
 * 为什么用白名单而不是「所有工具都报」：进度通知的价值在于「这个调用可能等很久」，
 * 给快工具（snapshot/read/status）发进度只是噪音，还会让客户端 UI 闪一下进度条。
 */
export const LONG_RUNNING_TOOLS = new Set(['conductor']);

/**
 * 创建一个 JSON-RPC 分发器。
 *
 * @param {{ tools: Array<object>, serverInfo: { name: string, version: string }, log?: Function }} options
 * @returns {{ handle: (message: any) => Promise<object|null>, tools: Array<object> }}
 */
export function createDispatcher({ tools = [], serverInfo, log = () => {}, session = null }) {
  const table = new Map(tools.map((tool) => [tool.name, tool]));

  const toolDescriptors = () =>
    tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      // 与 DSH 侧同一份 JSON Schema（契约 §2 要求「不维护第二份参数定义」）。
      inputSchema: tool.parameters,
    }));

  /**
   * 失败结果 → MCP content：文本里必须带 code 与 hint（mcp.spec 明确要求）。
   *
   * conductor 的失败是「部分成功」：只回 {code,message,hint} 会把 steps/stopped/summary 全丢掉，
   * 调用方就看不出"跑到第几步、前几步做了什么"。所以在保留 {code,message,hint} 三个顶层字段的前提下，
   * 把流程结果一并附上（契约 §4.2 的失败帧形状不变，只是多带可选的流程信息）。
   */
  const errorResult = (error, payload) => {
    const flow = payload && Array.isArray(payload.steps)
      ? { steps: payload.steps, stopped: payload.stopped ?? null, summary: payload.summary ?? null, ctx: payload.ctx ?? null }
      : {};
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            code: error?.code ?? 'BROWSER_INTERNAL',
            message: error?.message ?? '未知错误',
            ...(error?.hint ? { hint: error.hint } : {}),
            ...flow,
          }),
        },
      ],
      isError: true,
    };
  };

  /**
   * 成功结果 → MCP content（契约 §4.2 的映射表）：
   *   conductor 的 screenshot 步骤未给 savePath（payload 带 data）→ image content
   *   其余 → 一条 text，内容是 payload 的 JSON
   */
  const successResult = (toolName, payload) => {
    // 截图内联：工具面已经没有独立的 screenshot，只有 conductor 的单步 screenshot 步骤会带回 data；
    // 此时把这一帧当作 image content 返回（多步串里出现截图仍走 text，否则会丢掉其它步的结果）。
    const singleStep = toolName === 'conductor' && Array.isArray(payload?.steps) && payload.steps.length === 1 ? payload.steps[0] : null;
    const imageData = singleStep?.action === 'screenshot' ? singleStep?.result : null;
    const isInlineImage = typeof imageData?.data === 'string' && imageData.data.length > 0;
    if (isInlineImage) {
      return { content: [{ type: 'image', data: imageData.data, mimeType: imageData.mimeType ?? 'image/png' }] };
    }
    return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
  };

  /**
   * 造一个「进度回调」。
   * 客户端是否支持进度，唯一判据是它在请求里带了 `_meta.progressToken`（MCP 规范）——
   * 没带就一条通知都不许发，否则客户端会把通知当成脏帧（契约 §4.2：不支持就静默降级）。
   *
   * 粒度说明：当前只报两个里程碑（0=开始、1=完成）。细粒度百分比需要把 progress sink
   * 一路传进 tool.run，那要动契约 §1.1 的工具签名，所以本阶段不做。
   */
  function makeProgressReporter({ toolName, params, emit }) {
    const progressToken = params?._meta?.progressToken;
    if (typeof emit !== 'function' || progressToken === undefined || progressToken === null) return null;
    if (!LONG_RUNNING_TOOLS.has(toolName)) return null;
    return (progress, total) =>
      emit({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken, progress, ...(total === undefined ? {} : { total }) },
      });
  }

  async function callTool(params, emit) {
    const name = params?.name;
    const tool = table.get(name);
    if (!tool) {
      // 协议错误而不是 isError：工具名不存在属于客户端写错了协议参量，不是工具执行失败。
      return { error: { code: RPC_ERRORS.invalidParams, message: `未知工具：${String(name)}` } };
    }
    const rawArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    const reportProgress = makeProgressReporter({ toolName: name, params, emit });

    // 隐式默认 ctx：省略 ctx 时钉住本客户端的默认上下文（显式 ctx 优先，见 client-session.mjs）。
    const { args, injectedCtx } = session ? await session.apply(tool, rawArgs) : { args: rawArgs, injectedCtx: null };

    // run 已保证不抛异常（lib/index.js 里包了 converge），所以这里不需要再 try/catch 兜底协议层。
    if (reportProgress) reportProgress(0);
    const payload = await tool.run(args);
    if (reportProgress) reportProgress(1);

    // 回填「实际生效的 ctx」：隐式状态不能靠调用方猜自己打到了哪个上下文。
    // 生效规则与注入一致：显式 ctx 优先，其次才是隐式默认 ctx。
    const effectiveCtx = typeof rawArgs.ctx === 'string' && rawArgs.ctx ? rawArgs.ctx : injectedCtx;
    const withCtx = effectiveCtx && payload && payload.ok !== false && payload.ctx === undefined
      ? { ...payload, ctx: effectiveCtx }
      : payload;
    if (session) session.observeResult(tool, withCtx);
    // status 额外暴露「我的默认 ctx 是哪个」（契约里 status 的客户端信息位）。
    const decorated = withCtx && withCtx.ok !== false && name === 'status' && session
      ? { ...withCtx, defaultCtx: session.defaultCtx ?? null }
      : withCtx;

    if (decorated && decorated.ok === false) return { result: errorResult(decorated.error, decorated) };
    return { result: successResult(name, decorated) };
  }

  /** 未知/不支持的方法：回 methodNotFound，别让连接挂死（客户端会一直等响应）。 */
  /**
   * @param {any} message JSON-RPC 请求
   * @param {{ emit?: (notification: object) => void }} [options]
   *   emit：把「非响应帧」（目前只有 notifications/progress）写回客户端的通道。
   *   只有流式传输（stdio）能提供它；单响应传输（HTTP）没有这个能力，进度就自然静默降级。
   */
  async function handle(message, options = {}) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return { jsonrpc: '2.0', id: null, error: { code: RPC_ERRORS.invalidRequest, message: '请求必须是 JSON-RPC 对象' } };
    }

    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;

    try {
      if (method === 'initialize') {
        const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            // 客户端要的版本我们支持就照回，否则回我们自己的（客户端据此决定要不要继续）。
            protocolVersion: requested === MCP_PROTOCOL_VERSION ? requested : MCP_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: serverInfo ?? { name: 'browser-conductor', version: '0.0.0' },
            instructions: '7 个工具：conductor 串流程（open/navigate/wait/click/type/set_value/eval/tabs/screenshot/download 作为 steps[].action），' + 'snapshot/a11y/read 读页面，status/observe/auth 管状态与凭据；上下文用 ctx、标签用 tab，省略时用最近活跃的那个。',
          },
        };
      }

      // 通知类消息没有 id，不能回响应，否则客户端会把响应当成对上一条请求的答复（错位）。
      if (isNotification) return null;

      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };

      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: toolDescriptors() } };

      if (method === 'tools/call') {
        const outcome = await callTool(params, options.emit);
        if (outcome.error) return { jsonrpc: '2.0', id, error: outcome.error };
        return { jsonrpc: '2.0', id, result: outcome.result };
      }

      return { jsonrpc: '2.0', id, error: { code: RPC_ERRORS.methodNotFound, message: `未实现的方法：${String(method)}` } };
    } catch (error) {
      // 兜到这一层说明是协议层自己的 bug（工具层的异常已被 run 收敛）。
      log(`mcp: ${method} 处理失败：${error?.message ?? error}`);
      return { jsonrpc: '2.0', id, error: { code: RPC_ERRORS.internal, message: '协议层内部错误' } };
    }
  }

  return { handle, tools: toolDescriptors() };
}

/** 一行协议帧（换行分隔）。 */
export function encodeFrame(message) {
  return `${JSON.stringify(message)}\n`;
}

/** 解析一行；空行返回 { skip: true }，坏 JSON 返回 { error }。 */
export function decodeLine(line) {
  const text = String(line ?? '').trim();
  if (!text) return { skip: true };
  try {
    return { message: JSON.parse(text) };
  } catch {
    return { error: { code: RPC_ERRORS.parse, message: '无法解析的 JSON 帧' } };
  }
}

/**
 * stdio 传输。
 *
 * @param {{ tools: Array<object>, serverInfo?: object, input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, log?: Function }} options
 * @returns {Promise<void>} 输入结束时 resolve（bin 里据此退出，避免留下孤儿进程）
 */
export async function serveStdio({ tools, serverInfo, input = process.stdin, output = process.stdout, log = () => {}, service = null }) {
  // 每个 stdio 壳 = 一个客户端会话（自己的隐式默认 ctx）。
  const session = service ? createClientSession({ service, clientId: `${serverInfo?.name ?? 'browser-conductor'}#stdio:${process.pid}`, log }) : null;
  const dispatcher = createDispatcher({ tools, serverInfo, log, session });

  return new Promise((resolve) => {
    const reader = createInterface({ input, crlfDelay: Infinity });

    reader.on('line', (line) => {
      const decoded = decodeLine(line);
      if (decoded.skip) return;
      if (decoded.error) {
        // 解析失败也必须回一帧（id 为 null），否则客户端会一直等这一条的响应。
        output.write(encodeFrame({ jsonrpc: '2.0', id: null, error: decoded.error }));
        return;
      }
      // 逐条串行处理：工具调用本身在能力层排队，并行写出会导致响应顺序与请求不同；
      // MCP 允许乱序（靠 id 配对），但串行更容易排查，代价可接受。
      void dispatcher
        .handle(decoded.message, { emit: (notification) => output.write(encodeFrame(notification)) })
        .then((response) => {
          if (response) output.write(encodeFrame(response));
        })
        .catch((error) => {
          log(`mcp: 未捕获的处理异常：${error?.message ?? error}`);
          output.write(encodeFrame({ jsonrpc: '2.0', id: decoded.message?.id ?? null, error: { code: RPC_ERRORS.internal, message: '协议层内部错误' } }));
        });
    });

    const finish = () => {
      reader.close();
      // 壳退出：释放默认 ctx（失败忽略——也可能已被空闲回收）
      void session?.release?.();
      resolve();
    };
    reader.on('close', finish);
    input.on?.('end', finish);
  });
}

/**
 * --http 模式的 MCP：把一条 JSON-RPC 请求体喂给同一个分发器（与 stdio 共用全部逻辑）。
 * 不做 SSE（streamable-http 的流式部分）：本阶段工具都是「一问一答」，
 * 用普通 JSON 响应就够，客户端也都能解析（见开工报告与契约 §二·五）。
 */
export async function handleHttpRpc({ tools, serverInfo, body, log = () => {}, session = null }) {
  const dispatcher = createDispatcher({ tools, serverInfo, log, session });
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { status: 200, payload: { jsonrpc: '2.0', id: null, error: { code: RPC_ERRORS.parse, message: '无法解析的 JSON 帧' } } };
  }

  // 批处理：MCP 客户端可能一次发数组（JSON-RPC batch），逐条处理后再压回数组。
  if (Array.isArray(parsed)) {
    const responses = [];
    for (const item of parsed) {
      const response = await dispatcher.handle(item);
      if (response) responses.push(response);
    }
    return { status: responses.length ? 200 : 202, payload: responses.length ? responses : null };
  }

  const response = await dispatcher.handle(parsed);
  return { status: response ? 200 : 202, payload: response };
}
