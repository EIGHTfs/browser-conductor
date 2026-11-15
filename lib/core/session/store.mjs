/**
 * 会话状态仓库：只负责「谁存在、谁是活动标签、上下文里有哪些页」，不做业务分派。
 * 从 session/index.mjs 拆出来是为了让每个函数都短小可读（单函数 ≤50 行）。
 *
 * 不变量：
 *  - 每个上下文至少有一个标签（关掉最后一个会自动补空白页）；
 *  - recentCtx 指向最近活跃上下文，用于「省略 ctx 时用最近活跃」；
 *  - 标签 id 在上下文内自增（t1、t2…），上下文 id 在进程内自增（c1、c2…）。
 */
import { BrowserError, ERROR_CODES } from '../errors.mjs';

/** 新页面的默认 URL（空白页：about:blank 不需要网络）。 */
export const BLANK_PAGE = 'about:blank';

/** 取页面地址；页面已关掉时返回占位符而不是抛错。 */
export function safeUrl(page) {
  try {
    return page.url();
  } catch {
    return '?';
  }
}

/** 建/复用浏览器连接；断开时把句柄清空，下次调用自动重连。 */
async function ensureBrowser(deps) {
  const { driver, endpoint, log, state } = deps;
  if (state.browser) return state.browser;
  if (state.connecting) return state.connecting;
  state.connecting = (async () => {
    try {
      const { wsUrl } = await endpoint();
      const connected = await driver.connect(wsUrl);
      connected.on?.('disconnected', () => {
        log('驱动连接已断开；下次调用会重新连接');
        state.browser = null;
      });
      state.browser = connected;
      return connected;
    } finally {
      state.connecting = null;
    }
  })();
  return state.connecting;
}

/** 按 id 取上下文（省略 id 用最近活跃）；不存在报 CONTEXT_UNKNOWN。 */
function requireContext(deps, ctxId) {
  const { state } = deps;
  const id = ctxId ?? state.recentCtx;
  const record = id ? state.contexts.get(id) : null;
  if (!record) {
    throw new BrowserError(ERROR_CODES.CONTEXT_UNKNOWN, `上下文 ${id ?? '(未指定)'} 不存在或已关闭`, {
      hint: '先用 browser_open 开一个上下文',
    });
  }
  return record;
}

const tabEntries = (record) => [...record.tabs.values()];

/** 标签描述（url/title 取不到时保留空串，不把 list 搞挂）。 */
async function describeTab(record, tab) {
  let url = '';
  let title = '';
  try {
    url = tab.page.url();
    title = await tab.page.title();
  } catch {
    /* 页面可能已被关掉 */
  }
  return { tab: tab.id, url, title, active: record.activeTab === tab.id };
}

/** 开标签；到上限报 TAB_LIMIT 并列出当前标签（不悄悄多开）。 */
async function addTab(deps, record, url = BLANK_PAGE) {
  const { config, driver } = deps;
  if (record.tabs.size >= config.maxTabs) {
    const existing = tabEntries(record).map((tab) => `${tab.id}=${safeUrl(tab.page)}`).join(', ');
    throw new BrowserError(
      ERROR_CODES.TAB_LIMIT,
      `标签数已达上限 ${config.maxTabs}（现有：${existing || '无'}）`,
      { hint: '先 browser_tabs close 掉不用的标签，或调大 maxTabs 配置' },
    );
  }
  record.seq += 1;
  const page = await driver.newPage(record.context, url === BLANK_PAGE ? undefined : url);
  const tab = { id: `t${record.seq}`, page };
  record.tabs.set(tab.id, tab);
  record.activeTab = tab.id;
  page.on?.('close', () => {
    record.tabs.delete(tab.id);
    if (record.activeTab === tab.id) record.activeTab = tabEntries(record)[0]?.id ?? null;
  });
  return tab;
}

/** 关掉最后一个标签时补空白页：实现「永不出现 0 标签状态」。 */
async function ensureNotEmpty(deps, record) {
  if (record.tabs.size === 0) await addTab(deps, record);
  return record;
}

/** 建一个新上下文（自动带一个空白标签）。 */
async function createContext(deps, { viewport } = {}) {
  const { config, driver } = deps;
  const connected = await ensureBrowser(deps);
  deps.state.ctxSeq += 1;
  const context = await driver.newContext(connected, {
    viewport: viewport ?? { width: config.viewportWidth, height: config.viewportHeight },
  });
  const record = { id: `c${deps.state.ctxSeq}`, context, tabs: new Map(), activeTab: null, seq: 0 };
  deps.state.contexts.set(record.id, record);
  await addTab(deps, record);
  deps.state.recentCtx = record.id;
  return record;
}

/** 丢掉一个上下文；没有会话时主动断开 CDP（否则空闲回收永不触发）。 */
async function dropContext(deps, record) {
  const { driver, log } = deps;
  deps.state.contexts.delete(record.id);
  if (deps.state.recentCtx === record.id) deps.state.recentCtx = [...deps.state.contexts.keys()].pop() ?? null;
  await record.context.close().catch((error) => log(`关闭上下文失败：${error.message}`));
  if (deps.state.contexts.size === 0 && deps.state.browser) {
    await driver.close(deps.state.browser);
    deps.state.browser = null;
  }
  return record;
}

/** 全量释放（service.close 用）。 */
async function releaseAll(deps) {
  const { driver, state } = deps;
  for (const record of [...state.contexts.values()]) {
    state.contexts.delete(record.id);
    await record.context.close().catch(() => {});
  }
  state.recentCtx = null;
  if (state.browser) {
    await driver.close(state.browser);
    state.browser = null;
  }
}

/**
 * @param {{config: object, driver: object, endpoint: () => Promise<{wsUrl: string}>, log?: Function}} options
 */
export function createStore({ config, driver, endpoint, log = () => {} }) {
  const state = { contexts: new Map(), browser: null, connecting: null, ctxSeq: 0, recentCtx: null };
  const deps = { config, driver, endpoint, log, state };
  return {
    contexts: state.contexts,
    ensureBrowser: () => ensureBrowser(deps),
    requireContext: (ctxId) => requireContext(deps, ctxId),
    tabEntries,
    describeTab,
    addTab: (record, url) => addTab(deps, record, url),
    ensureNotEmpty: (record) => ensureNotEmpty(deps, record),
    createContext: (options) => createContext(deps, options),
    dropContext: (record) => dropContext(deps, record),
    touch(record) {
      state.recentCtx = record.id;
      return record;
    },
    get recentCtx() {
      return state.recentCtx;
    },
    get connected() {
      return Boolean(state.browser);
    },
    releaseAll: () => releaseAll(deps),
  };
}
