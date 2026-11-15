/**
 * browser_snapshot —— 可交互元素清单（契约 §2.5，核心工具）。
 *
 * 工具层只做形状收敛：契约规定的返回是 `{ url, title, elements[], truncated }`，
 * 元素字段（ref/kind/label/selector/x/y）由能力层产出——因为只有它知道 DOM 与坐标准确性。
 * 收敛的意义：客户端拿到的 elements 永远是这个形状，不会某天 key 变成 element。
 */

export const description =
  '列出当前页可交互元素（链接/按钮/输入框/选择框/勾选框）及其语义名、CSS 选择器与视口坐标；坐标可直接喂给 browser_click 的 x/y。';

export const parameters = {
  type: 'object',
  properties: {
    maxElements: { type: 'number', default: 200 },
    ctx: { type: 'string' },
    tab: { type: 'string' },
  },
};

import { ok } from '../_internal/result.mjs';
import { ctxRefOf, pageParams } from '../_internal/shape.mjs';

/** 元素归一：缺字段补默认值，不让客户端处理 undefined。 */
function normalizeElements(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item, index) => ({
    ref: item?.ref ?? `e${index + 1}`,
    kind: item?.kind ?? 'other',
    label: item?.label ?? '',
    selector: item?.selector ?? '',
    x: Number(item?.x ?? 0),
    y: Number(item?.y ?? 0),
  }));
}

export async function run(args, { service }) {
  const result = await service.page.snapshot(ctxRefOf(args), pageParams(args));
  const elements = normalizeElements(result?.elements);
  const limit = Number(args.maxElements);
  return ok({
    url: result?.url ?? '',
    title: result?.title ?? '',
    // 能力层若没按 maxElements 截断（或截断信息缺失），这里按契约再兜一次：
    // 上限是给模型的上下文保护，宁可少给也不能失控。
    elements: Number.isFinite(limit) && elements.length > limit ? elements.slice(0, limit) : elements,
    truncated: result?.truncated === true || (Number.isFinite(limit) && elements.length >= limit),
  });
}
