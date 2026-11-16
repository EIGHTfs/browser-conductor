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
import { recoverWedgedPage, wrapOperation } from './runtime.mjs';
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
    try {
      const value = await driver.evaluate(ref.page, {
        script: params.script,
        args: Array.isArray(params.args) ? params.args : [],
        timeoutMs: params.timeoutMs ?? 30_000,
      });
      return { value };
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
    return { viewport: { width: clamped.width, height: clamped.height }, clamped: clamped.clamped };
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
