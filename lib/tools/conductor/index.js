/**
 * conductor —— 流程工具：把多个动作串成一次调用（契约 conductor 一节）。
 *
 * 为什么要有它：拆成十几个原子工具时，"打开→等表单→点提交"这类日常操作要 3 次往返，
 * 每次都要模型重新读一遍上一步结果再决定下一步。合并成一个流程工具后，一次调用就能跑完，
 * 而且**部分成功可见**（第几步成、第几步败、失败步的错误码都在返回里），比"抛一个异常全丢"更好排查。
 *
 * 三条硬语义（最容易做错的地方）：
 *   1) 返回是**数组**：每一步的产物在 `steps[i].result` 里，不是顶层 —— 调用方取 `result.steps[0].result.url`；
 *   2) `steps` 接受**单个对象**：`{steps:{action:'open'}}` 等价长度 1 的数组（点一下不该被迫写数组）；
 *   3) `onError:'stop'`（默认）时**已成功的步骤结果必须保留**，`stopped` 指明停在第几步。
 */

// 工具裸名（前缀由各协议面自己加：MCP 面 → mcp__<server>__conductor）。
export const name = 'conductor';

export const description =
  '流程工具：按顺序执行多个动作（open/navigate/wait/click/type/set_value/eval/tabs/screenshot/download），一次调用跑完一串操作。'
  + '每步结果在 steps[i].result（失败为 steps[i].error），stopped 指明停在第几步；onError=continue 时失败步跳过继续跑。'
  + 'steps 可传数组，也可直接传单个对象（等价长度 1）。';

export const parameters = {
  type: 'object',
  properties: {
    steps: {
      // 单个对象与数组都接受：日常「点一下」不该被迫写数组，但串流程又必须能写数组。
      type: ['object', 'array'],
      description: '要执行的动作序列；单个对象等价长度 1 的数组',
      items: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['open', 'navigate', 'wait', 'click', 'type', 'set_value', 'eval', 'tabs', 'screenshot', 'download'] },
          ctx: { type: 'string', description: '该步的上下文（覆盖顶层 ctx）' },
          tab: { type: 'string', description: '该步的标签（覆盖顶层 tab）' },
        },
      },
    },
    onError: { type: 'string', enum: ['stop', 'continue'], default: 'stop', description: '某步失败后：stop 停止（默认）/ continue 跳过该步继续' },
    ctx: { type: 'string', description: '各步默认使用的上下文（step 内可覆盖）' },
    tab: { type: 'string', description: '各步默认使用的标签（step 内可覆盖）' },
  },
};

import { fail, ok } from '../_internal/result.mjs';
import { validateArgs, describeErrors } from '../_internal/schema.mjs';
import { STEP_ACTIONS, STEP_ACTION_NAMES } from '../_internal/steps/index.mjs';

/**
 * 记账调用（唯一入口）：能力层缺 `observe.step` 时**静默跳过**。
 * 记账是观测，不该让一次正常的流程因为"账本接口不在"而失败（这也让假的/stub 能力层可用）。
 */
function recordStep(service, payload) {
  const step = service?.observe?.step;
  if (typeof step !== 'function') return;
  try {
    step(payload);
  } catch {
    /* 观测失败不影响流程执行 */
  }
}

/** 不经过 page 层的动作（它们自己不会产生 ops，需要编排层补记一条）。 */
const NON_PAGE_ACTIONS = new Set(['open', 'tabs']);

/** 把 `steps` 规整成数组：单个对象 → 长度 1（契约要求）。 */
function normalizeSteps(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') return [raw];
  return null;
}

/** 取该步生效的 ctx/tab：step 级优先，其次顶层默认。 */
function stepContextRef(step, defaults) {
  const ctx = typeof step?.ctx === 'string' && step.ctx ? step.ctx : defaults.ctx;
  const tab = typeof step?.tab === 'string' && step.tab ? step.tab : defaults.tab;
  return { ...(ctx ? { ctx } : {}), ...(tab ? { tab } : {}) };
}

