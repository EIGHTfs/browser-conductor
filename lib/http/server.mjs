/**
 * HTTP 面：`/api/v1/*` 九条路由（redesign 二·六，正式对外契约）。
 *
 * 为什么这一面必须是契约：人类 UI 不进主包，只能经 HTTP 访问能力；外部脚本与测试也走同一条路。
 * 一旦把它当「内部实现」，UI 就会反向 import core，解耦立刻失效。
 *
 * 三条硬约束（逐条落实，不是口号）：
 *   1) 认证：除 /health 外全部要 `Authorization: Bearer <token>`；token 来自 daemon.status().token；
 *      非回环来源一律 403（哪怕 token 正确）
 *   2) 版本：路径带 /v1；新增字段只做向后兼容
 *   3) 不泄漏本机路径：/state 只回下载目录名；错误体里也不带内部路径
 *
 * 本面自己的两条纪律：
 *   - 所有响应带 `cache-control: no-store`（状态与截图都不可缓存，否则 UI 会看到过期画面）
 *   - 错误统一 `{ ok:false, error:{ code, message, hint? } }`，与工具面同一个形状
 *
 * 结构约定：**一条路由一个 handler**。外层只做「回环闸 → 认证 → 找路由 → 方法判定 → 分派」，
 * 五件事写完就下班。之前所有路由挤在一个 280 行、圈复杂度 104 的函数里，
 * 加一条路由要在 5 个 if 之间找位置，读代码的人（和审计）都会疯。
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { basenameOnly, readConfigSnapshot, stripPathsDeep, summarizeContexts } from '../tools/_internal/shape.mjs';
import { clampLogLines, clampMaxHeight, clampMaxWidth, clampQuality } from '../tools/_internal/limits.mjs';
import { createClientSession } from '../mcp/client-session.mjs';
import { handleHttpRpc } from '../mcp/server.mjs';

/** 包版本：从 package.json 读，不写死（版本号写死必然忘记同步）。 */
const PACKAGE = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

/** 请求体上限：输入转发只可能是小的鼠标/键盘事件，64KB 已经非常宽松（http.spec 有此断言）。 */
export const MAX_BODY_BYTES = 64 * 1024;

/** 帧缓存条数上限：每个 (ctx,tab) 一条，防止长时间运行后无限增长。 */
const FRAME_CACHE_LIMIT = 32;

/** 三种观测流（与 internal-api §5 一致）。 */
const LOG_KINDS = new Set(['ops', 'console', 'network']);

/** 输入转发允许的 kind（redesign 二·六表格）。 */
const INPUT_KINDS = new Set(['down', 'up', 'move', 'wheel', 'text', 'key']);

/**
 * 错误码 → HTTP 状态码。
 * 为什么不是全 500：调用方（UI/脚本）要能区分「我传错了」「会话没了」「守护没起」——
 * 全 500 会把所有分支压成「重试」，而重试对参数错误和 id 失效都无效。
 */
const STATUS_BY_CODE = {
  BROWSER_CONTEXT_UNKNOWN: 404,
  BROWSER_TAB_UNKNOWN: 404,
  BROWSER_TARGET_NOT_FOUND: 404,
  BROWSER_ROUTE_NOT_FOUND: 404,
  BROWSER_METHOD_NOT_ALLOWED: 405,
  BROWSER_TARGET_INVALID: 400,
  BROWSER_NAV_BLOCKED: 400,
  BROWSER_SAVE_BLOCKED: 400,
  BROWSER_EVAL_FAILED: 400,
  BROWSER_UNAUTHORIZED: 401,
  BROWSER_FORBIDDEN: 403,
  BROWSER_TAB_LIMIT: 409,
  BROWSER_CHALLENGE_BLOCKED: 409,
  BROWSER_NAV_FAILED: 502,
  BROWSER_DOWNLOAD_FAILED: 502,
  BROWSER_TIMEOUT: 504,
  BROWSER_DAEMON_DOWN: 503,
  BROWSER_PAGE_WEDGED: 503,
  BROWSER_SCREENSHOT_FAILED: 500,
  BROWSER_INTERNAL: 500,
};

/** 回环判定：IPv4 全段、IPv6 回环，以及 Node 常见的 IPv4-mapped 形式。 */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string' || !address) return false;
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  if (normalized === '::1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized);
}

