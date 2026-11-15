/**
 * browser_wait —— 条件等待（契约 §2.4）。
 *
 * 等待是**能力层**的职责：页面条件判断要做轮询/事件订阅，还有超时语义，
 * 协议层自己写一遍就等于两套超时（契约明确禁止协议层实现超时）。
 * 工具层只负责「哪个条件没给就按默认补齐」这一层语义。
 */

export const description =
  '等待页面条件：url（当前地址等于或以它开头）、selector（CSS 选择器出现）、loaded（document.readyState=complete）。多个条件可同时给，全满足才返回；都不给等价于 loaded=true。';

export const parameters = {
  type: 'object',
  properties: {
    url: { type: 'string', description: '等到当前 URL 等于或以它开头' },
    selector: { type: 'string', description: '等到该 CSS 选择器出现' },
    loaded: { type: 'boolean', description: '等到 document.readyState === complete' },
    timeoutMs: { type: 'number', default: 30000 },
    ctx: { type: 'string' },
    tab: { type: 'string' },
  },
};

import { ok } from '../_internal/result.mjs';
import { ctxRefOf, pageParams } from '../_internal/shape.mjs';

export async function run(args, { service }) {
  const params = pageParams(args);
  // 「什么都不等」不是合法等待语义：契约规定它等价于等加载完成，这里显式补上，
  // 免得能力层收到空条件时选择「立即返回 true」，让模型误以为页面已经就绪。
  if (!params.url && !params.selector && params.loaded !== true) params.loaded = true;

  const result = await service.page.wait(ctxRefOf(args), params);
  return ok({
    ready: result?.ready !== false,
    reason: result?.reason ?? '',
    ...(result?.pending ? { pending: result.pending } : {}),
  });
}
