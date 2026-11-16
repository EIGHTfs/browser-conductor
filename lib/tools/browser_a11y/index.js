/**
 * a11y —— 无障碍树（契约 §2.6）。
 *
 * 为什么不并进 snapshot：返回结构不同（a11y 给 role/name/value/states/depth，
 * snapshot 给 selector/坐标），揉成一个会让模型每次都得判断「这次给的是哪种数组」。
 *
 * 能力层缺口处理（internal-api §0 裁决）：core 未提供 page.a11y 时返回 BROWSER_INTERNAL
 * 并说明缺哪个方法，**不造假数据**；core 补齐后本文件无需改动。
 */

export const description =
  '读当前页的无障碍树：每个节点的 role / 语义名 / 当前值 / 状态（enabled/checked/expanded…）/ 层级与坐标。理解页面结构和「按语义名定位」比 snapshot 更合适。';

// 工具裸名（前缀由各协议面自己加：MCP 面 → mcp__<server>__a11y）。
export const name = 'a11y';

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

export async function run(args, { service }) {
  const a11y = requireServiceMethod(service, 'page.a11y', '能力层需补 page.a11y(ctxRef, { maxNodes, includeHidden })');
  const result = await a11y(ctxRefOf(args), pageParams(args));

  const nodes = Array.isArray(result?.nodes) ? result.nodes : [];
  const limit = Number(args.maxNodes);
  const capped = Number.isFinite(limit) && limit > 0 && nodes.length > limit ? nodes.slice(0, limit) : nodes;

  return ok({
    count: Number.isFinite(Number(result?.count)) ? Number(result.count) : nodes.length,
    nodes: capped,
    truncated: result?.truncated === true || capped.length < nodes.length,
  });
}
