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
  '读当前页的无障碍树：每个节点的 role / 语义名 / 当前值 / 状态（enabled/checked/expanded…）/ 层级与坐标。理解页面结构和「按语义名定位」比 snapshot 更合适。'
  + 'format=json（默认）给完整字段；format=line 给紧凑行式（每行「[ref] role: name (x,y) [states]」，同样信息省约 2.8 倍 token，适合元素很多时先扫一遍）。';

// 工具裸名（前缀由各协议面自己加：MCP 面 → mcp__<server>__a11y）。
export const name = 'a11y';

export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    maxNodes: { type: 'number', default: 500 },
    includeHidden: { type: 'boolean', default: false },
    format: { type: 'string', enum: ['json', 'line'], default: 'json', description: 'json=完整字段（默认）；line=紧凑行式，省 token' },
    ctx: { type: 'string' },
    tab: { type: 'string' },
  },
};

import { ok } from '../_internal/result.mjs';

/**
 * 一行一个节点：`[ref] role: name (x,y)`，有 states 时追加 ` [s1,s2]`。
 * 名称里的换行压成空格——行式格式必须保证「一行一个节点」，否则扫读时无法定位。
 */
function formatLine(node) {
  const name = String(node?.name ?? '').replace(/\s+/g, ' ').trim() || '(无名)';
  const states = Array.isArray(node?.states) && node.states.length > 0 ? ` [${node.states.join(',')}]` : '';
  return `[${node?.ref ?? '?'}] ${node?.role ?? 'unknown'}: ${name} (${node?.x ?? 0},${node?.y ?? 0})${states}`;
}
import { ctxRefOf, pageParams, requireServiceMethod } from '../_internal/shape.mjs';

export async function run(args, { service }) {
  const a11y = requireServiceMethod(service, 'page.a11y', '能力层需补 page.a11y(ctxRef, { maxNodes, includeHidden })');
  const result = await a11y(ctxRefOf(args), pageParams(args));

  const nodes = Array.isArray(result?.nodes) ? result.nodes : [];
  const limit = Number(args.maxNodes);
  const capped = Number.isFinite(limit) && limit > 0 && nodes.length > limit ? nodes.slice(0, limit) : nodes;

  const count = Number.isFinite(Number(result?.count)) ? Number(result.count) : nodes.length;
  const truncated = result?.truncated === true || capped.length < nodes.length;

  // line：紧凑行式。**不删 json**——value/states/depth 是 a11y 的价值所在，压缩只是另一种视图。
  if (args.format === 'line') {
    return ok({ count, lines: capped.map(formatLine), truncated });
  }
  return ok({ count, nodes: capped, truncated });
}
