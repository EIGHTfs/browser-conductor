/**
 * type —— 文本与按键（契约 §2.9）。
 *
 * text 与 key 合并成一个工具：分成两个工具时模型一次交互常常
 * 「先输入再回车」，合并后可以少一轮调用；代价是必须讲清二者互斥。
 * 真实键盘事件序列由能力层保证（先点再逐字输入），协议层不模拟按键。
 */

export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string', description: '要插入的文本（与 key 二选一）' },
    key: { type: 'string', description: '命名按键：Enter/Tab/Escape/Backspace/Delete/方向键/Home/End/PageUp/PageDown/Space' },
    target: { type: 'object', description: '先聚焦该元素（省略则输入到当前焦点）' },
    timeoutMs: { type: 'number', default: 30000 },
    ctx: { type: 'string' },
    tab: { type: 'string' },
  },
};

import { fail, ok } from '../result.mjs';
import { ctxRefOf, normalizeTarget, pageParams } from '../shape.mjs';

export async function run(args, { service }) {
  const hasText = typeof args.text === 'string';
  const hasKey = typeof args.key === 'string' && args.key.length > 0;
  if (!hasText && !hasKey) {
    return fail('BROWSER_TARGET_INVALID', '要么给 text（插入文本），要么给 key（命名按键）', '只想聚焦元素时用 click，不要用空参数的 type');
  }
  if (hasText && hasKey) {
    // 两个都给时语义不确定（先按键再输入？）——不猜，让调用方分两次调。
    return fail('BROWSER_TARGET_INVALID', 'text 与 key 只能给一个；要「输入后回车」请连续调用两次');
  }
  if (args.target && !normalizeTarget(args.target)) {
    return fail('BROWSER_TARGET_INVALID', 'target 需要 {by:"css"|"text"|"xpath", value:"非空字符串"}');
  }

  const params = pageParams(args);
  const target = normalizeTarget(args.target);
  if (target) params.target = target;
  else delete params.target;

  return ok(await service.page.type(ctxRefOf(args), params));
}
