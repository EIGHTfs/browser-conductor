/**
 * playwright 适配层：**本目录是本项目唯一允许 import playwright 的地方**。
 * 其它层（core/page、core/session、lib/tools、lib/mcp、lib/http）只拿这里返回的对象与
 * 原语，不许自己 import playwright。
 *
 * 八个原语（见 ./contract.mjs）：launchArgs / connect / newContext / newPage / goto /
 * evaluate / screenshot / close。页面能力的组合在 lib/core/page/。
 *
 * 每个原语都是独立函数（不在工厂里堆一个大对象），换 CDP 客户端时逐个替换即可。
 */
import { BrowserError, ERROR_CODES } from '../errors.mjs';
import { launchArgs } from './launch.mjs';

/** 先试 playwright-core（体积小、够用），装的是完整包时退回 playwright。 */
async function loadPlaywright() {
  for (const name of ['playwright-core', 'playwright']) {
    try {
      return await import(name);
    } catch {
      /* 试下一个；两个都没有时给安装建议 */
    }
  }
  throw new BrowserError(ERROR_CODES.INTERNAL, '驱动不可用：缺少 playwright-core', {
    hint: '在包目录里执行 npm i playwright-core（或安装 playwright），然后重试',
  });
}

/**
 * 懒加载 + 缓存：没装驱动时只有真正用浏览器才会报错，CLI/守护进程不受影响。
 *
 * **失败不缓存**：早期实现是 `pending ??= loadPlaywright()`，一旦加载失败就把 rejected Promise
 *   永久缓存下来 —— 之后就算依赖补齐（换 wrapper、装好 playwright-core），这个进程仍会一直
 *   报「缺少 playwright-core」，只能重启宿主才能恢复。实测踩过：daemon 层已修好（CDP 就绪），
 *   工具调用仍恒报驱动缺失，根源就在这里。
 *   现在成功后缓存（避免每次 import 开销），失败则清空，下次调用重新尝试。
 */
export function makeApiLoader(loader = loadPlaywright) {
  let cached = null;
  return () => {
    if (!cached) {
      cached = loader().catch((error) => {
        cached = null;            // 失败不缓存：下次调用重新探测依赖
        throw error;
      });
    }
    return cached;
  };
}

/** 把 playwright 的异常文本收敛成契约错误码，不把内部栈丢给调用方。 */
function mapError(error, fallbackCode) {
  if (error instanceof BrowserError) return error;
  const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
  const timeout = /timeout|exceeded|Timeout \d+ms/i.test(message);
  return new BrowserError(timeout ? ERROR_CODES.TIMEOUT : fallbackCode, message, { cause: error });
}

/** CDP 会话必须显式 detach，否则每调一次就漏一条（redesign 第五节第 5 条）。 */
async function withCdpSession(page, run) {
  const session = await page.context().newCDPSession(page);
  try {
    return await run(session);
  } finally {
    await session.detach().catch(() => {});
  }
}

/** CDP 异常细节 → 人话（比 playwright 抛的更有用）。 */
function describeException(details) {
  const text = details?.exception?.description ?? details?.exception?.value ?? details?.text;
  return typeof text === 'string' && text.length ? text.split('\n')[0] : '页面内求值失败';
}

/**
 * Runtime.evaluate 的薄封装（表达式/语句取完成值由 CDP 自己处理）。
 *
 * 超时**自己掐表**：CDP 的 `timeout` 字段并不总是生效，超时常常表现为
 * `Protocol error (Runtime.evaluate): Internal error`，靠错误文案判断不可靠（实测过）。
 * 所以这里 race 一个定时器，超时后主动 `Runtime.terminateExecution` 再抛 BROWSER_TIMEOUT。
 */
