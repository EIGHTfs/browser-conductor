/**
 * browser_tabs —— 上下文内标签管理（契约 §2.12）。
 *
 * 四个 action 落在两个域：list/switch/close/reset 走 tabs 域，
 * reset_context 走 sessions 域（关掉整个 BrowserContext，cookie 一起丢）。
 * 工具层做这层分派是必要的——否则调用方得知道「关上下文」其实不属于 tabs 域。
 *
 * 返回形状按 internal-api §2.3 定死的单字段名：tabs.list → [{ tab, url, title, active }]。
 */

export const description =
  '标签管理：list 列标签（id/url/title/active），switch 切换活动标签，close 关掉指定标签，reset 关掉本上下文所有标签并开一个空白页（保留登录态），reset_context 关掉整个上下文（cookie 一起丢，下次调用重建）。';

export const parameters = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['list', 'switch', 'close', 'reset', 'reset_context'], default: 'list' },
    tab: { type: 'string', description: 'action=switch/close 时必填' },
    ctx: { type: 'string' },
  },
};

import { fail, ok } from '../_internal/result.mjs';
import { pickCtxId, pickTabId } from '../_internal/shape.mjs';

/** 标签清单规整：字段按 §2.3 原样保留，只把 active 统一成布尔（契约 §2.12 要求 active）。 */
function normalizeTabs(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => ({
    id: typeof item?.tab === 'string' ? item.tab : '',
    url: item?.url ?? '',
    title: item?.title ?? '',
    active: item?.active === true,
  }));
}

export async function run(args, { service }) {
  const action = args.action ?? 'list';

  if (action === 'reset_context') {
    const closed = await service.sessions.close(args.ctx);
    return ok({ action, ctx: args.ctx ?? null, closed: closed !== false });
  }

  if (action === 'list') {
    return ok({ action, tabs: normalizeTabs(await service.tabs.list(args.ctx)) });
  }

  if (!args.tab) {
    return fail('BROWSER_TARGET_INVALID', `action=${action} 需要 tab（标签 id，形如 t1）`, '先用 action=list 看有哪些标签');
  }

  if (action === 'switch') {
    const switched = await service.tabs.switch(args.ctx, args.tab);
    return ok({ action, tab: pickTabId(switched) ?? args.tab, url: switched?.url ?? '', title: switched?.title ?? '' });
  }

  if (action === 'close') {
    const closed = await service.tabs.close(args.ctx, args.tab);
    return ok({ action, tab: args.tab, closed: closed !== false });
  }

  // reset：关掉本上下文所有标签，留一个空白页（保留上下文与登录态）。
  const reset = await service.tabs.reset(args.ctx);
  return ok({ action, ctx: pickCtxId(reset) ?? args.ctx ?? null, tab: pickTabId(reset), tabs: normalizeTabs(reset?.tabs) });
}
