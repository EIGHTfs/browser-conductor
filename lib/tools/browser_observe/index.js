/**
 * observe —— 观测与回放（契约 §2.15）。
 *
 * 为什么把「读日志」提到工具面：没有它，模型出问题时只能靠宿主转发文件内容，
 * 无法自证「我刚才那次点击到底发生了什么」。四条 action 里 replay 是唯一有副作用的。
 *
 * replay 的 allowlist 只有 navigate/eval/click/type：这三类之外的动作（下载、截图、改配置）
 * 重放一次可能产生外部副作用或凭据泄漏，宁可不支持。
 */

export const description =
  '观测与回放：action=logs 读观测日志尾部（kind=ops/console/network，含 total 全量计数；可用 beforeSeq 向前翻页、ctx/client 过滤），'
  + 'entry 按 seq 取单条完整内容（不受列表截断影响），history 读当前上下文的操作账本（含耗时与成败），'
  + 'replay 按历史序号重放（仅 navigate/click/type/evaluate），clear 清理日志（keep=保留尾部条数，0=清空）。';

// 工具裸名（前缀由各协议面自己加：MCP 面 → mcp__<server>__observe）。
export const name = 'observe';

export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['logs', 'entry', 'history', 'replay', 'clear'], default: 'logs' },
    kind: { type: 'string', enum: ['ops', 'console', 'network'], description: 'action=logs/clear/entry 用' },
    lines: { type: 'number', default: 40, description: 'tail 语义：取最新 N 条（上限 200）' },
    beforeSeq: { type: 'number', description: '翻页：只取 seq 小于它的 N 条（向前翻）' },
    keep: { type: 'number', description: 'action=clear 时保留尾部条数（0=清空）' },
    seq: { type: 'number', description: 'action=replay/entry 时必填' },
    ctx: { type: 'string', description: '过滤：只看该上下文（logs 用）' },
    client: { type: 'string', description: '过滤：只看该来源（logs 用）' },
  },
};

import { fail, ok } from '../_internal/result.mjs';
import { clampLogLines } from '../_internal/limits.mjs';

/** 三流名单（与 internal-api §5 一致）；未知 kind 早失败，别让能力层去猜文件名。 */
const KINDS = new Set(['ops', 'console', 'network']);

/** 重放允许的动作 → page 方法名。 */
const REPLAYABLE = {
  // 白名单就这四个（契约 §2.15）：其余动作重放可能产生外部副作用或凭据泄漏
  navigate: 'navigate',
  click: 'click',
  type: 'type',
  evaluate: 'evaluate',
};

/** observe.read 的形状：优先吃 §5 的 `{ total, entries }`，也容忍纯数组（读端未按契约实现时不至于崩）。 */
function shapeRead(result) {
  if (Array.isArray(result)) return { total: result.length, entries: result };
  return {
    total: Number(result?.total ?? 0),
    entries: Array.isArray(result?.entries) ? result.entries : [],
  };
}

function resolveKind(args, fallback = 'ops') {
  const kind = args.kind ?? fallback;
  return KINDS.has(kind) ? kind : null;
}