/**
 * 取校验用的 token（internal-api §2.3：字段名固定为 token）。
 * 显式传入优先（测试与「外部已有 token」的场景），否则问能力层要。
 * 拿不到 token 就是「服务没就绪」——此时一律拒绝，绝不放行无凭据请求。
 */
export async function resolveToken(service, explicit) {
  if (typeof explicit === 'string' && explicit) return explicit;
  const status = await service?.daemon?.status?.().catch(() => null);
  return typeof status?.token === 'string' && status.token ? status.token : null;
}

// ────────────────────────────── 响应与请求的小工具 ──────────────────────────────

/** 统一写 JSON 响应（永远 no-store）。 */
function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

/** 统一错误体：与工具面同形状，且消息里绝不出现内部路径。 */
function sendError(res, code, message, hint = '') {
  const status = STATUS_BY_CODE[code] ?? 500;
  sendJson(res, status, { ok: false, error: { code, message, ...(hint ? { hint } : {}) } });
}

/**
 * 请求体超限的统一回应：413 + connection: close + 主动拆掉残余请求流。
 * 为什么必须 close：超限时我们已经 pause 了请求体没读完，留着连接会让客户端等一个它永远收不全的响应
 * （http.spec 的「连接不悬挂」就是判这个）。
 */
function sendTooLarge(req, res) {
  sendJson(res, 413, { ok: false, error: { code: 'BROWSER_TARGET_INVALID', message: `请求体超过上限（${MAX_BODY_BYTES} 字节）` } }, { connection: 'close' });
  req.destroy();
}

/** 读请求体：超限不 destroy（先让 413 写得出去），坏 JSON 与超限分别标记。 */
function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        // 不再收数据，但也别立刻 destroy：那会让客户端拿到连接重置而不是 413。
        req.pause();
        finish({ tooLarge: true });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return finish({ parsed: {} });
      try {
        finish({ parsed: JSON.parse(text) });
      } catch {
        finish({ invalid: true });
      }
    });
    req.on('error', () => finish({ invalid: true }));
  });
}

/**
 * 读 JSON 请求体，失败时**已经写好响应**并返回 null。
 * 为什么做成这样：六个需要 body 的路由原来各自重复「超限→413 / 坏 JSON→400」七八行，
 * 重复的代价不只是行数——哪天要统一改上限或错误码，就得记得改六处。
 */
async function readJson(req, res) {
  const body = await readBody(req);
  if (body.tooLarge) {
    sendTooLarge(req, res);
    return null;
  }
  if (body.invalid) {
    sendError(res, 'BROWSER_TARGET_INVALID', '请求体不是合法 JSON');
    return null;
  }
  return body.parsed ?? {};
}

/** 能力层异常 → HTTP 错误响应（工具层已收敛过一次，这里防的是「路由自己 await 出异常」）。 */
function sendFromThrown(res, error, log) {
  const code = typeof error?.code === 'string' ? error.code : 'BROWSER_INTERNAL';
  const message = stripPathsDeep(error?.message ?? String(error));
  log(`http: ${code} ${message}`);
  sendError(res, code, message, error?.hint ?? '');
}

/** 帧内容指纹：只用它判断「画面变了没」，不参与协议语义。 */
function fingerprintOf(buffer) {
  return createHash('sha256').update(buffer).digest('hex').slice(0, 16);
}

/** 写一帧图（帧元信息全在响应头，契约 §4.1）。 */
function sendFrame(res, frame, headOnly = false) {
  res.writeHead(200, {
    'content-type': frame.mimeType,
    'cache-control': 'no-store',
    'content-length': frame.bytes.length,
    'x-frame-seq': String(frame.seq),
    'x-frame-w': String(frame.width),
    'x-frame-h': String(frame.height),
  });
  res.end(headOnly ? undefined : frame.bytes);
}

/**
 * 确认上下文存在，不存在时**已经写好 404** 并返回 null。
 * 为什么统一在协议层查：能力层对不存在的 ctx 会抛 BROWSER_CONTEXT_UNKNOWN（映射成 404），
 * 但「删上下文」「列标签」这类操作应该在动能力层之前就拒绝，免得为一个明显无效的请求去唤醒守护进程。
 */
