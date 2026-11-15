/**
 * 结果收敛层：把能力层抛出的 BrowserError 折成 `{ ok:false, error }`，工具层与协议层都不向上抛。
 *
 * 为什么单独一层：内部契约 §3 要求「全链路统一错误形状」，而工具壳有 16 个、协议壳有 2 个，
 * 若每处各写一遍 try/catch，错误码与路径脱敏迟早会分叉。收敛只在这里做一次。
 *
 * 错误码来源：docs/contract-proposal.md §1.2 / docs/internal-api.md §3（共 20 个，已全部定名）。
 * 契约外的码一律折成 BROWSER_INTERNAL——擅自透传自造码会让调用方的分支判断静默失效。
 */

/** 契约 §1.2 的稳定错误码集合（20 个）；只认这些，其它一律视为未分类错误。 */
export const KNOWN_ERROR_CODES = new Set([
  'BROWSER_DAEMON_DOWN',
  'BROWSER_CONTEXT_UNKNOWN',
  'BROWSER_TAB_UNKNOWN',
  'BROWSER_TAB_LIMIT',
  'BROWSER_TARGET_INVALID',
  'BROWSER_TARGET_NOT_FOUND',
  'BROWSER_NAV_BLOCKED',
  'BROWSER_NAV_FAILED',
  'BROWSER_TIMEOUT',
  'BROWSER_PAGE_WEDGED',
  'BROWSER_EVAL_FAILED',
  'BROWSER_SAVE_BLOCKED',
  'BROWSER_SCREENSHOT_FAILED',
  'BROWSER_DOWNLOAD_FAILED',
  'BROWSER_CHALLENGE_BLOCKED',
  // 协议层专用（只在 HTTP 面出现，但同样属于对外稳定码）。
  'BROWSER_ROUTE_NOT_FOUND', // 404 路由不存在
  'BROWSER_INTERNAL', // 兜底 500
  'BROWSER_UNAUTHORIZED', // 401 缺凭据/token 错
  'BROWSER_FORBIDDEN', // 403 非回环来源
  'BROWSER_METHOD_NOT_ALLOWED', // 405 路由在但方法不对
]);

/**
 * 未分类错误的兜底码。
 * 取 BROWSER_INTERNAL 而不是复用某个语义相近的既有码：把未知故障报成「导航失败」之类会让
 * 调用方按错误码分支时走错路，比一个诚实的兜底码更危险。
 */
const FALLBACK_CODE = 'BROWSER_INTERNAL';

/** 兜底码附带的人话提示：调用方拿不到可用线索时，至少知道下一步该做什么。 */
const FALLBACK_HINT = '这是未分类错误，请用 browser_observe{action:"logs",kind:"ops"} 读操作日志定位';

/**
 * 绝对路径脱敏：错误信息里不得出现本机路径（内部契约 §3、redesign 二·六硬约束 3）。
 * 保留 `/api/...` 这类对外路由与 http(s) URL，避免把有用线索一起抹掉。
 */
const PROTECTED = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`,;)]+|\/api\/[A-Za-z0-9_./-]+/gi;
const PLACEHOLDER = /\u0000(\d+)\u0000/g;
/** 至少两级、以盘符或斜杠开头的路径片段，例如 /srv/app/x、C:\a\b。 */
const ABS_PATH_LIKE = /(?:[A-Za-z]:[\\/]|\/)[\w.@%+-]+(?:[\\/][\w.@%+-]+)*/g;

export function sanitizeText(value) {
  const text = String(value ?? '');
  const kept = [];
  const masked = text.replace(PROTECTED, (hit) => {
    kept.push(hit);
    return `\u0000${kept.length - 1}\u0000`;
  });
  return masked
    .replace(ABS_PATH_LIKE, '<path>')
    .replace(PLACEHOLDER, (_, index) => kept[Number(index)] ?? '');
}

/** `service.page.a11y is not a function` → `page.a11y`（用于报出到底缺哪个能力）。 */
function missingMethodName(error) {
  if (!(error instanceof TypeError)) return null;
  const found = /([\w$]+(?:\.[\w$]+)+) is not a function/.exec(String(error.message ?? ''));
  return found ? found[1].replace(/^service\./, '') : null;
}

/**
 * 任意异常 → 统一错误对象。绝不重新抛出。
 * @param {unknown} error 能力层抛出的异常（通常带 code）
 * @param {{ fallbackCode?: string, hint?: string }} [options]
 */
export function toErrorPayload(error, options = {}) {
  const rawCode = typeof error?.code === 'string' ? error.code : '';
  const code = KNOWN_ERROR_CODES.has(rawCode) ? rawCode : options.fallbackCode ?? FALLBACK_CODE;
  const missing = missingMethodName(error);
  const message = sanitizeText(
    missing
      ? `能力层未提供 ${missing}（见 docs/internal-api.md §2），该工具暂不可用`
      : error?.message ?? (error === undefined || error === null ? '未知错误' : String(error)),
  );
  const hint = sanitizeText(
    missing
      ? '这是能力层缺口，不是调用参数问题；请把该工具先当不可用，或换等价工具'
      : error?.hint ?? options.hint ?? (code === FALLBACK_CODE ? FALLBACK_HINT : ''),
  );
  return { ok: false, error: { code, message, ...(hint ? { hint } : {}) } };
}

/** 成功结果：所有工具都带 ok，负载原样铺开（契约 §1.2）。 */
export function ok(payload = {}) {
  return { ok: true, ...payload };
}

/** 失败结果（给工具内部主动报错用，比如参数组合不合法）。 */
export function fail(code, message, hint = '') {
  return {
    ok: false,
    error: { code: KNOWN_ERROR_CODES.has(code) ? code : FALLBACK_CODE, message: sanitizeText(message), ...(hint ? { hint: sanitizeText(hint) } : {}) },
  };
}

/**
 * 包住一次工具执行：异常收敛成错误对象，成功则原样返回。
 * 这是「工具层不得向上抛异常」的唯一执行点（buildToolTable 与 MCP tools/call 都走它）。
 */
export async function converge(work) {
  try {
    return await work();
  } catch (error) {
    return toErrorPayload(error);
  }
}

/** 结果是否是失败态（协议层据此决定 isError / HTTP 状态码）。 */
export function isFailure(result) {
  return Boolean(result) && result.ok === false;
}
