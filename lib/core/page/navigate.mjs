/**
 * 导航与等待：browser_navigate（goto/back/forward/refresh/scroll）与 browser_wait。
 *
 * navigate 用 action 分派（契约 §2.2），不再有单独的 goto 入口；
 * scroll 保留 deltaX/deltaY、to、selector 三种形态（旧实现的行为不变）。
 */
import { BrowserError, ERROR_CODES } from '../errors.mjs';
import { SCROLL_SCRIPT } from './scripts.mjs';
import { assertNavigable, runScript } from './runtime.mjs';

const DEFAULT_TIMEOUT_MS = 30_000;

/** 给调用方的当前页快照（action 完成后统一回报这几个字段）。 */
async function describe(page) {
  let title = '';
  try {
    title = await page.title();
  } catch {
    /* 页面可能正在导航：标题拿不到不算失败 */
  }
  return { url: page.url(), title };
}

async function gotoOp(deps, page, params) {
  if (!params.url) throw new BrowserError(ERROR_CODES.NAV_BLOCKED, 'action=goto 需要 url');
  assertNavigable(params.url);
  const result = await deps.driver.goto(page, params.url, {
    waitUntil: params.waitUntil ?? 'domcontentloaded',
    timeoutMs: params.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  return { ...(await describe(page)), status: result.status };
}

async function historyOp(page, params, action) {
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const waitUntil = params.waitUntil ?? 'domcontentloaded';
  if (action === 'back') await page.goBack({ waitUntil, timeout: timeoutMs });
  else if (action === 'forward') await page.goForward({ waitUntil, timeout: timeoutMs });
  else await page.reload({ waitUntil, timeout: timeoutMs });
  return describe(page);
}

/**
 * @param {{driver: object}} deps
 * @param {{page: object}} ref
 * @param {object} params
 */
export async function navigateOp(deps, ref, params = {}) {
  const action = params.action ?? 'goto';
  const page = ref.page;
  try {
    if (action === 'goto') return { action, ...(await gotoOp(deps, page, params)) };
    if (action === 'scroll') {
      const result = await runScript(deps, page, SCROLL_SCRIPT, {
        deltaX: params.scroll?.deltaX ?? 0,
        deltaY: params.scroll?.deltaY ?? 0,
        to: params.scroll?.to ?? null,
        selector: params.scroll?.selector ?? null,
      });
      if (result?.ok === false) throw new BrowserError(ERROR_CODES.TARGET_NOT_FOUND, result.reason ?? '滚动失败');
      return { action, ...result, ...(await describe(page)) };
    }
    if (['back', 'forward', 'refresh'].includes(action)) return { action, ...(await historyOp(page, params, action)) };
    throw new BrowserError(ERROR_CODES.TARGET_INVALID, `不支持的 action=${JSON.stringify(action)}`, {
      hint: '可选 goto / back / forward / refresh / scroll',
    });
  } catch (error) {
    if (error instanceof BrowserError) throw error;
    const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
    throw new BrowserError(ERROR_CODES.NAV_FAILED, message, { cause: error });
  }
}

/** 三个条件可同时给（全满足才返回）；都不给等价 loaded:true。 */
export async function waitOp(deps, ref, params = {}) {
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const page = ref.page;
  const wanted = [];
  if (params.url) wanted.push(`url~${params.url}`);
  if (params.selector) wanted.push(`selector=${params.selector}`);
  if (params.loaded || wanted.length === 0) wanted.push('loaded');

  const satisfied = async () => {
    if (params.url) {
      const current = page.url();
      if (!(current === params.url || current.startsWith(params.url))) return false;
    }
    if (params.selector) {
      if (await page.locator(params.selector).count() === 0) return false;
    }
    if (params.loaded || (!params.url && !params.selector)) {
      const state = await page.evaluate(() => document.readyState).catch(() => null);
      if (state !== 'complete') return false;
    }
    return true;
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await satisfied()) return { ready: true, reason: 'all-conditions-met', url: page.url() };
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 100);
      timer.unref?.();
    });
  }
  return { ready: false, reason: `未满足：${wanted.join(', ')}`, url: page.url() };
}
