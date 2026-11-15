/**
 * browser_observe —— 观测与回放（契约 §2.15）。
 *
 * 为什么把「读日志」提到工具面：参考实现里观测只有 CLI 面，模型出问题时只能靠宿主转发文件内容，
 * 无法自证「我刚才那次点击到底发生了什么」。四条 action 里 replay 是唯一有副作用的。
 *
 * replay 的 allowlist 只有 navigate/eval/click/type：这三类之外的动作（下载、截图、改配置）
 * 重放一次可能产生外部副作用或凭据泄漏，宁可不支持。
 */

export const description =
  '观测与回放：action=logs 读观测日志尾部（kind=ops/console/network，含 total 全量计数），history 读当前上下文的操作账本（含耗时与成败），replay 按历史序号重放（仅 navigate/eval/click/type），clear 清理日志（keep=保留尾部条数，0=清空）。';

export const parameters = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['logs', 'history', 'replay', 'clear'], default: 'logs' },
    kind: { type: 'string', enum: ['ops', 'console', 'network'], description: 'action=logs/clear 用' },
    lines: { type: 'number', default: 40 },
    keep: { type: 'number', description: 'action=clear 时保留尾部条数（0=清空）' },
    seq: { type: 'number', description: 'action=replay 时必填（历史序号）' },
    ctx: { type: 'string' },
  },
};

import { fail, ok } from '../_internal/result.mjs';
import { clampLogLines } from '../_internal/limits.mjs';

/** 三流名单（与 internal-api §5 一致）；未知 kind 早失败，别让能力层去猜文件名。 */
const KINDS = new Set(['ops', 'console', 'network']);

/** 重放允许的动作 → page 方法名。 */
const REPLAYABLE = {
  navigate: 'navigate',
  goto: 'navigate',
  back: 'navigate',
  forward: 'navigate',
  refresh: 'navigate',
  scroll: 'navigate',
  // 历史里的动作名仍是 eval（对外工具名不变），落到能力层要叫 evaluate（internal-api §2.2）。
  eval: 'evaluate',
  click: 'click',
  type: 'type',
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
  const read = shapeRead(await service.observe.read(kind, { lines: clampLogLines(args.lines) }));

  if (action === 'logs') return ok({ kind, total: read.total, entries: read.entries });

  // history：当前上下文的操作账本。ops 流是唯一带上下文归属的流，按 ctx 过滤（没给就不筛）。
  if (action === 'history') {
    const scoped = args.ctx ? read.entries.filter((entry) => entry?.ctx === undefined || entry.ctx === args.ctx) : read.entries;
    return ok({ kind, entries: scoped });
  }

  // replay：按序号找回那一条，再走同一套 page 方法重放。
  const seq = Number(args.seq);
  if (!Number.isFinite(seq)) return fail('BROWSER_TARGET_INVALID', 'action=replay 需要 seq（历史序号，可从 action=history 取）');

  const entry = read.entries.find((item) => Number(item?.seq) === seq);
  if (!entry) return fail('BROWSER_TARGET_INVALID', `历史里找不到序号 ${seq} 的操作`, '先用 action=history 确认序号');

  const rawAction = String(entry.action ?? entry.op ?? '');
  const method = REPLAYABLE[rawAction];
  if (!method) {
    return fail('BROWSER_TARGET_INVALID', `不可重放的动作：${rawAction || '(空)'}`, `只允许 ${Object.keys(REPLAYABLE).join('/')}；其它动作重放可能有外部副作用`);
  }

  // 重放不重新记账（否则日志会被自己刷屏），所以照抄原调用的 ctx/tab 与参数。
  const ctxRef = {};
  if (typeof entry.ctx === 'string' && entry.ctx) ctxRef.ctx = entry.ctx;
  if (typeof entry.tab === 'string' && entry.tab) ctxRef.tab = entry.tab;
  const params = { ...(entry.args ?? entry.params ?? {}) };
  if (method === 'navigate' && !params.action) params.action = rawAction === 'goto' ? 'goto' : rawAction;

  const replayed = await service.page[method](ctxRef, params);
  return ok({ action, seq, replayed: rawAction, result: replayed ?? null });
}
