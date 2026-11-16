/**
 * 页面能力门面：把 driver 原语与各子模块组合成契约规定的 13 个方法
 * （docs/internal-api.md §2.2）。签名统一 `page.<op>(ctxRef, params)`，
 * ctxRef = { ctx?, tab? }，省略时用最近活跃上下文/活动标签（解析逻辑在 session 层）。
 */
import { BrowserError, ERROR_CODES } from '../errors.mjs';
import { downloadOp, screenshotOp } from './capture.mjs';
import { a11yOp, challengeOp, snapshotOp } from './inspect.mjs';
import { clickOp, inputOp, setValueOp, typeOp } from './interact.mjs';
import { navigateOp, waitOp } from './navigate.mjs';
import { readOp } from './read.mjs';
import { recoverWedgedPage, withDeadline, wrapOperation } from './runtime.mjs';
import { clampViewport } from '../session/viewport.mjs';

/** 统一「解析 ctxRef → 执行 → 错误归类」，避免 13 个方法各写一遍 try/catch。 */
function makeWithRef(sessions) {
  return async (ctxRef, run) => {
    const ref = await sessions.resolveRef(ctxRef ?? {});
    try {
      return await run(ref);
    } catch (error) {
      throw wrapOperation(error, '页面操作失败');
    }
  };
}

/** 13 个方法的分派表：每个都是一行，能力实现在同名子模块里。 */
function makeOperations(deps, withRef) {
  return {
    navigate: (ctxRef, params) => withRef(ctxRef, (ref) => navigateOp(deps, ref, params)),
    snapshot: (ctxRef, params) => withRef(ctxRef, (ref) => snapshotOp(deps, ref, params)),
    a11y: (ctxRef, params) => withRef(ctxRef, (ref) => a11yOp(deps, ref, params)),
    read: (ctxRef, params) => withRef(ctxRef, (ref) => readOp(deps, ref, params)),
    click: (ctxRef, params) => withRef(ctxRef, (ref) => clickOp(ref, params)),
    type: (ctxRef, params) => withRef(ctxRef, (ref) => typeOp(ref, params)),
    setValue: (ctxRef, params) => withRef(ctxRef, (ref) => setValueOp(ref, params)),
    wait: (ctxRef, params) => withRef(ctxRef, (ref) => waitOp(deps, ref, params)),
    challenge: (ctxRef) => withRef(ctxRef, (ref) => challengeOp(deps, ref)),
    input: (ctxRef, params) => withRef(ctxRef, (ref) => inputOp(ref, params)),
    screenshot: (ctxRef, params) => withRef(ctxRef, (ref) => screenshotOp(deps, ref, params)),
    download: (ctxRef, params) => withRef(ctxRef, (ref) => downloadOp(deps, ref, params)),
  };
}

/**
 * 页面内求值：超时先短探针确认是否卡死，确认才重建标签（不误伤普通慢请求）。
 *
 * 方法名是 `evaluate`（契约 §2.2）：`eval` 既是 JS 危险函数名，也容易被安全审计误判；
 * 工具名仍是 browser_eval，只是 service 方法改名。
 */
function makeEvaluateOp({ sessions, driver, deps }) {
  return async function evaluateOp(ctxRef, params = {}) {
    const ref = await sessions.resolveRef(ctxRef ?? {});
    const timeoutMs = params.timeoutMs ?? 30_000;
    try {
      // 外层 deadline：页面真被占死时连 newCDPSession 都会挂住，内部 timeout 根本等不到
      const raced = await withDeadline(
        driver.evaluate(ref.page, {
          script: params.script,
          args: Array.isArray(params.args) ? params.args : [],
          timeoutMs,
        }),
        timeoutMs + 2_000,
        'evaluate',
      );
      if (raced && raced.__deadlineHit) {
        throw new BrowserError(ERROR_CODES.TIMEOUT, `页面内求值超时（${timeoutMs}ms）`);
      }
      return { value: raced };
    } catch (error) {
      if (error instanceof BrowserError && error.code === ERROR_CODES.TIMEOUT) {
        await recoverWedgedPage(sessions, { ctx: ref.ctx, tab: ref.tabId }, deps);
      }
      throw error instanceof BrowserError ? error : wrapOperation(error, '页面内求值失败');
    }
  };
}

/**
 * 动态改分辨率（契约：`browser_status{action:'setViewport'}`）：立刻作用于活动页 + 写回配置
 * （新上下文沿用）+ 越界夹取。放在 page 域是因为它是"对页面生效"的能力。
 */
function makeSetViewport({ sessions, config }) {
  return async function setViewport(ctxRef = {}, params = {}) {
    const clamped = clampViewport({ width: params.width, height: params.height });
    const ref = await sessions.resolveRef(ctxRef ?? {});
    if (typeof ref.page.setViewportSize === 'function') {
      await ref.page.setViewportSize({ width: clamped.width, height: clamped.height });
    }
    // 写回共享配置：下一个 sessions.open 的上下文就会用新尺寸
    config.viewportWidth = clamped.width;
    config.viewportHeight = clamped.height;
    // dpr / screen 一次求值同时取回（页面被占死时拿不到就给安全默认值，不因此让改分辨率失败）
    const metrics = await withDeadline(
      ref.page.evaluate(() => ({
        dpr: Number(window.devicePixelRatio) || 1,
        screen: { width: Number(window.screen?.width) || window.innerWidth, height: Number(window.screen?.height) || window.innerHeight },
      })),
      3_000,
      'viewport-metrics',
    ).catch(() => null);
    return {
      viewport: { width: clamped.width, height: clamped.height },
      // requested 保留调用方原始值：只有 clamped 布尔看不出"被夹了多少"
      requested: { width: Math.round(Number(params.width)), height: Math.round(Number(params.height)) },
      clamped: clamped.clamped,
      dpr: metrics && !metrics.__deadlineHit && Number.isFinite(metrics.dpr) ? metrics.dpr : 1,
      screen: metrics && !metrics.__deadlineHit && metrics.screen ? metrics.screen : { width: clamped.width, height: clamped.height },
    };
  };
}

/**
 * @param {{sessions: object, driver: object, config: object, log?: Function}} options
 */
export function createPageApi({ sessions, driver, config, log = () => {} }) {
  const deps = { driver, sessions, config, log };
  const withRef = makeWithRef(sessions);
  return {
    ...makeOperations(deps, withRef),
    evaluate: makeEvaluateOp({ sessions, driver, deps }),
    setViewport: makeSetViewport({ sessions, config }),
  };
}
