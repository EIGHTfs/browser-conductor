/**
 * snapshot —— 可交互元素清单（契约 §2.5，核心工具）。
 *
 * 元素字段（ref/kind/label/selector/x/y）由能力层产出：只有它知道 DOM 与坐标的准确性，
 * 工具层不重排字段、不编造默认值——否则能力层漏实现时会被这里「补」成一片空字符串，
 * 看起来成功、实际不可用。这里只做两件协议层该做的事：摘出数组、按上限截断。
 */

export const description =
  '列出当前页可交互元素（链接/按钮/输入框/选择框/勾选框）及其语义名、CSS 选择器与视口坐标；坐标可直接喂给 click 的 x/y。';

// 工具裸名（前缀由各协议面自己加：MCP 面 → mcp__<server>__snapshot）。
export const name = 'snapshot';

export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    maxElements: { type: 'number', default: 200 },
    ctx: { type: 'string' },
    tab: { type: 'string' },
  },
};

import { ok } from '../_internal/result.mjs';
import { ctxRefOf, pageParams } from '../_internal/shape.mjs';

export async function run(args, { service }) {
  const result = await service.page.snapshot(ctxRefOf(args), pageParams(args));
  const elements = Array.isArray(result?.elements) ? result.elements : [];
  const limit = Number(args.maxElements);
  const capped = Number.isFinite(limit) && limit > 0 && elements.length > limit ? elements.slice(0, limit) : elements;

  return ok({
    url: result?.url ?? '',
    title: result?.title ?? '',
    elements: capped,
    // 上限是给模型的上下文保护：被这里截断也要如实报 truncated。
    truncated: result?.truncated === true || capped.length < elements.length,
  });
}
