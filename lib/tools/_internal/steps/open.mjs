/**
 * open —— 开上下文 / 开标签（契约 §2.2）。
 *
 * 三态语义（契约表格与 §2.2 参数共同决定）：
 *   给了 ctx        → 在该上下文里开新标签
 *   newTab === true → 在最近活跃上下文里开新标签（ctx 省略）
 *   都没给          → 新建一个隔离上下文（cookie 与别的上下文互不可见）
 * 随后若给了 url，走能力层的导航通道 navigate——工具层不自己拼 URL 校验（白名单规则只在能力层实现一次）。
 *
 * `brief` 是可选加速项：开了就顺手带一份页面概要（可交互元素数 / 前 3 条标题 / 正文前 200 字），
 * 省掉调用方再跑一次 snapshot+read。**默认关**，因为它是 2–3 次额外的页面内求值，纯导航场景纯属浪费。
 */

export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    url: { type: 'string', description: '可省略（http(s)）；省略则开空白页' },
    ctx: { type: 'string', description: '在已有上下文里开新标签' },
    newTab: { type: 'boolean', default: false },
    viewport: { type: 'object', properties: { width: { type: 'number' }, height: { type: 'number' } } },
    brief: {
      type: 'boolean',
      default: false,
      description: '额外返回页面概要（可交互元素数/前 3 条标题/正文前 200 字）。会多做 2–3 次页面内求值，只在需要页面概览时开',
    },
    elements: {
      type: 'boolean',
      default: false,
      description: '在 brief 里内联可交互元素列表（ref/kind/label/坐标）。隐含 brief=true；'
        + '**复用 brief 已经抓的那一次 snapshot，不会多抓**——想"开页面就知道有什么"时用它，省一次 snapshot 往返',
    },
  },
};

import { ok } from '../result.mjs';
import { pickCtxId, pickTabId, readConfigSnapshot } from '../shape.mjs';

/** 概要里正文预览的长度上限（字符=码点，不按 UTF-16 码元切，避免切出孤立代理）。 */
const BRIEF_PREVIEW_CHARS = 200;
/** 概要里标题条数上限：再多对判断页面结构没有增量价值。 */
const BRIEF_HEADING_LIMIT = 3;
/** 概要里可交互元素的上限：与 snapshot 的默认值保持一致，避免两处口径不同。 */
const BRIEF_SNAPSHOT_LIMIT = 200;
/** 概要里 a11y 节点上限：只要标题，不需要整棵树。 */
const BRIEF_A11Y_NODES = 300;

/** 按码点截断（emoji 等代理对不会被切成半个）。返回截断后的文本与是否发生截断。 */
function clipByCodePoints(text, limit) {
  const points = Array.from(String(text ?? ''));
  if (points.length <= limit) return { text: points.join(''), truncated: false };
  return { text: points.slice(0, limit).join(''), truncated: true };
}

/**
 * 去掉本机绝对路径：概要是给调用方看的，不该把服务端运行目录/下载目录带出去。
 * 只替换命中配置前缀的部分（比"把所有像路径的串都抹掉"安全——页面正文里的 /next 这类相对链接要原样保留）。
 */
function redactLocalPaths(text, roots) {
  let redacted = String(text ?? '');
  for (const root of roots) {
    if (typeof root !== 'string' || root.length < 2) continue;
    redacted = redacted.split(root).join('<path>');
  }
  return redacted;
}

/** 概要要脱敏的本地路径前缀：运行根目录 + 下载目录（都来自配置快照）。 */
function localPathPrefixes(service) {
  const snapshot = readConfigSnapshot(service) ?? {};
  return [snapshot.root, snapshot.downloadDir].filter((value) => typeof value === 'string' && value.length > 1);
}

/**
 * 组装页面概要。
 * 为什么要容错：brief 是"顺手的附加信息"，如果它失败就把整次 open 判失败，反而破坏了主流程
 * （页面其实已经开成功了）。所以这里降级返回空概要并打上 `degraded: true`，让调用方自己决定要不要重试。
 */
async function buildBrief(service, ctxRef, roots, { includeElements = false } = {}) {
  const [snap, text, tree] = await Promise.all([
    service.page.snapshot(ctxRef, { maxElements: BRIEF_SNAPSHOT_LIMIT }),
    service.page.read(ctxRef, { mode: 'content', format: 'txt', compact: true }),
    // 标题取 a11y 的 role=heading，而不是去解析 markdown：heading 是语义角色，不受渲染细节影响。
    service.page.a11y(ctxRef, { maxNodes: BRIEF_A11Y_NODES }),
  ]);

  const headings = (Array.isArray(tree?.nodes) ? tree.nodes : [])
    .filter((node) => node?.role === 'heading' && typeof node.name === 'string' && node.name.trim() !== '')
    .slice(0, BRIEF_HEADING_LIMIT)
    .map((node) => redactLocalPaths(node.name.trim(), roots));

  const clipped = clipByCodePoints(redactLocalPaths(text?.content ?? '', roots), BRIEF_PREVIEW_CHARS);

  // elements 直接取上面这一次 snapshot 的结果 —— 这个改进的全部收益就是"省一次往返"，
  // 再多抓一次就等于没做。
  const elements = includeElements && Array.isArray(snap?.elements)
    ? snap.elements.map((element) => ({
      ref: element?.ref ?? null,
      kind: element?.kind ?? null,
      label: element?.label ?? null,
      x: element?.x ?? null,
      y: element?.y ?? null,
    }))
    : undefined;

  return {
    interactiveCount: Array.isArray(snap?.elements) ? snap.elements.length : 0,
    headings,
    textPreview: clipped.text,
    ...(elements === undefined ? {} : { elements }),
    // 三种来源都要报（否则调用方会误判概要完整）：
    //   1) 这里按 200 字截了正文；
    //   2) 能力层读正文时因为 maxChars 截过；
    //   3) snapshot 到了 maxElements=200 上限 —— 此时 interactiveCount 只是下限，不是真实总数。
    truncated: clipped.truncated || text?.truncated === true || snap?.truncated === true,
  };
}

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

  // brief/elements 都关时返回值不含 brief 键：一个字都不许多。
  const wantsElements = args.elements === true;
  const wantsBrief = args.brief === true || wantsElements;
  if (!wantsBrief) return ok({ ctx: ctxId, tab: tabId, url, title });

  const ctxRef = { ...(ctxId ? { ctx: ctxId } : {}), ...(tabId ? { tab: tabId } : {}) };
  try {
    const brief = await buildBrief(service, ctxRef, localPathPrefixes(service), { includeElements: wantsElements });
    return ok({ ctx: ctxId, tab: tabId, url, title, brief });
  } catch (error) {
    // 页面已开成功，概要失败不该让整次调用失败（理由见 buildBrief 注释）。
    return ok({
      ctx: ctxId,
      tab: tabId,
      url,
      title,
      // 降级原因放在 brief 内：顶层键保持契约约定的 { ok, ctx, tab, url, title, brief }，不多生字段。
      brief: {
        interactiveCount: 0,
        headings: [],
        textPreview: '',
        truncated: false,
        degraded: true,
        degradedReason: String(error?.code ?? error?.message ?? error).slice(0, 200),
      },
    });
  }
}
