/**
 * 能力层返回值的窄化与脱敏。
 *
 * 为什么需要这一层：`docs/internal-api.md §2` 只规定了方法名与参数，**没规定返回结构**
 * （sessions.open / tabs.open / sessions.list / daemon.status 到底回什么）。工具层不能靠猜字段名，
 * 否则 core 一改字段，16 个壳全静默变成 undefined。策略：
 *   1) 只在一处窄化（就是这里），工具壳不散落 `??` 兜底；
 *   2) 每个窄化函数都写明「认哪些字段名」，core 定死后删掉多余分支即可（单点改动）；
 *   3) 认不出来就返回 null，让调用方明确报错，而不是给个假 id。
 */

/** 元素定位对象：契约 §1.3 的 `target = { by, value, index? }`。 */
export function normalizeTarget(target) {
  if (!target || typeof target !== 'object') return null;
  const by = typeof target.by === 'string' ? target.by : 'css';
  const value = typeof target.value === 'string' ? target.value : '';
  if (!value) return null;
  const index = Number.isFinite(Number(target.index)) ? Math.max(0, Math.floor(Number(target.index))) : 0;
  return { by, value, index };
}

/**
 * 取出 ctxRef：只带**真正给了**的 ctx/tab。
 * 省略语义（「最近活跃上下文」「活动标签」）由能力层解析（internal-api §2.1），工具层不重复实现。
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

/** 上下文 id：认 ctx / contextId / id 三种写法。 */
export function pickCtxId(result) {
  const found = result?.ctx ?? result?.contextId ?? result?.id ?? null;
  return typeof found === 'string' && found ? found : null;
}

/** 标签 id：认 tab / tabId / activeTab 三种写法。 */
export function pickTabId(result) {
  const found = result?.tab ?? result?.tabId ?? result?.activeTab ?? null;
  return typeof found === 'string' && found ? found : null;
}

/** 单个上下文摘要：`{ ctx, tabs, activeTab }`（契约 §2.1「各自标签数与活动标签」）。 */
export function summarizeContext(result) {
  const ctx = pickCtxId(result);
  const tabs = Array.isArray(result?.tabs) ? result.tabs : [];
  const active = pickTabId(result) ?? pickTabId(tabs.find((item) => item?.active === true)) ?? pickTabId(tabs[0]);
  return { ctx, tabs: tabs.length, activeTab: active };
}

/** 上下文清单摘要；非数组输入一律当空表（能力层未就绪时不能让 status 崩掉）。 */
export function summarizeContexts(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => summarizeContext(item)).filter((item) => item.ctx !== null);
}

/** 只留目录名：HTTP 面的硬约束（redesign 二·六 3）——不回绝对路径。 */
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
 * 为什么要递归：/state 的负载是能力层给的原样数据，谁也不知道哪个字段里藏着路径
 * （参考实现里 cdpUrl、downloadDir 都带本机路径）。硬约束是「不泄漏」，所以按值清，而不是按字段名清。
 */
export function stripPathsDeep(value, depth = 0) {
  if (depth > 6) return null; // 防御：异常深的负载不值得递归下去（也别把栈打穿）
  if (typeof value === 'string') {
    return value.replace(ABS_PATH, (hit) => basenameOnly(hit));
  }
  if (Array.isArray(value)) return value.map((item) => stripPathsDeep(item, depth + 1));
  if (value && typeof value === 'object') {
    const cleaned = {};
    for (const [key, item] of Object.entries(value)) cleaned[key] = stripPathsDeep(item, depth + 1);
    return cleaned;
  }
  return value;
}

/**
 * 截图结果归一：内联要 base64（MCP image content 只能吃 base64），落盘要 path/bytes。
 * 认 Buffer / Uint8Array / `{ data | buffer | base64 }` / `{ path, bytes }` 四种形态。
 */
export function normalizeScreenshot(raw, { format = 'png', savePath = '' } = {}) {
  const mimeType = format === 'jpeg' ? 'image/jpeg' : 'image/png';

  if (raw instanceof Uint8Array) {
    const bytes = Buffer.from(raw);
    return { bytes: bytes.length, mimeType, data: bytes.toString('base64') };
  }
  if (raw && typeof raw === 'object') {
    const bytes = Number(raw.bytes ?? raw.size ?? 0);
    if (raw.path || savePath) {
      return { path: raw.path ?? savePath, bytes: bytes || 0, mimeType };
    }
    const base64 = typeof raw.data === 'string' ? raw.data : typeof raw.base64 === 'string' ? raw.base64 : '';
    if (base64) return { data: base64, mimeType: raw.mimeType ?? mimeType, bytes: bytes || Buffer.from(base64, 'base64').length };
    if (raw.buffer instanceof Uint8Array) {
      const buf = Buffer.from(raw.buffer);
      return { data: buf.toString('base64'), mimeType: raw.mimeType ?? mimeType, bytes: buf.length };
    }
    const { width, height } = raw;
    return { data: '', mimeType, bytes: 0, ...(width ? { width } : {}), ...(height ? { height } : {}) };
  }
  return { data: '', mimeType, bytes: 0 };
}

/**
 * 取能力层方法，缺失时抛一个**带 code 的错误**（由 converge 折成 ok:false）。
 * 为什么显式检查：直接调用会得到 `xxx is not a function` 的 TypeError，
 * 消息里带不出「这是能力层缺口而不是参数问题」这层信息，排查时会被误判成调用方错。
 */
export function requireServiceMethod(service, path, hint = '') {
  const segments = path.split('.');
  let cursor = service;
  for (const segment of segments) {
    cursor = cursor?.[segment];
    if (typeof cursor !== 'function') break;
  }
  if (typeof cursor === 'function') return cursor.bind(segments.reduce((acc, key, index) => (index === segments.length - 1 ? acc : acc[key]), service));
  const error = new Error(`能力层未提供 ${path}（见 docs/internal-api.md §2）`);
  error.code = 'BROWSER_INTERNAL';
  error.hint = hint || '这是能力层缺口，不是调用参数问题；请把该工具先当不可用';
  throw error;
}