async function sendEvaluate(session, expression, timeoutMs) {
  let timer = null;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new BrowserError(ERROR_CODES.TIMEOUT, `页面内求值超时（${timeoutMs}ms）`)), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      session.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        timeout: timeoutMs,
        objectGroup: 'mcp-browser',
      }),
      timeout,
    ]);
  } catch (error) {
    if (error instanceof BrowserError && error.code === ERROR_CODES.TIMEOUT) {
      await session.send('Runtime.terminateExecution').catch(() => {});
      throw error;
    }
    // 页面真抛错（含上面的 Internal error）也按超时处理：调用方关心的是"没算出来"
    const message = error instanceof Error ? error.message : String(error);
    if (/Internal error|terminated|timeout/i.test(message)) {
      await session.send('Runtime.terminateExecution').catch(() => {});
      throw new BrowserError(ERROR_CODES.TIMEOUT, `页面内求值失败（疑似卡死）：${message.split('\n')[0]}`, { cause: error });
    }
    throw mapError(error, ERROR_CODES.EVAL_FAILED);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 没有 args：先按表达式/语句直接求值（CDP 会给语句的完成值）。
 * 若脚本是 `return …` 这种**函数体写法**，直接求值会报 "Illegal return statement"，
 * 这时回退成 IIFE（`(function(){ <script> })()`）再求一次——契约允许「语句」，不能只支持表达式。
 */
async function evaluateExpression(session, script, timeoutMs) {
  // sendEvaluate 已负责超时与中断，这里只处理"函数体写法"的回退
  const first = await sendEvaluate(session, script, timeoutMs);
  // CDP 的语法错误不抛异常，而是放在 result.exceptionDetails 里；`return …` 这类函数体写法
  // 直接求值会报 Illegal return statement，这时回退成 IIFE 再求一次（契约允许"语句"）。
  if (first?.exceptionDetails && /Illegal return statement|SyntaxError/i.test(describeException(first.exceptionDetails))) {
    return sendEvaluate(session, `(function () {${script}\n})()`, timeoutMs);
  }
  return first;
}

/** 带超时的 callFunctionOn：CDP 的 callFunctionOn 没有 timeout 字段，只能自己掐表。 */
async function callFunctionWithTimeout(session, params, timeoutMs) {
  let timer = null;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new BrowserError(ERROR_CODES.TIMEOUT, `页面内求值超时（${timeoutMs}ms）`)), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([session.send('Runtime.callFunctionOn', params), timeout]);
  } catch (error) {
    if (error instanceof BrowserError && error.code === ERROR_CODES.TIMEOUT) {
      // 超时先中断页面执行，否则那段脚本还在跑，页面会一直是"卡死"状态
      await session.send('Runtime.terminateExecution').catch(() => {});
      throw error;
    }
    throw mapError(error, ERROR_CODES.EVAL_FAILED);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 有 args：Runtime.callFunctionOn，按值传参，脚本里用 arguments[n]。
 *
 * **CDP 硬要求**：callFunctionOn 必须给 objectId / executionContextId / uniqueContextId 之一，
 * 只给 functionDeclaration 会报 "Either objectId or executionContextId or uniqueContextId must
 * be specified"。这里先取 globalThis 的 objectId 当调用对象（语义最正：不拼字符串、不做 eval）。
 */
async function evaluateWithArgs(session, script, args, timeoutMs) {
  const global = await session.send('Runtime.evaluate', {
    expression: 'globalThis',
    objectGroup: 'mcp-browser',
  }).catch((error) => {
    throw mapError(error, ERROR_CODES.EVAL_FAILED);
  });
  const objectId = global?.result?.objectId;
  if (!objectId) {
    throw new BrowserError(ERROR_CODES.EVAL_FAILED, '拿不到页面全局对象句柄（页面可能已销毁）');
  }
  return callFunctionWithTimeout(session, {
    objectId,
    functionDeclaration: `function () {${script}\n}`,
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
    awaitPromise: true,
    objectGroup: 'mcp-browser',
  }, timeoutMs);
}

/** 统一解读 CDP 求值结果：异常走 EVAL_FAILED，unserializable（如 NaN）原样回。 */
function interpretResult(result) {
  if (result.exceptionDetails) {
    throw new BrowserError(ERROR_CODES.EVAL_FAILED, describeException(result.exceptionDetails));
  }
  const remote = result.result ?? {};
  if ('unserializableValue' in remote) return remote.unserializableValue;
  return remote.value;
}

/** 原语 2：连 CDP 端点。wsUrl 必须是代理改写后的地址（带 token）。 */
function makeConnect(api) {
  return async function connect(wsUrl, { timeoutMs = 30_000 } = {}) {
    const { chromium } = await api();
    try {
      return await chromium.connectOverCDP(wsUrl, { timeout: timeoutMs });
    } catch (error) {
      throw mapError(error, ERROR_CODES.DAEMON_DOWN);
    }
  };
}

/** 原语 3：新建隔离上下文（cookie/localStorage 互不可见）。 */
async function newContext(browser, { viewport } = {}) {
  try {
    return await browser.newContext({ viewport: viewport ?? undefined });
  } catch (error) {
    throw mapError(error, ERROR_CODES.INTERNAL);
  }
}

/** 原语 4：在上下文里开页（给了 url 就顺手导航一次）。 */
async function newPage(context, url) {
  try {
    const page = await context.newPage();
    if (url) await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  } catch (error) {
    throw mapError(error, ERROR_CODES.NAV_FAILED);
  }
}

/** 原语 5：导航并等加载条件。 */
async function goto(page, url, { waitUntil = 'domcontentloaded', timeoutMs = 30_000 } = {}) {
  try {
    const response = await page.goto(url, { waitUntil, timeout: timeoutMs });
    return { status: response ? response.status() : null, url: page.url() };
  } catch (error) {
    throw mapError(error, ERROR_CODES.NAV_FAILED);
  }
}

/** 原语 6：页面内求值（CDP 原生通道，不做页面内 JS eval）。 */
async function evaluate(page, { script, args = [], timeoutMs = 30_000 } = {}) {
  if (typeof script !== 'string' || script.length === 0) {
    throw new BrowserError(ERROR_CODES.TARGET_INVALID, 'script 不能为空');
  }
  return withCdpSession(page, async (session) => {
    const hasArgs = Array.isArray(args) && args.length > 0;
    const raw = hasArgs
      ? await evaluateWithArgs(session, script, args, timeoutMs)
      : await evaluateExpression(session, script, timeoutMs);
    await session.send('Runtime.releaseObjectGroup', { objectGroup: 'mcp-browser' }).catch(() => {});
    return interpretResult(raw);
  });
}

/** 原语 7：截图。等比缩小走 CDP clip.scale（不引图像库）。 */
async function screenshot(page, { format = 'png', fullPage = false, maxWidth, maxHeight, quality } = {}) {
  return withCdpSession(page, async (session) => {
    const metrics = await session.send('Page.getLayoutMetrics').catch(() => null);
    const contentSize = metrics?.cssContentSize ?? metrics?.contentSize ?? null;
    const viewportSize = page.viewportSize() ?? { width: 1280, height: 720 };
    const size = fullPage && contentSize ? { width: contentSize.width, height: contentSize.height } : viewportSize;
    const ratioW = maxWidth && size.width > maxWidth ? maxWidth / size.width : 1;
    const ratioH = maxHeight && size.height > maxHeight ? maxHeight / size.height : 1;
    const scale = Math.min(ratioW, ratioH, 1);
    const normalizedQuality = Number.isInteger(quality) ? Math.min(100, Math.max(1, quality)) : undefined;
    const shot = await session.send('Page.captureScreenshot', {
      format: format === 'jpeg' ? 'jpeg' : 'png',
      // quality 只对 jpeg/webp 有效；png 传了会被 CDP 忽略，这里显式不带
      ...(format === 'jpeg' && normalizedQuality ? { quality: normalizedQuality } : {}),
      ...(fullPage || scale < 1 ? { clip: { x: 0, y: 0, width: size.width, height: size.height, scale } } : {}),
      ...(fullPage ? { captureBeyondViewport: true } : {}),
    });
    return { buffer: Buffer.from(shot.data, 'base64'), mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png' };
  }).catch((error) => {
    throw mapError(error, ERROR_CODES.SCREENSHOT_FAILED);
  });
}

/** 原语 8：断开连接。**不杀内核**——内核归守护进程管，这里只放掉 CDP 连接。 */
function makeClose(log) {
  return async function close(browser) {
    if (!browser) return;
    try {
      await browser.close();
    } catch (error) {
      log(`driver close: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

/**
 * 原语 7b：按元素截图。走 Playwright 的 `locator.screenshot()` —— 它自己处理
 * 「元素必须可见 / 坐标含滚动 / 超出视口」这些细节，比手算 `clip` 更不会错。
 *
 * 不给 `maxWidth`/`maxHeight` 的等比缩小：`locator.screenshot` 没有 scale 参数，
 * 硬缩需要图像库（本项目不引依赖）。超大元素请调用方自己决定要不要缩。
 */
async function elementScreenshot(locator, { format = 'png', quality } = {}) {
  try {
    const normalizedQuality = Number.isInteger(quality) ? Math.min(100, Math.max(1, quality)) : undefined;
    const buffer = await locator.screenshot({
      type: format === 'jpeg' ? 'jpeg' : 'png',
      // quality 只对 jpeg 有效；png 传了会被忽略，这里显式不带
      ...(format === 'jpeg' && normalizedQuality ? { quality: normalizedQuality } : {}),
    });
    return { buffer, mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png' };
  } catch (error) {
    throw mapError(error, ERROR_CODES.SCREENSHOT_FAILED);
  }
}

export function createPlaywrightDriver({ log = () => {} } = {}) {
  const api = makeApiLoader();
  return {
    launchArgs,
    connect: makeConnect(api),
    newContext,
    newPage,
    goto,
    evaluate,
    screenshot,
    elementScreenshot,
    close: makeClose(log),
  };
}
