/**
 * browser_open —— 开上下文 / 开标签（契约 §2.2）。
 *
 * 三态语义（契约表格与 §2.2 参数共同决定）：
 *   给了 ctx        → 在该上下文里开新标签
 *   newTab === true → 在最近活跃上下文里开新标签（ctx 省略）
 *   都没给          → 新建一个隔离上下文（cookie 与别的上下文互不可见）
 * 随后若给了 url，走能力层的导航通道 navigate——工具层不自己拼 URL 校验（白名单规则只在能力层实现一次）。
 */

export const description =
  '打开浏览器：不给 ctx 时新建隔离上下文，给了 ctx（或 newTab=true）时在已有上下文开新标签；带 url 则顺手导航过去。首次调用会按需自启守护进程。';

export const parameters = {
  type: 'object',
  properties: {
    url: { type: 'string', description: '可省略（http(s)）；省略则开空白页' },
    ctx: { type: 'string', description: '在已有上下文里开新标签' },
    newTab: { type: 'boolean', default: false },
    viewport: { type: 'object', properties: { width: { type: 'number' }, height: { type: 'number' } } },
  },
};

import { ok } from '../_internal/result.mjs';
import { pickCtxId, pickTabId } from '../_internal/shape.mjs';

export async function run(args, { service }) {
  let opened;
  if (typeof args.ctx === 'string' && args.ctx) {
    opened = await service.tabs.open(args.ctx);
  } else if (args.newTab === true) {
    // ctx 省略：交给能力层按「最近活跃上下文」解析（internal-api §2.1）。
    opened = await service.tabs.open(undefined);
  } else {
    opened = await service.sessions.open({ viewport: args.viewport });
  }

  const ctxId = pickCtxId(opened) ?? args.ctx ?? null;
  let tabId = pickTabId(opened);
  let url = opened?.url ?? '';
  let title = opened?.title ?? '';

  // sessions.open() 只回 { ctx }（internal-api §2.3），但契约 §2.2 要求返回 tab——
  // 新上下文里必然有一个活动标签，所以补问一次 tabs.list 把活动标签 id 填上；
  // 不填的话调用方拿到 tab:null，接着调别的工具时只能靠「省略 tab」的隐式语义，容易出错。
  if (!tabId && ctxId && typeof service?.tabs?.list === 'function') {
    const tabList = await service.tabs.list(ctxId);
    const active = Array.isArray(tabList) ? tabList.find((entry) => entry?.active === true) ?? tabList[0] : null;
    tabId = pickTabId(active);
  }

  if (typeof args.url === 'string' && args.url) {
    const nav = await service.page.navigate(
      { ...(ctxId ? { ctx: ctxId } : {}), ...(tabId ? { tab: tabId } : {}) },
      { action: 'goto', url: args.url },
    );
    url = nav?.url ?? url;
    title = nav?.title ?? title;
  }

  return ok({ ctx: ctxId, tab: tabId, url, title });
}
