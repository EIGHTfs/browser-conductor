/**
 * browser_status —— 只读状态与控制面（契约 §2.1）。
 *
 * 两个 action 的来源不同：state 是「守护 + 上下文清单」的合并快照，
 * challenge 是「当前页有没有人机校验」的状态查询——后者在参考实现里是独立工具，
 * 契约把它并进 status，因为它是查询而不是动作。
 */

export const description =
  '只读状态面：action=state 看守护进程/内核/上下文与标签清单/空闲倒计时/下载目录/观测开关；action=challenge 判断当前页是否被人机校验（Cloudflare/reCAPTCHA 等）挡住。';

export const parameters = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['state', 'challenge'], default: 'state' },
    ctx: { type: 'string', description: '上下文 id（challenge 用；省略=最近活跃）' },
    tab: { type: 'string', description: '标签 id（challenge 用）' },
  },
};

import { ok } from '../_internal/result.mjs';
import { ctxRefOf, basenameOnly, pickTabId, requireServiceMethod, stripPathsDeep, summarizeContexts } from '../_internal/shape.mjs';

/** challenge 的返回必须收敛成契约 §2.1 的三字段，能力层多给的东西不外泄。 */
function normalizeChallenge(raw) {
  const kind = typeof raw?.kind === 'string' ? raw.kind : null;
  return {
    blocked: raw?.blocked === true,
    kind,
    markers: Array.isArray(raw?.markers) ? raw.markers.filter((item) => typeof item === 'string') : [],
  };
}

export async function run(args, { service }) {
  if (args.action === 'challenge') {
    // 能力层若还没提供 page.challenge，这里显式报「能力层缺口」而不是 TypeError（见开工报告缺口 2）。
    const challenge = requireServiceMethod(service, 'page.challenge');
    return ok(normalizeChallenge(await challenge(ctxRefOf(args), {})));
  }

  // 并行取两处数据：守护状态与上下文清单来自不同域，串行会让 status 慢一倍。
  const [daemonStatus, contextList] = await Promise.all([
    typeof service?.daemon?.status === 'function' ? service.daemon.status() : null,
    typeof service?.sessions?.list === 'function' ? service.sessions.list() : [],
  ]);

  const daemon = stripPathsDeep(daemonStatus ?? {});
  return ok({
    daemon: {
      pid: daemon.pid ?? null,
      port: daemon.port ?? null,
      kernel: daemon.kernel ?? daemon.kernelVersion ?? null,
      tokenRequired: daemon.tokenRequired !== false,
    },
    contexts: summarizeContexts(contextList),
    idleMs: daemon.idleMs ?? null,
    maxTabs: daemon.maxTabs ?? null,
    // 契约 §2.1 要求给「下载目录」，但同一条数据在 HTTP 面禁止出现绝对路径（redesign 二·六 3），
    // 两个面同源，所以工具面也统一只回目录名。
    downloadDir: basenameOnly(daemonStatus?.downloadDir ?? ''),
    observe: {
      ops: true,
      console: daemon.captureConsole !== false,
      network: daemon.captureNetwork !== false,
    },
    ...(pickTabId(daemonStatus) ? { activeTab: pickTabId(daemonStatus) } : {}),
  });
}
