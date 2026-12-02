/**
 * navigate —— 导航与视口内移动（契约 §2.3）。
 *
 * 五种 action 全走能力层的 `page.goto(ctxRef, params)`：internal-api §2.2 规定
 * 「params 与对外工具参数同名同义」，page 门面没有为 back/forward/refresh/scroll 各开一个方法，
 * 所以由 action 参数分派（同一个导航通道，日志记账才统一）。
 * 工具层**不做** URL 白名单判断——那是能力层的事，两处实现必然漂移。
 */

export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['goto', 'back', 'forward', 'refresh', 'scroll'], default: 'goto' },
    url: { type: 'string', description: 'action=goto 时必填（仅 http/https）' },
    ctx: { type: 'string' },
    tab: { type: 'string' },
    scroll: {
      type: 'object',
      description: 'action=scroll 时用',
      properties: {
        deltaX: { type: 'number' },
        deltaY: { type: 'number' },
        to: { type: 'string', enum: ['top', 'bottom'] },
        selector: { type: 'string' },
      },
    },
    waitUntil: { type: 'string', enum: ['domcontentloaded', 'load', 'networkidle'], default: 'domcontentloaded' },
    timeoutMs: { type: 'number', default: 30000 },
  },
};

import { ok } from '../result.mjs';
import { ctxRefOf, pageParams } from '../shape.mjs';

export async function run(args, { service }) {
  const result = await service.page.navigate(ctxRefOf(args), pageParams(args));
  return ok({
    action: args.action,
    url: result?.url ?? '',
    title: result?.title ?? '',
  });
}
