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
import { createObserver, readEntry } from './observe/index.mjs';
import { createPageApi } from './page/index.mjs';
import { createSessionManager } from './session/index.mjs';
import { createConductor } from './conductor/index.mjs';
import { clipSafely } from '../shared/text-truncate.mjs';

/** 进程内单例（契约要求幂等）。 */
let instance = null;
let creating = null;

/** 单个字段落账上限：超过就整体替换成 `<omitted len=N>`（不做半截截断，避免误读成完整内容）。 */
const LEDGER_FIELD_LIMIT = 4096;

/**
 * conductor 步骤记账的**唯一实现**。
 *
 * 之前 tool 层与 core 层各写一条：条目翻倍、tool 那条缺 at/client、screenshot 的 base64 被原样存进账本。
 * 现在所有写点（page 层见到 `__index`、编排层非 page 动作）都走这里。
 */
function recordConductorStep(observer, client, { step, index, ms, ok, ctx, tab, input, result, error }) {
  let omitted = false;
  const capField = (value) => {
    if (typeof value === 'string' && value.length > LEDGER_FIELD_LIMIT) {
      omitted = true;
      return `<omitted len=${value.length}>`;
    }
    return value;
  };
  const capDeep = (value) => {
    if (Array.isArray(value)) return value.map(capDeep);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, item] of Object.entries(value)) out[key] = capDeep(capField(item));
      return out;
    }
    return capField(value);
  };
  try {
    observer.append('ops', {
      at: new Date().toISOString(),
      action: 'conductor',
      step: step ?? null,
      index: Number.isInteger(index) ? index : null,
      ms: Number.isFinite(ms) ? ms : null,
      ok: ok !== false,
      ...(client ? { client } : {}),
      ctx: ctx ?? null,
      tab: tab ?? null,
      ...(input === undefined ? {} : { input: capDeep(input) }),
      ...(ok === false ? { error: capField(typeof error === 'string' ? error : error?.message ?? 'failed') } : { result: capDeep(result ?? null) }),
      ...(omitted ? { omitted: true } : {}),
    });
  } catch {
    /* 观测失败不影响主流程 */
  }
}

/** 记一条 ops：观测自己不能把主流程搞挂，任何异常都吞掉。 */
function recordOp(observer, entry) {
  try {
    observer.append('ops', entry);
  } catch {
    /* 观测失败不影响能力调用 */
  }
}

/** 短 id：pid 的 base36 末 6 位（不泄漏路径，也不便于反查具体进程以外的东西）。 */
function shortIdFromProcess() {
  return process.pid.toString(36).padStart(6, '0').slice(-6);
}

/**
 * 每个动作自己给出「入参摘要 + 结果摘要」。
 *
 * 为什么不能让一个通用函数猜：早先用 `Object.keys(result).join(',')` 兜底，结果 setValue 记成
 * "method,value,tag,type"、click 记成 "clicked,by,x,y" —— 事后完全无法复现操作。
 * 结构化摘要由动作自己定义，值一律保留（长值给前缀 + 长度，配合 entry 级 truncated/fullLength）。
 */
const clip = (text, max = 40) => (typeof text === 'string' && text.length > max ? `${text.slice(0, max)}…` : text);