async function ensureContext(service, res, ctxId) {
  if (typeof service?.sessions?.get !== 'function') return true; // 能力层没有 get 时不做前置判定
  const known = await service.sessions.get(ctxId);
  if (known) return known;
  sendError(res, 'BROWSER_CONTEXT_UNKNOWN', `上下文 ${ctxId} 不存在或已关闭`);
  return null;
}

/** 该上下文的所有帧一起丢（上下文关闭 / 复用 id 时不能读到旧画面）。 */
function dropFrames(frames, ctxId) {
  for (const key of [...frames.keys()]) if (key.startsWith(`${ctxId}/`)) frames.delete(key);
}

/**
 * 认证闸：除 /health 外全部要求 Bearer token。通过返回 true，拒绝时**已经写好响应**并返回 false。
 * 抽出来的理由：它是「凭据」这一件事，混在分派逻辑里会让外层难读；两段文案也只有这里一处。
 */
async function passAuthGate(req, res, { service, token }) {
  const expected = await resolveToken(service, token);
  if (!expected) {
    // 拿不到 token 说明守护还没起来：拒绝，而不是放行。
    sendError(res, 'BROWSER_UNAUTHORIZED', '服务尚未就绪（拿不到校验凭据，守护进程可能没启动）', '先触发一次工具调用或启动守护进程');
    return false;
  }
  if (req.headers.authorization !== `Bearer ${expected}`) {
    sendError(res, 'BROWSER_UNAUTHORIZED', '缺少或错误的 Authorization: Bearer <token>');
    return false;
  }
  return true;
}

/**
 * 从路径里取出参数（顺序与路由表的 keys 一致）。编码不合法时**已经写好 400** 并返回 null。
 * 单独一函数是为了让外层不必嵌一层 try/catch —— 那是它超过 50 行的最后一根稻草。
 */
function extractParams(route, path, res) {
  if (!route.keys) return {};
  const matched = route.pattern.exec(path);
  const params = {};
  try {
    route.keys.forEach((key, index) => {
      params[key] = decodeURIComponent(matched[index + 1]);
    });
  } catch {
    // 路径参数不是合法 URL 编码：属于调用方错误，别让它变成 500。
    sendError(res, 'BROWSER_TARGET_INVALID', '路径参数不是合法的 URL 编码');
    return null;
  }
  return params;
}

// ────────────────────────────── 路由 handler（一条路由一个） ──────────────────────────────

/** GET /api/v1/health —— 唯一免 token 的存活探针。 */
function handleHealth(req, res) {
  sendJson(res, 200, { ok: true });
}

/** GET /api/v1/state —— 运行时状态（status）+ 配置快照（config）+ 上下文清单。 */
async function handleState(req, res, { service }) {
  const [daemonRaw, contextList, settings] = await Promise.all([
    service?.daemon?.status?.() ?? null,
    service?.sessions?.list?.() ?? [],
    // 配置类字段不在 status 里（internal-api §0.1）：maxTabs/downloadDir/观测开关/viewport 走 config()。
    Promise.resolve(readConfigSnapshot(service) ?? {}),
  ]);
  const daemon = stripPathsDeep(daemonRaw ?? {});

  sendJson(res, 200, {
    ok: true,
    version: PACKAGE.version,
    running: daemon.running === true,
    pid: daemon.pid ?? null,
    browserPid: daemon.browserPid ?? null,
    port: daemon.port ?? null,
    kernel: daemon.kernel ?? '',
    kernelKind: daemon.kernelKind ?? '',
    browserVersion: daemon.browserVersion ?? null,
    startedAt: daemon.startedAt ?? null,
    idleMs: Number(daemon.idleMs ?? settings.idleMs ?? 0),
    maxTabs: settings.maxTabs ?? null,
    connections: Number(daemon.connections ?? 0),
    // 硬约束 3：只回目录名，绝对路径不出这层。
    downloadDir: basenameOnly(settings.downloadDir ?? ''),
    tokenRequired: true,
    observe: { ops: true, console: settings.captureConsole !== false, network: settings.captureNetwork !== false },
    ...(settings.viewport ? { viewport: settings.viewport } : {}),
    contexts: summarizeContexts(contextList),
  });
}

