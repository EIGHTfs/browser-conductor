/**
 * browser_eval —— 页面内求值（契约 §2.11）。
 *
 * 口径：页面抛错**不是**工具失败（`ok:false` + BROWSER_EVAL_FAILED），因为模型常常故意用
 * try 型探测（例如读一个可能不存在的全局变量）。所以这里要把能力层的异常区分成两类：
 *   - 带 BROWSER_* code 的（会话不存在、超时）→ 原样上抛，由 converge 折成 ok:false
 *   - 纯页面异常（能力层包成 BROWSER_EVAL_FAILED）→ 也走 ok:false，但 message 就是页面错误信息
 * 两种都返回 ok:false，区别只在 code，调用方按 code 分支即可。
 *
 * 实现约束（能力层职责，这里只记录）：走 CDP Runtime.evaluate，不做 JS eval；
 * 超时前发 Runtime.terminateExecution，否则页面被死循环占住后再也回不来。
 */

export const description =
  '在页面内求值：script 可以是表达式或语句（语句取完成值），用 arguments[n] 读 args 数组。页面自身抛错时返回 BROWSER_EVAL_FAILED 而不是中断连接；会被页面 CSP/沙箱影响，必要时改用 browser_read。';

export const parameters = {
  type: 'object',
  properties: {
    script: { type: 'string', description: '表达式或语句（语句取完成值）；可用 arguments[n] 取 args' },
    args: { type: 'array', items: {} },
    timeoutMs: { type: 'number', default: 30000 },
    ctx: { type: 'string' },
    tab: { type: 'string' },
  },
};

import { fail, ok } from '../_internal/result.mjs';
import { ctxRefOf, pageParams } from '../_internal/shape.mjs';

export async function run(args, { service }) {
  if (typeof args.script !== 'string' || args.script.trim() === '') {
    return fail('BROWSER_TARGET_INVALID', 'script 不能为空', '要读页面内容优先用 browser_read，求值只用于它做不到的事');
  }
  // 空数组不必传给能力层：省一次序列化，也避免某些实现把 [] 当成「没给参数」和「有 0 个参数」混用。
  const params = pageParams(args);
  if (Array.isArray(args.args) && args.args.length === 0) delete params.args;

  const result = await service.page.evaluate(ctxRefOf(args), params);
  return ok({ value: result?.value });
}
