/**
 * 会话与标签生命周期（service.sessions / service.tabs 的实现）。
 *
 * 语义（docs/internal-api.md §2.1）：
 *  - ctxId `c1/c2`…：隔离 BrowserContext（cookie/localStorage 互不可见），close 后 cookie 一起丢。
 *  - tabId `t1/t2`…：ctx 内自增；关掉最后一个自动补空白页（永不出现 0 标签状态）。
 *  - 省略 ctxId 用最近活跃上下文；省略 tabId 用该 ctx 的活动标签。
 *
 * 状态本体在 ./store.mjs、tabs 域在 ./tabs-api.mjs，这里只做组装与 ctxRef 解析。
 */
import { BrowserError, ERROR_CODES } from '../errors.mjs';
import { createStore } from './store.mjs';
import { makeTabsApi } from './tabs-api.mjs';

/** 解析 ctxRef → { record, tab, page, ctx, tabId }，page 层统一用它。 */
async function resolveRef(store, ctxRef = {}) {
  await store.ensureFresh();
  const record = store.requireContext(ctxRef?.ctx);
  let tabId = ctxRef?.tab ?? record.activeTab;
  if (!tabId) {
    await store.ensureNotEmpty(record);
    tabId = record.activeTab;
  }
  const tab = record.tabs.get(tabId);
  if (!tab) {
    throw new BrowserError(ERROR_CODES.TAB_UNKNOWN, `标签 ${tabId} 不在上下文 ${record.id} 里`, {
      hint: 'browser_tabs list 看当前有哪些标签',
    });
  }
  record.activeTab = tab.id;
  store.touch(record);
  return { record, tab, page: tab.page, ctx: record.id, tabId: tab.id };
}

/** sessions 域：open / close / list / get。 */
function makeSessionsApi(store) {
  return {
    async open({ viewport } = {}) {
      await store.ensureFresh();
      const record = await store.createContext({ viewport });
      return { ctx: record.id };
    },

    /**
     * 关闭上下文。**幂等**：关一个已经关过的 ctx 返回 `{ ctx, closed: false }` 而不是报错。
     * 理由：清理动作会被重试/超时补偿重复调用；报错会让调用方分不清「我关错了对象」和「别人已经关了」。
     * 只有从未存在过的 ctx 才报 BROWSER_CONTEXT_UNKNOWN。
     */
    async close(ctxId) {
      const id = ctxId ?? store.recentCtx;
      if (id && store.wasClosed(id)) return { ctx: id, closed: false };
      const record = store.requireContext(ctxId);
      await store.dropContext(record);
      store.markClosed(record.id);
      return { ctx: record.id, closed: true };
    },

    list() {
      return [...store.contexts.values()].map((record) => ({
        ctx: record.id,
        tabs: record.tabs.size,
        active: record.activeTab ?? null,
        // 守护重启后旧句柄已失效（下次使用会自动按快照重建）：这里如实标出来，
        // 便于调用方判断"看到的是旧快照还是有活句柄"
        ...(record.stale ? { stale: true } : {}),
      }));
    },

    async get(ctxId) {
      await store.ensureFresh();
      const record = store.contexts.get(ctxId ?? store.recentCtx);
      if (!record) return null;
      return {
        ctx: record.id,
        tabs: await Promise.all(store.tabEntries(record).map((tab) => store.describeTab(record, tab))),
        active: record.activeTab ?? null,
      };
    },
  };
}

/**
 * @param {{config: object, driver: object, endpoint: () => Promise<{wsUrl: string}>, log?: Function}} options
 */
export function createSessionManager(options) {
  const store = createStore(options);
  return {
    ...makeSessionsApi(store),
    tabs: makeTabsApi({ store }),
    resolveRef: (ctxRef) => resolveRef(store, ctxRef),
    /**
     * 记账用：返回「实际生效的 ctx/tab」。
     * 入参常常省略 ctx/tab（用最近活跃上下文/活动标签），但账本里留 null 就没法判断操作打在谁身上了。
     * 这里只读状态、不创建页面、不切活动标签。
     */
    activeWhere(ctxRef = {}) {
      const record = store.contexts.get(ctxRef?.ctx ?? store.recentCtx);
      if (!record) return { ctx: ctxRef?.ctx ?? null, tab: ctxRef?.tab ?? null };
      return { ctx: record.id, tab: ctxRef?.tab ?? record.activeTab ?? null };
    },
    closeAll: () => store.releaseAll(),
    get connected() {
      return store.connected;
    },
  };
}