export async function run(args, { service }) {
  const steps = normalizeSteps(args.steps);
  if (!steps || steps.length === 0) {
    return fail('BROWSER_TARGET_INVALID', 'conductor 需要 steps（数组或单个动作对象）', `合法 action：${STEP_ACTION_NAMES.join(' / ')}`);
  }

  const onError = args.onError === 'continue' ? 'continue' : 'stop';
  const defaults = { ctx: typeof args.ctx === 'string' ? args.ctx : undefined, tab: typeof args.tab === 'string' ? args.tab : undefined };

  const results = [];
  let stopped = null;
  let activeCtx = defaults.ctx ?? null;
  let activeTab = defaults.tab ?? null;

  // 顶层 viewport：**在任何 step 之前**设一次（viewport 是上下文级动作，不做成 step action）。
  // 没有 ctx 时先挂起，等第一步 open 出 ctx 再补设——否则"先设分辨率再开页面"做不到。
  const wantedViewport = args.viewport && typeof args.viewport === 'object'
    ? { width: Number(args.viewport.width), height: Number(args.viewport.height) }
    : null;
  let appliedViewport = null;
  const applyViewport = async (ctxId) => {
    if (!wantedViewport || appliedViewport || !ctxId) return;
    appliedViewport = await service.page.setViewport({ ctx: ctxId }, wantedViewport);
  };
  await applyViewport(activeCtx);

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index] && typeof steps[index] === 'object' ? steps[index] : {};
    const action = String(step.action ?? '');
    const startedAt = Date.now();
    const ctxRef = stepContextRef(step, { ctx: activeCtx ?? undefined, tab: activeTab ?? undefined });

    // ── 未知 action：按失败步处理（不抛错，让 stopped/steps 语义保持一致） ──
    const handler = STEP_ACTIONS[action];
    if (!handler) {
      const ms = Date.now() - startedAt;
      const error = { code: 'BROWSER_TARGET_INVALID', message: `第 ${index} 步的 action 不认识：${action || '(空)'}`, hint: `合法 action：${STEP_ACTION_NAMES.join(' / ')}` };
      results.push({ index, action, ok: false, ms, error });
      // 唯一记账：非 page 动作（校验失败时更没有 page 调用）交给 core 的 observe.step
      recordStep(service, { step: action, index, ms, ok: false, ctx: ctxRef.ctx ?? null, tab: ctxRef.tab ?? null, error: error.message });
      if (onError === 'stop') {
        stopped = index;
        break;
      }
      continue;
    }

    // ── 参数校验：每个动作沿用契约第 2 节的 schema（逐字段校验，错误指出是第几步哪个字段） ──
    const stepArgs = { ...step, ...ctxRef };
    delete stepArgs.action;
    // 先校验「调用方真正给的参数」，之后再塞内部透传字段。
    // 顺序不能反：`__index`/`__step` 是能力层用的内部字段，若在校验前塞进去，
    // additionalProperties:false 会把它们当未知参数拦掉（校验对象应当是调用方的输入）。
    const checked = validateArgs(handler.parameters, stepArgs);
    // `__index` 传到能力层：page.* 见到它就写一条 action='conductor'（step/index/at/client 齐全），
    // 工具层因此**不再自己记账**（此前双写 + 缺 at/client + base64 进账本都是这一处造成的）
    stepArgs.__index = index;
    stepArgs.__step = action;
    if (checked.ok === false) {
      const ms = Date.now() - startedAt;
      const error = { code: 'BROWSER_TARGET_INVALID', message: `第 ${index} 步（${action}）参数不合法：${describeErrors(checked.errors)}` };
      results.push({ index, action, ok: false, ms, error });
      recordStep(service, { step: action, index, ms, ok: false, ctx: ctxRef.ctx ?? null, tab: ctxRef.tab ?? null, error: error.message });
      if (onError === 'stop') {
        stopped = index;
        break;
      }
      continue;
    }

    // ── 执行：动作实现本身也按契约把失败折成 { ok:false, error }，这里不再 try/catch 兜底 ──
    let payload;
    try {
      payload = await handler.run(stepArgs, { service });
    } catch (error) {
      payload = { ok: false, error: { code: typeof error?.code === 'string' ? error.code : 'BROWSER_INTERNAL', message: String(error?.message ?? error) } };
    }
    const ms = Date.now() - startedAt;
    const succeeded = payload?.ok !== false;

    if (succeeded) {
      const { ok: _ignored, ...rest } = payload ?? {};
      results.push({ index, action, ok: true, ms, result: rest });
      // 开了新上下文/切了标签的动作会把权威 id 带回来，后续步骤应跟着走（否则下一步还在旧 ctx 上）
      if (typeof rest.ctx === 'string' && rest.ctx) activeCtx = rest.ctx;
      if (typeof rest.tab === 'string' && rest.tab) activeTab = rest.tab;
      // open/tabs 这类动作不经过 page 层，需要在这里补记（仍走 core 同一个记账函数）
      if (NON_PAGE_ACTIONS.has(action)) {
        recordStep(service, { step: action, index, ms, ok: true, ctx: rest.ctx ?? ctxRef.ctx ?? null, tab: rest.tab ?? ctxRef.tab ?? null, result: rest });
      }
      // open 之后才有 ctx：补设挂起的 viewport（对后续步骤生效）
      await applyViewport(activeCtx);
      continue;
    }

    results.push({ index, action, ok: false, ms, error: payload?.error ?? { code: 'BROWSER_INTERNAL', message: '未知失败' } });
    // page 层已经为失败记过一条（带 __index）；open/tabs 这类非 page 动作才需要这里补
    if (NON_PAGE_ACTIONS.has(action)) {
      recordStep(service, { step: action, index, ms, ok: false, ctx: ctxRef.ctx ?? null, tab: ctxRef.tab ?? null, error: String(payload?.error?.message ?? '') });
    }
    if (onError === 'stop') {
      stopped = index;
      break;
    }
  }

  const okCount = results.filter((item) => item.ok).length;
  const allOk = stopped === null && results.every((item) => item.ok);
  // 失败时把「第一个失败步的 error」提到顶层：协议面（MCP isError / HTTP 状态码）认的是
  // `{ ok:false, error:{code,message,hint} }` 这个统一形状；没有它，客户端只能拿到 BROWSER_INTERNAL。
  const firstError = results.find((item) => item.ok === false)?.error ?? null;
  return ok({
    ok: allOk,
    ...(allOk ? {} : { error: firstError ?? { code: 'BROWSER_INTERNAL', message: '流程失败' } }),
    steps: results,
    stopped,
    summary: { total: steps.length, ok: okCount, failed: results.length - okCount },
    ctx: activeCtx,
    // 省略 viewport 时**不出现**该键
    ...(appliedViewport ? { viewport: { ...appliedViewport.viewport, clamped: appliedViewport.clamped } } : {}),
  });
}
