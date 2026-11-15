/**
 * 能力层返回值的规整与脱敏。
 *
 * 返回结构已在 `docs/internal-api.md §2.3` 定死（单字段名：ctx / tab / token / path …），
 * 所以这里**不做兼容窄化**——不去猜 `ctx|contextId|id`。认不出来就是能力层违约，
 * 让字段保持 undefined 比猜一个 id 更安全（猜错的表现是「点到了别的上下文」，极难排查）。
 */

/** 元素定位对象：契约 §1.3 的 `target = { by, value, index? }`。 */
export function normalizeTarget(target) {
  if (!target || typeof target !== 'object') return null;
  const by = typeof target.by === 'string' ? target.by : 'css';
  const targetValue = typeof target.value === 'string' ? target.value : '';
  if (!targetValue) return null;
  const index = Number.isFinite(Number(target.index)) ? Math.max(0, Math.floor(Number(target.index))) : 0;
  return { by, value: targetValue, index };
}

/**
 * 取出 ctxRef：只带**真正给了**的 ctx/tab。
 * 省略语义（「最近活跃上下文」「活动标签」）由能力层解析（§2.1），工具层不重复实现。
 */
export function ctxRefOf(args = {}) {
  const ref = {};
  if (typeof args.ctx === 'string' && args.ctx) ref.ctx = args.ctx;
  if (typeof args.tab === 'string' && args.tab) ref.tab = args.tab;
  return ref;
}

/** 把工具参数里除 ctx/tab 之外的字段原样交给能力层（§2.2：params 与对外参数同名同义）。 */
export function pageParams(args = {}) {
  const params = { ...args };
  delete params.ctx;
  delete params.tab;
  return params;
}

/** 上下文 id（§2.3：字段名固定为 ctx）。 */
export function pickCtxId(result) {
  return typeof result?.ctx === 'string' && result.ctx ? result.ctx : null;
}

/** 标签 id（§2.3：字段名固定为 tab）。 */
export function pickTabId(result) {
  return typeof result?.tab === 'string' && result.tab ? result.tab : null;
}

/**
 * 上下文清单摘要（契约 §2.1 要求 state 里给出「各自标签数与活动标签」）。
 * 输入形状见 §2.3：`[{ ctx, tabs, active }]`，其中 tabs 是**数量**而不是数组。
 */
export function summarizeContexts(contextList) {
  if (!Array.isArray(contextList)) return [];
  return contextList
    .filter((context) => typeof context?.ctx === 'string' && context.ctx)
    .map((context) => ({
      ctx: context.ctx,
      tabs: Number.isFinite(Number(context.tabs)) ? Number(context.tabs) : Array.isArray(context.tabs) ? context.tabs.length : 0,
      active: typeof context.active === 'string' ? context.active : null,
    }));
}

/** 只留目录名：HTTP 面硬约束（redesign 二·六 3）——不回绝对路径。 */
export function basenameOnly(value) {
  if (typeof value !== 'string' || !value) return '';
  const normalized = value.replace(/[\\/]+$/, '');
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  return index === -1 ? normalized : normalized.slice(index + 1);
}

/** 绝对路径片段（两级起），用于把字符串里的本机路径折成目录名。 */
const ABS_PATH = /(?:[A-Za-z]:[\\/]|\/)[\w.@%+-]+(?:[\\/][\w.@%+-]+)*/g;

/**
 * 深度脱敏：把对象里所有绝对路径换成末段名。
 * 为什么要递归：/state 与 status 的负载是能力层原样数据，不知道哪个字段会带路径
 * （参考实现里 cdpUrl、downloadDir 都带本机路径）。硬约束是「不泄漏」，按值清比按字段名清可靠。
 */
