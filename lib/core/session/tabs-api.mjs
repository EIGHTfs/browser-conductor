/**
 * tabs 域的实现（service.tabs.*）。
 *
 * 语义：每个上下文至少一个标签；关掉最后一个会自动补空白页（永不出现 0 标签状态）。
 * reset 只清标签、保留上下文与登录态；reset_context 由 sessions.close 承担。
 */
import { BrowserError, ERROR_CODES } from '../errors.mjs';

/** 关闭标签后把活动标签指向剩下的第一个。 */
function nextActive(store, record, closedId) {
  if (record.activeTab !== closedId) return record.activeTab;
  record.activeTab = store.tabEntries(record)[0]?.id ?? null;
  return record.activeTab;
}

/** @param {{store: object}} options */
export function makeTabsApi({ store }) {
  return {
    async list(ctxId) {
      await store.ensureFresh();
      const record = store.requireContext(ctxId);
      return Promise.all(store.tabEntries(record).map((tab) => store.describeTab(record, tab)));
    },

    async open(ctxId) {
      await store.ensureFresh();
      const record = store.requireContext(ctxId);
      const tab = await store.addTab(record);
      return { ctx: record.id, tab: tab.id };
    },

    async switch(ctxId, tabId) {
      await store.ensureFresh();
      const record = store.requireContext(ctxId);
      const tab = record.tabs.get(tabId);
      if (!tab) throw new BrowserError(ERROR_CODES.TAB_UNKNOWN, `标签 ${tabId} 不存在`);
      record.activeTab = tab.id;
      await tab.page.bringToFront?.().catch(() => {});
      // 切完把目标标签的状态读回来：只回 tab id 的话，调用方无从判断"切到的是哪个页面"
      const described = await store.describeTab(record, tab);
      return { ctx: record.id, tab: tab.id, url: described.url, title: described.title, active: true };
    },

    async close(ctxId, tabId) {
      await store.ensureFresh();
      const record = store.requireContext(ctxId);
      const tab = record.tabs.get(tabId ?? record.activeTab);
      if (!tab) throw new BrowserError(ERROR_CODES.TAB_UNKNOWN, `标签 ${tabId ?? '(活动标签)'} 不存在`);
      record.tabs.delete(tab.id);
      await tab.page.close().catch(() => {});
      const active = nextActive(store, record, tab.id);
      await store.ensureNotEmpty(record);
      return { ctx: record.id, closed: true, tab: tab.id, active };
    },

    /** reset：关掉该上下文所有标签留一个空白页（保留上下文与登录态）。 */
    async reset(ctxId) {
      await store.ensureFresh();
      const record = store.requireContext(ctxId);
      const pages = store.tabEntries(record);
      record.tabs.clear();
      record.activeTab = null;
      for (const tab of pages) await tab.page.close().catch(() => {});
      await store.addTab(record);
      return { ctx: record.id, tabs: record.tabs.size, active: record.activeTab };
    },
  };
}
