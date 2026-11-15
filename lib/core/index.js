/**
 * service 门面（能力层唯一出口）。
 *
 * 契约见 docs/internal-api.md §2：方法名不得擅自增删；工具层只允许调这里，
 * 不得 import driver / 不得自己实现重试与超时。
 *
 * 职责边界：
 *  - 组装 daemon / sessions / tabs / page / observe / auth 六个域；
 *  - 为 page 的每次调用记一条 ops 观测（动作、耗时、成败、ctx/tab），供 browser_observe 读；
 *  - 幂等：同一进程内重复 createService 返回同一实例（避免重复连 CDP、重复计数）。
 */
import { createAuthApi } from './auth/index.mjs';
import { resolveConfig, resolveDownloadDir } from './config.mjs';
import { createDaemonController } from './daemon/index.mjs';
import { createPlaywrightDriver } from './driver/playwright.mjs';
import { toBrowserError } from './errors.mjs';
import { createObserver } from './observe/index.mjs';
import { createPageApi } from './page/index.mjs';
import { createSessionManager } from './session/index.mjs';
import { clipSafely } from '../shared/text-truncate.mjs';

/** 进程内单例（契约要求幂等）。 */
let instance = null;
let creating = null;

/** 记一条 ops：观测自己不能把主流程搞挂，任何异常都吞掉。 */
function recordOp(observer, entry) {
  try {
    observer.append('ops', entry);
  } catch {
    /* 观测失败不影响能力调用 */
  }
}

/** 结果摘要：只留对排查有用的一两个字段，别把整页 HTML 塞进日志。 */
function summarize(action, result) {
  if (!result || typeof result !== 'object') return clipSafely(String(result), 120);
  if (action === 'navigate') return clipSafely(`${result.action ?? ''} ${result.url ?? ''}`.trim(), 200);
  if (action === 'snapshot') return `elements=${result.elements?.length ?? 0}${result.truncated ? ' (truncated)' : ''}`;
  if (action === 'a11y') return `nodes=${result.count ?? 0}`;
  if (action === 'read') return `mode=${result.mode ?? '?'} len=${result.content?.length ?? result.items?.length ?? 0}`;
  if (action === 'screenshot') return `${result.format} ${result.width}x${result.height}${result.path ? ' (saved)' : ''}`;
  if (action === 'evaluate') return `value=${clipSafely(String(result.value), 80)}`;
  if (action === 'challenge') return `blocked=${result.blocked}`;
  return Object.keys(result).slice(0, 4).join(',');
}

/**
 * 给 page 方法套一层观测：记录动作名/耗时/成败/上下文与标签，失败时把错误码一起记下。
 * 不改返回结构、不改错误语义（异常原样抛回，统一成 BrowserError）。
 */
function instrumentPage(observer, pageApi) {
  const wrapped = {};
  for (const [name, run] of Object.entries(pageApi)) {
    wrapped[name] = async (ctxRef = {}, params = {}) => {
      const startedAt = Date.now();
      const where = { ctx: ctxRef?.ctx ?? null, tab: ctxRef?.tab ?? null };
      try {
        const result = await run(ctxRef, params);
        recordOp(observer, { at: startedAt, action: name, ms: Date.now() - startedAt, ok: true, ...where, result: summarize(name, result) });
        return result;
      } catch (error) {
        const normalized = toBrowserError(error);
        recordOp(observer, {
          at: startedAt,
          action: name,
          ms: Date.now() - startedAt,
          ok: false,
          ...where,
          error: clipSafely(`${normalized.code} ${normalized.message}`, 300),
        });
        throw normalized;
      }
    };
  }
  return wrapped;
}

/**
 * 生效配置的只读快照（契约 §2.3）：运行时状态归 daemon.status()，配置类字段只在这里出现。
 * 同时支持 service.config() 与 service.config.snapshot() 两种写法，取值只有这一份实现。
 */
function makeConfigDomain(resolved) {
  const snapshot = () => ({
    root: resolved.root,
    port: resolved.port,
    idleMs: resolved.idleMs,
    maxTabs: resolved.maxTabs,
    downloadDir: resolveDownloadDir(resolved),
    captureConsole: resolved.captureConsole !== false,
    captureNetwork: resolved.captureNetwork !== false,
    viewport: { width: resolved.viewportWidth, height: resolved.viewportHeight },
  });
  return Object.assign(() => ({ snapshot }), { snapshot });
}

/** 把六个域的实例组装成契约规定的 service 对象。 */
function assembleService({ daemon, sessions, page, observer, auth, configDomain, log }) {
  return {
    daemon: {
      ensure: () => daemon.ensure(),
      status: () => daemon.status(),
      stop: () => daemon.stop(),
    },
    sessions: {
      open: (params) => sessions.open(params ?? {}),
      close: (ctxId) => sessions.close(ctxId),
      list: () => sessions.list(),
      get: (ctxId) => sessions.get(ctxId),
    },
    tabs: {
      list: (ctxId) => sessions.tabs.list(ctxId),
      open: (ctxId) => sessions.tabs.open(ctxId),
      switch: (ctxId, tabId) => sessions.tabs.switch(ctxId, tabId),
      close: (ctxId, tabId) => sessions.tabs.close(ctxId, tabId),
      reset: (ctxId) => sessions.tabs.reset(ctxId),
    },
    page,
    observe: {
      append: (kind, entry) => observer.append(kind, entry),
      read: (kind, options) => observer.read(kind, options ?? {}),
      clear: (kind, options) => observer.clear(kind, options ?? {}),
    },
    auth,
    config: configDomain,
    /** 释放全部资源；守护进程可能仍存活（它自己按 idleMs 回收）。 */
    async close() {
      await sessions.closeAll().catch((error) => log(`关闭会话失败：${error.message}`));
      instance = null;
      creating = null;
    },
  };
}

/** 建全部依赖并组装（createService 只负责单例与幂等）。 */
function buildService({ resolved, log }) {
  const observer = createObserver({ root: resolved.root });
  const daemon = createDaemonController({ config: resolved, log });
  const driver = createPlaywrightDriver({ log });
  const sessions = createSessionManager({ config: resolved, driver, endpoint: () => daemon.endpoint(), log });
  const page = instrumentPage(observer, createPageApi({ sessions, driver, config: resolved, log }));
  const auth = createAuthApi({ sessions, config: resolved, log });
  return assembleService({ daemon, sessions, page, observer, auth, configDomain: makeConfigDomain(resolved), log });
}

/**
 * 建 service（幂等）。
 * @param {{config?: object, log?: (message: string) => void}} options
 */
export async function createService({ config, log = () => {} } = {}) {
  if (instance) return instance;
  if (creating) return creating;
  creating = (async () => {
    // 契约：config 省略或为空对象 ⇒ 能力层自行解析；只有「带了键」才视为覆盖。
    const overrides = config && typeof config === 'object' ? config : {};
    const resolved = Object.keys(overrides).length > 0 ? { ...resolveConfig({}, process.env), ...overrides } : resolveConfig({}, process.env);
    const service = buildService({ resolved, log });
    instance = service;
    return service;
  })();
  return creating;
}

/** 测试/诊断用：当前是否已有实例（不建新的）。 */
export function peekService() {
  return instance;
}
