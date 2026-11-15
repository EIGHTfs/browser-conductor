/**
 * 全链路统一错误：能力层只抛 BrowserError（带稳定 code），由工具层/协议层收敛成
 * `{ ok:false, error:{ code, message, hint? } }`。工具层与协议层不得向上抛异常。
 *
 * 约束：message 只写人话原因，**不得带绝对路径**（内部路径只进日志）。
 * 错误码是稳定契约（见 docs/contract-proposal.md 1.2），新增码必须同步那份文档。
 */

/** 稳定错误码表：新增/改名都会破坏调用方分支判断，必须走契约变更。 */
export const ERROR_CODES = Object.freeze({
  DAEMON_DOWN: 'BROWSER_DAEMON_DOWN',
  CONTEXT_UNKNOWN: 'BROWSER_CONTEXT_UNKNOWN',
  TAB_UNKNOWN: 'BROWSER_TAB_UNKNOWN',
  TAB_LIMIT: 'BROWSER_TAB_LIMIT',
  TARGET_INVALID: 'BROWSER_TARGET_INVALID',
  TARGET_NOT_FOUND: 'BROWSER_TARGET_NOT_FOUND',
  NAV_BLOCKED: 'BROWSER_NAV_BLOCKED',
  NAV_FAILED: 'BROWSER_NAV_FAILED',
  TIMEOUT: 'BROWSER_TIMEOUT',
  PAGE_WEDGED: 'BROWSER_PAGE_WEDGED',
  EVAL_FAILED: 'BROWSER_EVAL_FAILED',
  SAVE_BLOCKED: 'BROWSER_SAVE_BLOCKED',
  SCREENSHOT_FAILED: 'BROWSER_SCREENSHOT_FAILED',
  DOWNLOAD_FAILED: 'BROWSER_DOWNLOAD_FAILED',
  CHALLENGE_BLOCKED: 'BROWSER_CHALLENGE_BLOCKED',
  // HTTP 路由不存在（404）；响应体不得包含任何内部路径
  ROUTE_NOT_FOUND: 'BROWSER_ROUTE_NOT_FOUND',
  // 认证/授权/方法不允许：三个语义必须分开，不许复用 404 或 500
  UNAUTHORIZED: 'BROWSER_UNAUTHORIZED',
  FORBIDDEN: 'BROWSER_FORBIDDEN',
  METHOD_NOT_ALLOWED: 'BROWSER_METHOD_NOT_ALLOWED',
  // 兜底 500：未归类但与浏览器能力无关的失败（如驱动缺失）
  INTERNAL: 'BROWSER_INTERNAL',
});

/** 能力层唯一允许抛出的错误类型。 */
export class BrowserError extends Error {
  /**
   * @param {string} code 稳定错误码（ERROR_CODES 之一）
   * @param {string} message 人话原因（不得含绝对路径）
   * @param {{ hint?: string, cause?: unknown, details?: unknown }} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'BrowserError';
    this.code = code;
    if (extra.hint) this.hint = extra.hint;
    // 现场信息（如定位失败时的 url / 可交互元素数 / 相近选择器）：给工具层透出用
    if (extra.context !== undefined) this.context = extra.context;
    if (extra.cause !== undefined) this.cause = extra.cause;
    if (extra.details !== undefined) this.details = extra.details;
  }

  /** 收敛成对外契约形状（工具层/协议层直接回给调用方）。 */
  toWire() {
    return {
      ok: false,
      error: {
        code: this.code,
        message: this.message,
        ...(this.hint ? { hint: this.hint } : {}),
      },
    };
  }
}

/** 把任意异常收敛成 BrowserError（已是的原样返回，保留原始 code）。 */
export function toBrowserError(error, fallbackCode = ERROR_CODES.INTERNAL) {
  if (error instanceof BrowserError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new BrowserError(fallbackCode, message || '未知错误', { cause: error });
}

/** 参数校验小工具：不合格直接抛 BROWSER_TARGET_INVALID（工具层不重复校验）。 */
export function invalidArgument(message, hint) {
  return new BrowserError(ERROR_CODES.TARGET_INVALID, message, hint ? { hint } : {});
}