export async function run(args, { service }) {
  const action = args.action ?? 'logs';

  if (action === 'clear') {
    const kind = resolveKind(args);
    if (!kind) return fail('BROWSER_TARGET_INVALID', `kind 只允许 ops/console/network，收到 ${JSON.stringify(args.kind)}`);
    const keep = Math.max(0, Math.floor(Number(args.keep ?? 0)) || 0);
    const result = await service.observe.clear(kind, { keep });
    return ok({ kind, cleared: Number(result?.cleared ?? 0), kept: Number(result?.kept ?? 0) });
  }

  const kind = resolveKind(args);
  if (!kind) return fail('BROWSER_TARGET_INVALID', `kind 只允许 ops/console/network，收到 ${JSON.stringify(args.kind)}`);

  // entry：按 seq 取单条全文（读侧列表会做展示截断，这里要的是完整那条）。
  if (action === 'entry') {
    const seq = Number(args.seq);
    if (!Number.isFinite(seq)) return fail('BROWSER_TARGET_INVALID', 'action=entry 需要 seq（日志序号，可从 action=logs/history 取）');
    const entry = await service.observe.entry(kind, seq);
    if (!entry) return fail('BROWSER_TARGET_NOT_FOUND', `日志里找不到序号 ${seq}（kind=${kind}）`, '先用 action=logs 确认序号');
    return ok({ entry });
  }

  // history：当前上下文的操作账本（service.history 直接复用 ops 账本，不另建存储）。
  if (action === 'history') {
    const rows = await service.history.list(args.ctx, { limit: clampLogLines(args.lines) });
    return ok({ kind, entries: rows });
  }

  // logs：tail 语义 + 可选过滤/翻页参数，全部透传给能力层（工具层不自己过滤，避免两套口径）。
  // 放在 history/replay 之后：那两条不需要读列表，省一次文件读。
  if (action === 'logs') {
    const read = shapeRead(
      await service.observe.read(kind, {
        lines: clampLogLines(args.lines),
        ...(Number.isFinite(Number(args.beforeSeq)) ? { beforeSeq: Math.floor(Number(args.beforeSeq)) } : {}),
        ...(typeof args.ctx === 'string' && args.ctx ? { ctx: args.ctx } : {}),
        ...(typeof args.client === 'string' && args.client ? { client: args.client } : {}),
      }),
    );
    return ok({ kind, total: read.total, entries: read.entries });
  }

  // replay：按序号找回那一条（取全文，不是读侧的截断版），再走同一套 page 方法重放。
  const seq = Number(args.seq);
  if (!Number.isFinite(seq)) return fail('BROWSER_TARGET_INVALID', 'action=replay 需要 seq（历史序号，可从 action=history 取）');

  const entry = await service.observe.entry(kind, seq);
  if (!entry) return fail('BROWSER_TARGET_INVALID', `历史里找不到序号 ${seq} 的操作`, '先用 action=history 确认序号');

  const rawAction = String(entry.action ?? '');
  const method = REPLAYABLE[rawAction];
  if (!method) {
    return fail(
      'BROWSER_TARGET_INVALID',
      `不可重放的动作：${rawAction || '(空)'}`,
      `只允许重放 ${Object.keys(REPLAYABLE).join(' / ')}；其它动作重放可能有外部副作用（截图/下载/改配置）`,
    );
  }

  // 参数从结构化 input 复原（这些动作在记账时保留了可重放字段）
  const input = entry.input ?? {};
  const params = buildReplayParams(method, input);
  const ctxRef = {};
  if (typeof entry.ctx === 'string' && entry.ctx) ctxRef.ctx = entry.ctx;
  if (typeof entry.tab === 'string' && entry.tab) ctxRef.tab = entry.tab;

  const replayed = await service.page[method](ctxRef, params);
  return ok({ replayed: true, action: rawAction, result: replayed ?? null });
}

/** 从记账的 input 复原一次调用的参数（只覆盖白名单动作）。 */
function buildReplayParams(method, input) {
  if (method === 'navigate') {
    return {
      action: input.action ?? 'goto',
      ...(input.url ? { url: input.url } : {}),
      ...(input.scroll ? { scroll: input.scroll } : {}),
      ...(input.waitUntil ? { waitUntil: input.waitUntil } : {}),
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    };
  }
  if (method === 'click') {
    return {
      ...(input.target ? { target: input.target } : {}),
      ...(Number.isFinite(input.x) ? { x: input.x, y: input.y } : {}),
      ...(input.button ? { button: input.button } : {}),
      ...(input.clickCount ? { clickCount: input.clickCount } : {}),
    };
  }
  if (method === 'type') {
    return {
      ...(typeof input.text === 'string' ? { text: input.text } : {}),
      ...(input.key ? { key: input.key } : {}),
      ...(input.target ? { target: input.target } : {}),
    };
  }
  // evaluate
  return {
    ...(typeof input.script === 'string' ? { script: input.script } : {}),
    ...(Array.isArray(input.args) ? { args: input.args } : {}),
  };
}