/** POST /api/v1/contexts —— 新建隔离上下文（可带 viewport）。 */
async function handleContexts(req, res, { service }) {
  const body = await readJson(req, res);
  if (body === null) return;
  const opened = await service.sessions.open({ viewport: body.viewport });
  sendJson(res, 200, { ok: true, ctx: opened?.ctx ?? null });
}

/** DELETE /api/v1/contexts/{ctx} —— 关闭上下文（cookie 一起丢）。 */
async function handleContextDelete(req, res, { service, params, frames }) {
  if ((await ensureContext(service, res, params.ctx)) === null) return;
  await service.sessions.close(params.ctx);
  dropFrames(frames, params.ctx);
  sendJson(res, 200, { ok: true, ctx: params.ctx });
}

/** GET /api/v1/contexts/{ctx}/tabs —— 列标签。 */
async function handleTabs(req, res, { service, params }) {
  if ((await ensureContext(service, res, params.ctx)) === null) return;
  const tabList = await service.tabs.list(params.ctx);
  const tabs = (Array.isArray(tabList) ? tabList : []).map((entry) => ({
    // 对外字段用 id（http.spec 与 UI 都按 id 读），能力层内部字段是 tab（internal-api §2.3）。
    id: typeof entry?.tab === 'string' ? entry.tab : '',
    url: entry?.url ?? '',
    title: entry?.title ?? '',
    active: entry?.active === true,
  }));
  sendJson(res, 200, { ok: true, ctx: params.ctx, tabs });
}

/** POST /api/v1/contexts/{ctx}/tabs/{tab}/input —— 原始输入转发。 */
async function handleInput(req, res, { service, params }) {
  const body = await readJson(req, res);
  if (body === null) return;

  const kind = String(body.kind ?? '');
  if (!INPUT_KINDS.has(kind)) {
    sendError(res, 'BROWSER_TARGET_INVALID', `未知的 input kind：${kind || '(空)'}`, `只允许 ${[...INPUT_KINDS].join('/')}`);
    return;
  }
  // 原始输入转发在能力层（等价 CDP Input.dispatch*）：协议层不许自己拼 CDP 会话。
  const result = await service.page.input({ ctx: params.ctx, tab: params.tab }, { ...body, kind });
  sendJson(res, 200, { ok: true, ...(result && typeof result === 'object' ? result : {}) });
}

/**
 * GET /api/v1/contexts/{ctx}/tabs/{tab}/screenshot —— 取一帧（UI 实时画面用）。
 *
 * 本阶段实现（internal-api §6）：抓单帧 → 算内容指纹 → 指纹变化才递增 seq → seq > since 才回 200，否则 204。
 * seq 的语义已在契约里固定为「内容版本号」，所以阶段 3 换成真 screencast 时调用方与响应头都不用改。
 */
async function handleScreenshot(req, res, { service, params, url, method, frames, rememberFrame }) {
  const { ctx: ctxId, tab: tabId } = params;
  const since = Number(url.searchParams.get('since')) || 0;
  const quality = clampQuality(url.searchParams.get('quality'));
  const maxWidth = clampMaxWidth(url.searchParams.get('max'));
  const maxHeight = clampMaxHeight(url.searchParams.get('maxh'));
  const key = `${ctxId}/${tabId}`;

  // 已经有比 since 更新的帧就直接回，不必再抓一张（客户端落后时这是纯浪费）。
  const cached = frames.get(key);
  if (cached && cached.seq > since) {
    sendFrame(res, cached, method === 'HEAD');
    return;
  }

  const shot = await service.page.screenshot({ ctx: ctxId, tab: tabId }, { format: 'jpeg', quality, maxWidth, maxHeight });
  const base64Frame = typeof shot?.data === 'string' ? shot.data : '';
  // 能力层没回内联数据（例如它落盘了）说明这里没有可回的帧——按契约回 204 让 UI 稍后再问。
  if (!base64Frame) {
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
    return;
  }

  const bytes = Buffer.from(base64Frame, 'base64');
  const fingerprint = fingerprintOf(bytes);
  const previous = frames.get(key);
  const seq = previous && previous.fingerprint === fingerprint ? previous.seq : (previous?.seq ?? 0) + 1;
  const frame = {
    seq,
    fingerprint,
    bytes,
    mimeType: typeof shot?.mimeType === 'string' && shot.mimeType ? shot.mimeType : 'image/jpeg',
    width: Number(shot?.width ?? 0) || 0,
    height: Number(shot?.height ?? 0) || 0,
  };
  rememberFrame(key, frame);

  // 内容没变且客户端已经是最新 => 无新帧（204），而不是把同一张图重复发一遍。
  if (frame.seq <= since) {
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
    return;
  }
  sendFrame(res, frame, method === 'HEAD');
}

