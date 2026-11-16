/**
 * conductor：多步编排层。
 *
 * 定位：**只编排，不实现能力**。每一步都转发到现有域方法（`page.*` / `sessions.*` / `tabs.*`），
 * 编排层自己的职责只有四件：顺序、计时、失败策略、把已完成步骤一起返回。
 *
 * 为什么不做成"批量工具"或"又一次能力实现"：一旦在这里重写点击/导航逻辑，
 * 两套实现会各自漂移（单步能力修了 bug，编排路径没修），排查时最怕的就是"同一动作两种行为"。
 *
 * 记账：页面动作由 `page.*` 自己写 ops（带上 `index`），编排层只为自己直接调用的
 * `open` / `close` / `tabs.*` 补记一条——保证"每步一条、都带 index"。
 */
import { BrowserError, ERROR_CODES, toBrowserError } from '../errors.mjs';

/** 直接转发给 page 域的动作名 → 能力层方法名（对外兼容 eval 与 set_value 写法）。 */
const PAGE_ACTIONS = new Map([
  ['navigate', 'navigate'],
  ['snapshot', 'snapshot'],
  ['a11y', 'a11y'],
  ['read', 'read'],
  ['click', 'click'],
  ['type', 'type'],
  ['setValue', 'setValue'],
  ['set_value', 'setValue'],
  ['evaluate', 'evaluate'],
  ['eval', 'evaluate'],
  ['wait', 'wait'],
  ['challenge', 'challenge'],
  ['input', 'input'],
  ['screenshot', 'screenshot'],
  ['download', 'download'],
]);

/** 允许的会话/标签类动作（这些由编排层直接调 sessions/tabs）。 */
const TAB_ACTIONS = new Set(['list', 'open', 'switch', 'close', 'reset']);

/**
 * @param {{sessions: object, page: object, observer?: object, client?: string, log?: Function}} deps
 */
export function createConductor({ sessions, page, observer = null, client = null, log = () => {} }) {
  /** 编排层自己发起的动作（非 page 转发）要补一条 ops，保证"每步一条"。 */
  function recordStep({ action, index, ok, ms, ctx, tab, result, error }) {
    if (!observer) return;
    try {
      observer.append('ops', {
        at: new Date().toISOString(),
        action,
        index,
        ok,
        ms,
        ctx: ctx ?? null,
        tab: tab ?? null,
        ...(client ? { client } : {}),
        ...(ok ? { result: result ?? null } : { error: error ? `${error.code} ${error.message}` : 'failed' }),
      });
    } catch (error) {
      log(`conductor 记账失败：${error.message}`);
    }
  }

  /** 执行一步；返回能力层的原始结果（供外层决定怎么回传）。 */
  async function executeStep(step, index, state) {
    const { action, ctx: stepCtx, tab: stepTab, ...params } = step ?? {};
    const ctxRef = {};
    const effectiveCtx = stepCtx ?? state.ctx;
    if (effectiveCtx) ctxRef.ctx = effectiveCtx;
    const effectiveTab = stepTab ?? state.tab;
    if (effectiveTab) ctxRef.tab = effectiveTab;

    // ① 开会话：后续步骤默认落在这个新上下文里（除非 step 级另给 ctx）
    const startedAt = Date.now();
    if (action === 'open') {
      const opened = await sessions.open(params ?? {});
      state.ctx = opened.ctx;
      state.tab = opened.tab ?? null;
      recordStep({ action, index, ok: true, ms: Date.now() - startedAt, ctx: opened.ctx, tab: state.tab, result: { ctx: opened.ctx, tab: state.tab } });
      return opened;
    }
    if (action === 'close') {
      const closed = await sessions.close(effectiveCtx);
      recordStep({ action, index, ok: true, ms: Date.now() - startedAt, ctx: closed.ctx ?? effectiveCtx, tab: null, result: closed });
      if (state.ctx === (closed.ctx ?? effectiveCtx)) state.ctx = null;
      return closed;
    }
    // ② 标签管理：`tabs`（带 action 参数）或 `tabs.list` 这类写法都支持
    if (action === 'tabs' || String(action ?? '').startsWith('tabs.')) {
      const tabAction = action === 'tabs' ? (params.action ?? 'list') : action.slice('tabs.'.length);
      if (!TAB_ACTIONS.has(tabAction)) {
        throw new BrowserError(ERROR_CODES.TARGET_INVALID, `不支持的标签动作：${tabAction}`, { hint: `可选 ${[...TAB_ACTIONS].join(' / ')}` });
      }
      const targetCtx = effectiveCtx ?? state.ctx;
      const called = await sessions.tabs[tabAction](targetCtx, params.tab ?? effectiveTab);
      recordStep({ action: `tabs.${tabAction}`, index, ok: true, ms: Date.now() - startedAt, ctx: targetCtx, tab: called?.tab ?? effectiveTab ?? null, result: called });
      if (tabAction === 'open' && called?.tab) state.tab = called.tab;
      if (tabAction === 'switch' && called?.tab) state.tab = called.tab;
      return called;
    }
    // ③ 其余动作一律转发 page 域（`__index` 由 page 层的记账逻辑取走，不进能力实现）
    const method = PAGE_ACTIONS.get(action);
    if (!method) {
      throw new BrowserError(ERROR_CODES.TARGET_INVALID, `conductor 不支持的动作：${String(action)}`, {
        hint: `可用动作：${[...PAGE_ACTIONS.keys()].join(' / ')} / open / close / tabs*`,
      });
    }
    return page[method](ctxRef, { ...params, __index: index });
  }

  /**
   * 按顺序执行多步。
   * @param {object|object[]} steps 单对象或数组
   * @param {{onError?: 'stop'|'continue', ctx?: string, tab?: string}} [options]
   */
  async function run(steps, options = {}) {
    const list = Array.isArray(steps) ? steps : [steps ?? {}];
    const onError = options.onError === 'continue' ? 'continue' : 'stop';
    const state = { ctx: options.ctx ?? null, tab: options.tab ?? null };
    const results = [];
    let stopped = null;
    let failed = 0;

    for (let index = 0; index < list.length; index += 1) {
      const step = list[index] ?? {};
      const startedAt = Date.now();
      try {
        const result = await executeStep(step, index, state);
        results.push({ index, action: step.action ?? null, ok: true, ms: Date.now() - startedAt, result: result ?? null });
      } catch (error) {
        failed += 1;
        const normalized = toBrowserError(error);
        results.push({
          index,
          action: step.action ?? null,
          ok: false,
          ms: Date.now() - startedAt,
          error: {
            code: normalized.code,
            message: normalized.message,
            ...(normalized.hint ? { hint: normalized.hint } : {}),
            ...(normalized.context ? { context: normalized.context } : {}),
          },
        });
        // 失败即停：把已完成步骤一起返回（调用方要看到"跑到哪一步为止"）
        if (onError === 'stop') {
          stopped = index;
          break;
        }
      }
    }

    const okCount = results.filter((item) => item.ok).length;
    return {
      ok: failed === 0,
      steps: results,
      stopped,
      // total 是"计划步数"，ok/failed 是"实际执行结果"——两者都保留才能看出少跑了哪些
      summary: { total: list.length, ok: okCount, failed },
      ctx: state.ctx,
    };
  }

  return { run };
}