export function stripPathsDeep(value, depth = 0) {
  if (depth > 6) return null; // 防御：异常深的负载不值得递归（也别把栈打穿）
  if (typeof value === 'string') return value.replace(ABS_PATH, (hit) => basenameOnly(hit));
  if (Array.isArray(value)) return value.map((item) => stripPathsDeep(item, depth + 1));
  if (value && typeof value === 'object') {
    const cleaned = {};
    for (const [key, item] of Object.entries(value)) cleaned[key] = stripPathsDeep(item, depth + 1);
    return cleaned;
  }
  return value;
}

/**
 * 截图结果规整（§2.3 定死）：
 *   未给 savePath → { format, mimeType, width, height, data, bytes }
 *   给了 savePath → { format, mimeType, width, height, path, bytes }
 * 契约 §2.13 要求「拒绝覆盖已存在文件」，那条校验在能力层（只有它知道下载目录）——这里只整形。
 */
export function normalizeScreenshot(raw, { format = 'png', savePath = '' } = {}) {
  const shape = raw && typeof raw === 'object' ? raw : {};
  const resolvedFormat = shape.format === 'jpeg' || format === 'jpeg' ? 'jpeg' : 'png';
  const mimeType = typeof shape.mimeType === 'string' && shape.mimeType ? shape.mimeType : resolvedFormat === 'jpeg' ? 'image/jpeg' : 'image/png';
  const width = Number(shape.width ?? 0) || 0;
  const height = Number(shape.height ?? 0) || 0;
  const data = typeof shape.data === 'string' ? shape.data : '';
  const bytes = Number(shape.bytes ?? 0) || (data ? Buffer.from(data, 'base64').length : 0);
  const path = typeof shape.path === 'string' && shape.path ? shape.path : savePath;

  return path ? { format: resolvedFormat, mimeType, width, height, path, bytes } : { format: resolvedFormat, mimeType, width, height, data, bytes };
}

/**
 * 读生效配置的只读快照（internal-api §2.3 `service.config().snapshot()`）。
 *
 * 为什么单独包一层：协议层要的是「配置类字段」（maxTabs / downloadDir / 观测开关 / viewport），
 * 它们**不在** daemon.status() 里（§0.1 裁决：status 只放运行时状态）。
 * core 若还没提供 config()，这里返回 null，调用方据此降级——而不是自己编一份默认配置，
 * 那会让「配置没生效」表现为「配置就是这个值」，排查时完全看不出来。
 */
export function readConfigSnapshot(service) {
  try {
    const holder = service?.config;
    if (!holder) return null;
    // 契约两处写法不一致：§2 门面清单写 `config: { snapshot() }`（对象方法），
    // §2.3 写 `service.config().snapshot()`（先调用）。两种都认，避免因为一处笔误让 /state 整块字段变 null。
    const container = typeof holder === 'function' ? holder.call(service) : holder;
    const snapshot = typeof container?.snapshot === 'function' ? container.snapshot() : null;
    return snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? snapshot : null;
  } catch {
    return null;
  }
}

/**
 * 取能力层方法，缺失时抛**带 code 的错误**（由 converge 折成 ok:false）。
 * 为什么要显式检查：直接调用只会得到 `xxx is not a function` 的 TypeError，
 * 消息里带不出「这是能力层缺口而不是参数问题」，排查时会被误判成调用方传错参数。
 * 契约 §0 裁决：core 就绪前允许这样报 BROWSER_INTERNAL，但**不得造假数据**。
 */
export function requireServiceMethod(service, path, hint = '') {
  const segments = path.split('.');
  const owner = segments.slice(0, -1).reduce((acc, key) => (acc === undefined || acc === null ? acc : acc[key]), service);
  const method = owner?.[segments[segments.length - 1]];
  if (typeof method === 'function') return method.bind(owner);

  const error = new Error(`能力层未提供 ${path}（见 docs/internal-api.md §2）`);
  error.code = 'BROWSER_INTERNAL';
  error.hint = hint || '这是能力层缺口，不是调用参数问题；请把该工具先当不可用';
  throw error;
}