const SUMMARIES = {
  navigate: (params, result) => ({
    // 入参保全，供 replay 重放（读侧展示时会截断，entry(seq) 能取全）
    input: { action: params.action ?? 'goto', url: params.url ?? null, scroll: params.scroll ?? null, waitUntil: params.waitUntil ?? null, timeoutMs: params.timeoutMs ?? null },
    result: { action: result?.action ?? null, url: result?.url ?? null, status: result?.status ?? null },
  }),
  snapshot: (params, result) => ({
    input: { maxElements: params.maxElements ?? null },
    result: { url: result?.url ?? null, title: result?.title ?? null, elements: result?.elements?.length ?? 0, truncated: Boolean(result?.truncated) },
  }),
  a11y: (params, result) => ({
    input: { maxNodes: params.maxNodes ?? null, includeHidden: params.includeHidden === true },
    result: { count: result?.count ?? 0, truncated: Boolean(result?.truncated) },
  }),
  read: (params, result) => ({
    input: { mode: params.mode ?? 'content', format: params.format ?? null, selector: clip(params.selector ?? null), maxChars: params.maxChars ?? null, compact: params.compact === true },
    result: { mode: result?.mode ?? null, length: typeof result?.content === 'string' ? result.content.length : (result?.items?.length ?? 0), truncated: Boolean(result?.truncated), preview: clip(typeof result?.content === 'string' ? result.content : JSON.stringify(result?.items ?? null), 120) },
  }),
  click: (params, result) => ({
    input: {
      by: params.target ? params.target.by : (Number.isFinite(params.x) ? 'coordinates' : null),
      x: params.x ?? null,
      y: params.y ?? null,
      // target 保留结构化形态（replay 要用），另给一个短 label 方便人看
      target: params.target ? { by: params.target.by, value: params.target.value, index: params.target.index ?? 0 } : null,
      targetLabel: clip(params.target?.value ?? null),
      button: params.button ?? 'left',
      clickCount: params.clickCount ?? 1,
    },
    result: { clicked: result?.clicked === true, by: result?.by ?? null },
  }),
  type: (params, result) => ({
    input: {
      // text 保留原文（重放需要逐字输入同样的内容），展示时由读侧截断
      text: typeof params.text === 'string' ? params.text : null,
      textLength: typeof params.text === 'string' ? params.text.length : 0,
      textPrefix: clip(params.text ?? null),
      key: params.key ?? null,
      target: params.target ? { by: params.target.by, value: params.target.value, index: params.target.index ?? 0 } : null,
    },
    result: { typed: result?.typed ?? null, pressed: result?.pressed ?? null },
  }),
  setValue: (params, result) => ({
    input: {
      target: clip(params.target?.value ?? null),
      valuePrefix: clip(params.value ?? null),
      valueLength: typeof params.value === 'string' ? params.value.length : 0,
      checked: params.checked ?? null,
      fields: Array.isArray(params.fields) ? params.fields.length : 0,
    },
    result: { method: result?.method ?? null, valuePrefix: clip(result?.value === undefined ? null : String(result.value)), fields: Array.isArray(result?.fields) ? result.fields.length : null, submitted: result?.submitted ?? null },
  }),
  evaluate: (params, result) => ({
    input: {
      // script / args 保全（重放要跑同一段脚本），预览字段只给人看
      script: typeof params.script === 'string' ? params.script : null,
      scriptPrefix: clip(params.script ?? null, 80),
      args: Array.isArray(params.args) ? params.args : [],
      argsLength: Array.isArray(params.args) ? params.args.length : 0,
    },
    result: { valuePreview: clip(typeof result?.value === 'string' ? result.value : JSON.stringify(result?.value ?? null), 120) },
  }),
  wait: (params, result) => ({
    input: { url: clip(params.url ?? null), selector: clip(params.selector ?? null), loaded: params.loaded === true, timeoutMs: params.timeoutMs ?? null },
    result: { ready: result?.ready === true, reason: result?.reason ?? null },
  }),
  challenge: (_params, result) => ({ input: {}, result: { blocked: result?.blocked === true, kind: result?.kind ?? null } }),
  input: (params, result) => ({
    input: { type: params.type ?? params.kind ?? null, x: params.x ?? null, y: params.y ?? null, key: params.key ?? null },
    result: { dispatched: result?.dispatched ?? null },
  }),
  screenshot: (params, result) => ({
    input: { format: params.format ?? 'png', fullPage: params.fullPage === true, quality: params.quality ?? null, savePath: params.savePath ? 'provided' : null },
    result: { format: result?.format ?? null, width: result?.width ?? null, height: result?.height ?? null, bytes: result?.bytes ?? null, saved: Boolean(result?.path) },
  }),
  download: (params, result) => ({
    input: { url: clip(params.url ?? null), savePath: params.savePath ? 'provided' : null },
    result: { bytes: result?.bytes ?? null, contentType: result?.contentType ?? null },
  }),
};

/** 兜底摘要：未登记的动作至少留下入参键、结果键与序列化片段（并标明是兜底）。 */
function fallbackSummary(params, result) {
  return {
    input: { keys: Object.keys(params ?? {}).slice(0, 8) },
    result: {
      fallback: true,
      keys: result && typeof result === 'object' ? Object.keys(result).slice(0, 8) : [],
      preview: clipSafely(JSON.stringify(result ?? null), 120),
    },
  };
}

/**
 * 给 page 方法套一层观测：记录动作名/耗时/成败/上下文与标签，失败时把错误码一起记下。
 * 不改返回结构、不改错误语义（异常原样抛回，统一成 BrowserError）。
 */
