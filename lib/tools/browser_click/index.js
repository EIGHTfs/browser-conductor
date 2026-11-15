/**
 * browser_click —— 点击（契约 §2.8）。
 *
 * 两种定位：语义 target（css/text/xpath）或视口坐标 x/y。
 * 为什么要显式校验「二选一」：两个都不给时能力层只能猜，猜错的表现是「点了个位置但什么都没发生」，
 * 模型很难自诊断。这里提前报 BROWSER_TARGET_INVALID 并说清怎么给。
 */

export const description =
  '点击元素：给 target={by,value,index?}（by 取 css/text/xpath）按语义定位，或给视口坐标 x/y（可来自 browser_snapshot 的坐标）。支持左/中/右键与连击次数。';

export const parameters = {
  type: 'object',
  properties: {
    target: { type: 'object', description: '语义定位（与 x/y 二选一）' },
    x: { type: 'number' },
    y: { type: 'number' },
    button: { type: 'string', enum: ['left', 'middle', 'right'], default: 'left' },
    clickCount: { type: 'number', default: 1 },
    timeoutMs: { type: 'number', default: 30000 },
    ctx: { type: 'string' },
    tab: { type: 'string' },
  },
};

import { fail, ok } from '../_internal/result.mjs';
import { ctxRefOf, normalizeTarget, pageParams } from '../_internal/shape.mjs';

export async function run(args, { service }) {
  const hasCoords = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y));
  const target = normalizeTarget(args.target);

  if (!target && !hasCoords) {
    return fail('BROWSER_TARGET_INVALID', '要么给 target={by,value}，要么给视口坐标 x 与 y（两个都要）', '可以用 browser_snapshot 取元素坐标，或 browser_a11y 按语义名定位');
  }
  if (!target && args.target) {
    // 给了 target 但结构不合法（比如缺 value）——这种最容易静默点错位置，必须报错。
    return fail('BROWSER_TARGET_INVALID', 'target 需要 {by:"css"|"text"|"xpath", value:"非空字符串"}');
  }

  const params = pageParams(args);
  if (target) params.target = target;
  // 有坐标就不带 target：能力层按「给了 target 优先」实现时，坐标点击会被 target 抢掉。
  if (!target) {
    delete params.target;
    params.x = Number(args.x);
    params.y = Number(args.y);
  }
  return ok(await service.page.click(ctxRefOf(args), params));
}