/** GET /api/v1/logs/{kind}?lines=N —— 观测日志尾部读。 */
async function handleLogs(req, res, { service, params, url }) {
  if (!LOG_KINDS.has(params.kind)) {
    sendError(res, 'BROWSER_TARGET_INVALID', `未知的日志类型：${params.kind}`, `只允许 ${[...LOG_KINDS].join('/')}`);
    return;
  }
  const lines = clampLogLines(url.searchParams.get('lines'));
  const result = await service.observe.read(params.kind, { lines });
  const entries = Array.isArray(result) ? result : Array.isArray(result?.entries) ? result.entries : [];
  const total = Array.isArray(result) ? result.length : Number(result?.total ?? entries.length);
  sendJson(res, 200, { ok: true, kind: params.kind, lines, total, entries });
}

/** POST /api/v1/logs/{kind}/clear —— 清理日志（keep 保留尾部条数）。 */
async function handleLogsClear(req, res, { service, params }) {
  if (!LOG_KINDS.has(params.kind)) {
    sendError(res, 'BROWSER_TARGET_INVALID', `未知的日志类型：${params.kind}`, `只允许 ${[...LOG_KINDS].join('/')}`);
    return;
  }
  const body = await readJson(req, res);
  if (body === null) return;
  const keep = Math.max(0, Math.floor(Number(body.keep ?? 0)) || 0);
  const result = await service.observe.clear(params.kind, { keep });
  sendJson(res, 200, { ok: true, kind: params.kind, cleared: Number(result?.cleared ?? 0), kept: Number(result?.kept ?? 0) });
}

/** POST /api/v1/mcp —— MCP over HTTP：与 REST 共用同一认证与调用路径（不另造传输层）。 */
async function handleMcp(req, res, { mcp, log, mcpSession }) {
  if (!mcp) {
    sendError(res, 'BROWSER_INTERNAL', '本进程没有装配 MCP 分发器');
    return;
  }
  const body = await readJson(req, res);
  if (body === null) return;

  const outcome = await handleHttpRpc({ ...mcp, body: JSON.stringify(body), log, session: mcpSession });
  if (outcome.status === 202) {
    // 通知类消息没有响应体，用 202 表示「收到了、不需要回」。
    res.writeHead(202, { 'cache-control': 'no-store' });
    res.end();
    return;
  }
  sendJson(res, outcome.status, outcome.payload);
}

// ────────────────────────────── 路由表 + 外层 ──────────────────────────────

/** 路由表：pattern 用 exec 取路径参数（keys 顺序与捕获组一致）。 */
const ROUTES = [
  { pattern: /^\/api\/v1\/state$/, methods: ['GET', 'HEAD'], handler: handleState },
  { pattern: /^\/api\/v1\/contexts$/, methods: ['POST'], handler: handleContexts },
  { pattern: /^\/api\/v1\/contexts\/([^/]+)$/, methods: ['DELETE'], keys: ['ctx'], handler: handleContextDelete },
  { pattern: /^\/api\/v1\/contexts\/([^/]+)\/tabs$/, methods: ['GET', 'HEAD'], keys: ['ctx'], handler: handleTabs },
  { pattern: /^\/api\/v1\/contexts\/([^/]+)\/tabs\/([^/]+)\/input$/, methods: ['POST'], keys: ['ctx', 'tab'], handler: handleInput },
  { pattern: /^\/api\/v1\/contexts\/([^/]+)\/tabs\/([^/]+)\/screenshot$/, methods: ['GET', 'HEAD'], keys: ['ctx', 'tab'], handler: handleScreenshot },
  { pattern: /^\/api\/v1\/logs\/([^/]+)$/, methods: ['GET', 'HEAD'], keys: ['kind'], handler: handleLogs },
  { pattern: /^\/api\/v1\/logs\/([^/]+)\/clear$/, methods: ['POST'], keys: ['kind'], handler: handleLogsClear },
  { pattern: /^\/api\/v1\/mcp$/, methods: ['POST'], handler: handleMcp },
];