function instrumentPage(observer, pageApi, sessions, client) {
  const wrapped = {};
  for (const [name, run] of Object.entries(pageApi)) {
    wrapped[name] = async (ctxRef = {}, params = {}) => {
      const startedAt = Date.now();
      // `__index` 只有编排层（conductor）会传：它是"第几步"，只进账本，不进能力实现
      const { __index, __step, ...cleanParams } = params ?? {};
      const stepIndex = Number.isInteger(__index) ? __index : undefined;
      try {
        const result = await run(ctxRef, cleanParams);
        const summary = (SUMMARIES[name] ?? fallbackSummary)(cleanParams ?? {}, result);
        const where = sessions.activeWhere(ctxRef);
        // tab 必须记"实际生效的活动标签"：入参常常省略 tab，记账时不能再留 null
        if (stepIndex === undefined) {
          recordOp(observer, { at: new Date(startedAt).toISOString(), action: name, ms: Date.now() - startedAt, ok: true, client, ...where, ...summary });
        } else {
          // 编排步骤：一条条目同时承担"记步骤"与"记动作"，不再让工具层另写一条
          recordConductorStep(observer, client, { step: __step ?? name, index: stepIndex, ms: Date.now() - startedAt, ok: true, ctx: where.ctx, tab: where.tab, input: summary.input, result: summary.result });
        }
        return result;
      } catch (error) {
        const normalized = toBrowserError(error);
        const where = sessions.activeWhere(ctxRef);
        const failedInput = (SUMMARIES[name] ?? fallbackSummary)(cleanParams ?? {}, undefined).input;
        if (stepIndex === undefined) {
          recordOp(observer, {
            at: new Date(startedAt).toISOString(),
            action: name,
            ms: Date.now() - startedAt,
            ok: false,
            client,
            ...where,
            input: failedInput,
            error: clipSafely(`${normalized.code} ${normalized.message}`, 300),
            ...(normalized.context ? { context: normalized.context } : {}),
          });
        } else {
          recordConductorStep(observer, client, {
            step: __step ?? name,
            index: stepIndex,
            ms: Date.now() - startedAt,
            ok: false,
            ctx: where.ctx,
            tab: where.tab,
            input: failedInput,
            error: `${normalized.code} ${normalized.message}`,
          });
        }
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

/**
 * history 域：**直接读 ops 账本**，不另建存储。
 *
 * 双写必然不一致（一份写成功另一份失败时，最需要排查的时刻反而两边说法不同），
 * 所以历史就是"按 ctx 过滤后的 ops 记录"。
 */
function makeHistoryDomain(observer) {
  return {
    async list(ctxId, { limit = 50 } = {}) {
      const rows = observer.read('ops', { lines: limit, ctx: ctxId });
      return (rows?.entries ?? [])
        // daemon 事件没有 ctx，不属于"某个上下文的历史"（口径见契约）
        .filter((entry) => entry.action !== 'daemon')
        .map((entry) => ({
          seq: entry.seq,
          at: entry.at,
          action: entry.action,
          input: entry.input ?? null,
          result: entry.result ?? null,
          ok: entry.ok !== false,
          ms: entry.ms ?? null,
          ctx: entry.ctx ?? null,
          tab: entry.tab ?? null,
          client: entry.client ?? null,
          // 编排步骤：序号 + 原动作名 + 是否发生过省略（conductor 写入）
          ...(Number.isInteger(entry.index) ? { index: entry.index } : {}),
          ...(typeof entry.step === 'string' ? { step: entry.step } : {}),
          ...(entry.omitted === true ? { omitted: true } : {}),
        }))
        .sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));
    },
  };
}

/**
 * observe 域工厂（与 makeConfigDomain 同一模式：域工厂接收 resolved）。
 * 之前直接把 `resolved.root` 写进 assembleService 的闭包里，但那边形参没有 resolved ——
 * `entry()` 一被调用就 ReferenceError（真 core 下 observe entry/replay 全废）。
 */
function makeObserveDomain(observer, resolved, client) {
  return {
    append: (kind, entry) => observer.append(kind, entry),
    // read：tail 语义（取最新 lines 条）+ 可选 beforeSeq 翻页 + ctx/client 过滤
    read: (kind, options) => observer.read(kind, options ?? {}),
    // entry：按 seq 取单条全文（read 里看到 truncated/fullLength 后用它取原文）
    entry: (kind, seq) => readEntry(kind, { root: resolved.root, seq }),
    // step：conductor 步骤记账的唯一入口（工具层非 page 动作也走它，不许另写一份）
    step: (payload) => recordConductorStep(observer, client, payload ?? {}),
    clear: (kind, options) => observer.clear(kind, options ?? {}),
  };
}

/** 把六个域的实例组装成契约规定的 service 对象。 */
function assembleService({ daemon, sessions, page, observeDomain, auth, configDomain, historyDomain, conductor, log }) {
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
    observe: observeDomain,
    auth,
    // 多步编排（conductor 工具的能力层实现）
    conductor,
    // 操作历史（复用 ops 账本，按 ctx 过滤）
    history: historyDomain,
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
  // 来源标识：server 名 + 进程短 id（stdio 形态就是进程级；HTTP 壳可后续用 config.clientId 覆盖）
  const client = `${resolved.clientName ?? 'mcp_browser'}#${resolved.clientId ?? shortIdFromProcess()}`;
  const page = instrumentPage(observer, createPageApi({ sessions, driver, config: resolved, log }), sessions, client);
  const auth = createAuthApi({ sessions, config: resolved, log });
  return assembleService({
    daemon,
    sessions,
    page,
    auth,
    // 编排层：只转发到上面这些域，不实现能力
    conductor: createConductor({
      sessions,
      page,
      // 非 page 转发的动作（open/close/tabs.*）也走同一个记账实现，不另写一份
      recordStep: (payload) => recordConductorStep(observer, client, payload),
      log,
    }),
    observeDomain: makeObserveDomain(observer, resolved, client),
    configDomain: makeConfigDomain(resolved),
    historyDomain: makeHistoryDomain(observer),
    log,
  });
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
    // 覆盖项必须经 resolveConfig 的 cli 通道合并：kernelKind / kernelSource 的推导发生在它内部，
    // 事后 spread 只会把 wrapper/kernel 字段盖上、推不出推导结果（实测：配了 wrapper 仍报「内核未探测到」）。
    const resolved = Object.keys(overrides).length > 0 ? resolveConfig(overrides, process.env) : resolveConfig({}, process.env);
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
