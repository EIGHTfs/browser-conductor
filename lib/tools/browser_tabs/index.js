/**
 * browser_tabs —— 上下文内标签管理（契约 §2.12）。
 *
 * 四个 action 的落点分布在两个域：list/switch/close/reset 走 tabs 域，
 * reset_context 走 sessions 域（关掉整个 BrowserContext，cookie 一起丢）。
 * 工具层做这层分派是必要的——否则调用方要知道「关上下文」其实不属于 tabs 域。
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

/** 标签归一：契约 §2.12 规定 list 的每项是 { id, url, title, active }。 */
function normalizeTabs(list, activeTabId) {
  if (!Array.isArray(list)) return [];
  return list.map((item, index) => {
    const rawId = pickTabId(item) ?? `t${index + 1}`;
    return {
      id: rawId,
      url: item?.url ?? '',
      title: item?.title ?? '',
      active: item?.active === true || (activeTabId !== null && rawId === activeTabId),
    };
  });
}

export async function run(args, { service }) {
  const action = args.action ?? 'list';

  if (action === 'reset_context') {
    const closed = await service.sessions.close(args.ctx);
    return ok({ action, closed: closed !== false, ctx: args.ctx ?? null });
  }

  if (action === 'list') {
    const list = await service.tabs.list(args.ctx);
    // 活动标签由能力层给（list 里可能不带 active 标记，只在上下文层给）。
    const contextInfo = typeof service?.sessions?.get === 'function' && args.ctx ? await service.sessions.get(args.ctx) : null;
    return ok({ action, tabs: normalizeTabs(list, pickTabId(contextInfo)) });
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

  // reset：关全部标签留空白页（保留上下文与登录态）。
  const reset = await service.tabs.reset(args.ctx);
  return ok({ action, ctx: pickCtxId(reset) ?? args.ctx ?? null, tab: pickTabId(reset), tabs: normalizeTabs(reset?.tabs, pickTabId(reset)) });
}
