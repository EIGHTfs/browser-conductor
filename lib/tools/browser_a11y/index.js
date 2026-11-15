/**
 * browser_a11y —— 无障碍树（契约 §2.6）。
 *
 * 为什么单独一个工具而不是 snapshot 的参数开关：返回结构不同
 * （a11y 给 role/name/value/states/depth，snapshot 给 selector/坐标），
 * 揉成一个会让模型每次都得判断「这次给的是哪种数组」。
 *
 * 能力层缺口：internal-api §2.2 的 page 只列了 10 个原语，没有 a11y。
 * 这里显式检查方法存在性——缺失时报「能力层未提供 page.a11y」，不返回假数据。
 */

export const description =
  '读当前页的无障碍树：每个节点的 role / 语义名 / 当前值 / 状态（enabled/checked/expanded…）/ 层级与坐标，比 snapshot 更适合理解页面结构与选择器以外的定位方式。';

export const parameters = {
  type: 'object',
  properties: {
    maxNodes: { type: 'number', default: 500 },
    includeHidden: { type: 'boolean', default: false },
    ctx: { type: 'string' },
    tab: { type: 'string' },
  },
};

import { ok } from '../_internal/result.mjs';
import { ctxRefOf, pageParams, requireServiceMethod } from '../_internal/shape.mjs';

function normalizeNodes(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item, index) => ({
    ref: item?.ref ?? `n${index + 1}`,
    role: item?.role ?? '',
    name: item?.name ?? '',
    value: item?.value ?? '',
    states: Array.isArray(item?.states) ? item.states : [],
    depth: Number(item?.depth ?? 0),
    x: Number(item?.x ?? 0),
    y: Number(item?.y ?? 0),
  }));
}

export async function run(args, { service }) {
  const a11y = requireServiceMethod(service, 'page.a11y', '能力层需补 page.a11y(ctxRef, { maxNodes, includeHidden })，见开工报告缺口 2');
  const result = await a11y(ctxRefOf(args), pageParams(args));
  const nodes = normalizeNodes(result?.nodes);
  const limit = Number(args.maxNodes);
  return ok({
    count: Number.isFinite(Number(result?.count)) ? Number(result.count) : nodes.length,
    nodes: Number.isFinite(limit) && nodes.length > limit ? nodes.slice(0, limit) : nodes,
    truncated: result?.truncated === true || (Number.isFinite(limit) && nodes.length >= limit),
  });
}
