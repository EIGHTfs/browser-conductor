/**
 * 页面层运行时助手：统一处理「解析 ctxRef → 跑脚本 / 判 URL 合法 / 卡死恢复」。
 *
 * 放在单独文件是为了让每个 page 方法都保持短小（审计的单函数长度阈值 50 行），
 * 同时把「怎么判页面卡死」这类判断集中在一处，不在十几个方法里各写一遍。
 */
import { BrowserError, ERROR_CODES } from '../errors.mjs';
import { clipSafely } from '../../shared/text-truncate.mjs';

/** 导航只允许 http(s)：其它 scheme（file/javascript/data）一律拒绝。 */
export function assertNavigable(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new BrowserError(ERROR_CODES.NAV_BLOCKED, `不是合法的 URL：${clipSafely(String(url), 120)}`, {
      hint: '只接受 http:// 或 https:// 开头的地址',
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BrowserError(ERROR_CODES.NAV_BLOCKED, `只允许 http/https，收到 ${parsed.protocol}`, {
      hint: '本机文件或内联数据不走浏览器导航',
    });
  }
  return parsed;
}

/**
 * 在页面里跑一段注入脚本（脚本体用 arguments[0] 取参数）。
 * @param {{driver: object}} deps
 * @param {object} page
 * @param {string} script
 * @param {object} [arg]
 * @param {number} [timeoutMs]
 */
export function runScript(deps, page, script, arg = {}, timeoutMs = 30_000) {
  return deps.driver.evaluate(page, { script, args: [arg], timeoutMs });
}

/** 400ms 短探针：页面线程被占死时连 '1' 都算不出来。 */
export async function pageResponsive(page, deps) {
  try {
    const value = await deps.driver.evaluate(page, { script: 'return 1 + 0;', timeoutMs: 400 });
    return value === 1;
  } catch {
    return false;
  }
}

/**
 * 卡死恢复：先短探针确认（不误伤普通慢请求），确认卡死才重建该标签并回原 URL。
 * 重建后抛 BROWSER_PAGE_WEDGED（提示调用方可以重试），同一会话本身继续可用。
 */
export async function recoverWedgedPage(sessions, ctxRef, deps) {
  const ref = await sessions.resolveRef(ctxRef);
  if (await pageResponsive(ref.page, deps)) return false;
  let url = 'about:blank';
  try {
    url = ref.page.url() || 'about:blank';
  } catch {
    /* 页面对象可能已经不可用 */
  }
  await sessions.tabs.close(ref.ctx, ref.tabId).catch(() => {});
  const opened = await sessions.tabs.open(ref.ctx);
  const fresh = await sessions.resolveRef({ ctx: ref.ctx, tab: opened.tab });
  if (url !== 'about:blank') await deps.driver.goto(fresh.page, url, { timeoutMs: 30_000 }).catch(() => {});
  throw new BrowserError(ERROR_CODES.PAGE_WEDGED, '页面线程被占死，已重建该标签并回到原地址', {
    hint: '重试刚才的操作；若反复出现，检查页面里是否有死循环',
  });
}

/** 统一把「未知标签/上下文」以外的异常带上定位信息。 */
export function wrapOperation(error, message) {
  if (error instanceof BrowserError) return error;
  return new BrowserError(ERROR_CODES.INTERNAL, `${message}：${error instanceof Error ? error.message.split('\n')[0] : String(error)}`, { cause: error });
}
