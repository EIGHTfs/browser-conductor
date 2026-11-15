/**
 * playwright 适配层：**本目录是本项目唯一允许 import playwright 的地方**。
 * 其它层（core/page、core/session、lib/tools、lib/mcp、lib/http）只拿这里返回的对象与
 * 原语，不许自己 import playwright。
 *
 * 八个原语（见 ./contract.mjs）：launchArgs / connect / newContext / newPage / goto /
 * evaluate / screenshot / close。页面能力的组合在 lib/core/page/。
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

/** CDP 错误对象 → 人话（evaluate 的异常细节比 playwright 抛的更有用）。 */
function describeException(details) {
  const text = details?.exception?.description ?? details?.exception?.value ?? details?.text;
  return typeof text === 'string' && text.length ? text.split('\n')[0] : '页面内求值失败';
}

export function createPlaywrightDriver({ log = () => {} } = {}) {
  let playwrightPromise = null;
  const api = () => {
    playwrightPromise ??= loadPlaywright();
    return playwrightPromise;
  };

  return {
    /** 原语 1：内核启动参数（委托 driver/launch.mjs，不碰 playwright）。 */
    launchArgs,

    /** 原语 2：连 CDP 端点。wsUrl 必须是代理改写后的地址（带 token）。 */
    async connect(wsUrl, { timeoutMs = 30_000 } = {}) {
      const { chromium } = await api();
      try {
        return await chromium.connectOverCDP(wsUrl, { timeout: timeoutMs });
      } catch (error) {
        throw mapError(error, ERROR_CODES.DAEMON_DOWN);
      }
    },

    /** 原语 3：新建隔离上下文（cookie/localStorage 互不可见）。 */
    async newContext(browser, { viewport } = {}) {
      try {
        return await browser.newContext({ viewport: viewport ?? undefined });
      } catch (error) {
        throw mapError(error, ERROR_CODES.INTERNAL);
      }
    },

    /** 原语 4：在上下文里开页。 */
    async newPage(context, url) {
      try {
        const page = await context.newPage();
        if (url) await page.goto(url, { waitUntil: 'domcontentloaded' });
        return page;
      } catch (error) {
        throw mapError(error, ERROR_CODES.NAV_FAILED);
      }
    },

    /** 原语 5：导航并等加载条件。 */
    async goto(page, url, { waitUntil = 'domcontentloaded', timeoutMs = 30_000 } = {}) {
      try {
        const response = await page.goto(url, { waitUntil, timeout: timeoutMs });
        return { status: response ? response.status() : null, url: page.url() };
      } catch (error) {
        throw mapError(error, ERROR_CODES.NAV_FAILED);
      }
    },

    /**
     * 原语 6：页面内求值。
     * 走 CDP Runtime.evaluate（原生求值通道，不做页面内 JS eval）：
     *  - 无 args：直接 evaluate 表达式/语句（语句取完成值）；
     *  - 有 args：Runtime.callFunctionOn，把 args 按值传进去，脚本里用 `arguments[n]`。
     * 超时先发 Runtime.terminateExecution，再把 BROWSER_TIMEOUT 抛给上层。
     */
    async evaluate(page, { script, args = [], timeoutMs = 30_000 } = {}) {
      if (typeof script !== 'string' || script.length === 0) {
        throw new BrowserError(ERROR_CODES.TARGET_INVALID, 'script 不能为空');
      }
      return withCdpSession(page, async (session) => {
        const hasArgs = Array.isArray(args) && args.length > 0;
        const send = hasArgs
          ? session.send('Runtime.callFunctionOn', {
            functionDeclaration: `function () {${script}\n}`,
            executionContextId: undefined,
            arguments: args.map((value) => ({ value })),
            returnByValue: true,
            awaitPromise: true,
            objectGroup: 'mcp-browser',
          })
          : session.send('Runtime.evaluate', {
            expression: script,
            returnByValue: true,
            awaitPromise: true,
            timeout: timeoutMs,
            objectGroup: 'mcp-browser',
          });
        let result;
        try {
          result = await send;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/timeout/i.test(message)) {
            await session.send('Runtime.terminateExecution').catch(() => {});
            throw new BrowserError(ERROR_CODES.TIMEOUT, `页面内求值超时（${timeoutMs}ms）`, { cause: error });
          }
          throw mapError(error, ERROR_CODES.EVAL_FAILED);
        } finally {
          await session.send('Runtime.releaseObjectGroup', { objectGroup: 'mcp-browser' }).catch(() => {});
        }
        if (result.exceptionDetails) {
          throw new BrowserError(ERROR_CODES.EVAL_FAILED, describeException(result.exceptionDetails));
        }
        const remote = result.result ?? {};
        if ('unserializableValue' in remote) return remote.unserializableValue;
        return remote.value;
      });
    },

    /**
     * 原语 7：截图。等比缩小走 CDP clip.scale（不引图像库）：
     * 只给 maxWidth/maxHeight 时按较小的那个比例缩，fullPage 时用整页尺寸作为裁剪区。
     */
    async screenshot(page, { format = 'png', fullPage = false, maxWidth, maxHeight } = {}) {
      return withCdpSession(page, async (session) => {
        const metrics = await session.send('Page.getLayoutMetrics').catch(() => null);
        const contentSize = metrics?.cssContentSize ?? metrics?.contentSize ?? null;
        const viewportSize = page.viewportSize() ?? { width: 1280, height: 720 };
        const size = fullPage && contentSize
          ? { width: contentSize.width, height: contentSize.height }
          : viewportSize;
        const ratioW = maxWidth && size.width > maxWidth ? maxWidth / size.width : 1;
        const ratioH = maxHeight && size.height > maxHeight ? maxHeight / size.height : 1;
        const scale = Math.min(ratioW, ratioH, 1);
        const clip = { x: 0, y: 0, width: size.width, height: size.height, scale };
        const shot = await session.send('Page.captureScreenshot', {
          format: format === 'jpeg' ? 'jpeg' : 'png',
          ...(fullPage || scale < 1 ? { clip } : {}),
          ...(fullPage ? { captureBeyondViewport: true } : {}),
        });
        return { buffer: Buffer.from(shot.data, 'base64'), mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png' };
      }).catch((error) => {
        throw mapError(error, ERROR_CODES.SCREENSHOT_FAILED);
      });
    },

    /**
     * 原语 8：断开连接。**不杀内核**——内核归守护进程管，这里只放掉 CDP 连接，
     * 否则「无会话时主动断开」会变成「一断开就把浏览器关了」。
     */
    async close(browser) {
      if (!browser) return;
      try {
        await browser.close();
      } catch (error) {
        log(`driver close: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