/** 未知路由的提示：把可用路由列全，省得调用方靠猜（消息里不含任何内部路径）。 */
const ROUTE_HINT = '可用 /api/v1/{health,state,contexts,tabs,input,screenshot,logs,mcp}';

/**
 * 创建请求处理器（不监听端口，便于测试与「挂到别的 server 上」两种用法）。
 *
 * **不收 config 参数**：配置的唯一来源是 `service.config().snapshot()`（internal-api §0.1/§2.3）。
 * 让协议层再持有一份 config，就会出现「两边各有一份配置」的经典分叉。
 *
 * @param {{ service: object, log?: Function, token?: string, mcp?: { tools: Array<object>, serverInfo?: object } }} options
 */
export function createRequestHandler({ service, log = () => {}, token, mcp = null } = {}) {
  /** 帧缓存：key = `${ctx}/${tab}`。seq 语义已由契约固定为「内容版本号，内容变化才递增」。 */
  const frames = new Map();

  /**
   * MCP-over-HTTP 的客户端会话：与 REST 面共用同一个 service，但**单独钉一个默认 ctx**，
   * 这样省略 ctx 的 MCP 调用不会漂到「最近活跃上下文」上（那正是外部复测踩的坑）。
   * 注：HTTP 面没有天然的会话标识（同一 token），所以这里按「本服务进程」共享一个默认 ctx。
   */
  const mcpSession = mcp ? createClientSession({ service, clientId: 'http#mcp', log }) : null;

  const rememberFrame = (key, frame) => {
    frames.delete(key);
    frames.set(key, frame);
    while (frames.size > FRAME_CACHE_LIMIT) frames.delete(frames.keys().next().value);
  };

  return async function handleRequest(req, res) {
    // ── 闸 1：非回环来源一律 403（这是能给「完全操控浏览器」的入口，不能给远端）──
    if (!isLoopbackAddress(req.socket?.remoteAddress ?? '')) {
      sendError(res, 'BROWSER_FORBIDDEN', '只接受本机（回环）来源的请求');
      return;
    }

    let url;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      sendError(res, 'BROWSER_ROUTE_NOT_FOUND', '无法解析的请求路径');
      return;
    }
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = (req.method ?? 'GET').toUpperCase();

    // ── /health 是唯一免 token 的路由（存活探针要能不问凭据）──
    if (path === '/api/v1/health') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendError(res, 'BROWSER_METHOD_NOT_ALLOWED', '该方法不支持：/api/v1/health 只接受 GET');
        return;
      }
      handleHealth(req, res);
      return;
    }

    // ── 闸 2：认证 ──
    if (!(await passAuthGate(req, res, { service, token }))) return;

    // ── 闸 3：找路由 → 取参数 → 方法判定 → 分派 ──
    const route = ROUTES.find((candidate) => candidate.pattern.test(path));
    if (!route) {
      sendError(res, 'BROWSER_ROUTE_NOT_FOUND', `未知路由：${ROUTE_HINT}`);
      return;
    }
    const params = extractParams(route, path, res);
    if (params === null) return;
    if (!route.methods.includes(method)) {
      sendError(res, 'BROWSER_METHOD_NOT_ALLOWED', `该方法不支持：${path} 只接受 ${route.methods.join('/')}`);
      return;
    }

    try {
      await route.handler(req, res, { service, log, method, url, params, frames, rememberFrame, mcp, mcpSession });
    } catch (error) {
      sendFromThrown(res, error, log);
    }
  };
}

/**
 * 起一个 HTTP 服务：默认只绑回环（非回环来源连不上，且处理器还会再验一次来源）。
 *
 * @returns {Promise<{ server: import('node:http').Server, port: number, close: () => Promise<void> }>}
 */
export async function startHttpServer({ service, log = () => {}, token, mcp = null, host = '127.0.0.1', port = 0 } = {}) {
  const handler = createRequestHandler({ service, log, token, mcp });
  const server = createServer((req, res) => {
    handler(req, res).catch((error) => {
      log(`http: 处理器未捕获异常：${error?.message ?? error}`);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: { code: 'BROWSER_INTERNAL', message: '服务内部错误' } });
      else res.end();
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  return {
    server,
    port: address && typeof address === 'object' ? address.port : port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
