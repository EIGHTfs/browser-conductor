/**
 * status —— 只读状态与控制面（契约 §2.1）。
 *
 * 两个 action 来源不同：state 是「守护状态 + 上下文清单」的合并快照，
 * challenge 是「当前页有没有人机校验」的状态查询——它本质是查询而不是动作，
 * 契约把它并进 status，因为它本质是查询而不是动作。
 *
 * 注意：**绝不回传 token**。BROWSER 面的 token 是能操控浏览器的凭据（含读 cookie），
 * 只允许落在 0600 状态文件与 HTTP 层的校验逻辑里，工具面只告诉调用方「是否要求凭据」。
 */

export const description =
  '只读状态面：action=state 看守护进程/内核版本/上下文与标签清单/空闲倒计时/下载目录名/观测开关；action=challenge 判断当前页是否被人机校验（Cloudflare/reCAPTCHA/hCaptcha/Turnstile）挡住；action=setViewport 改分辨率（返回 viewport/requested/clamped/dpr/screen）。';

// 工具裸名（前缀由各协议面自己加：MCP 面 → mcp__<server>__status）。
export const name = 'status';

export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['state', 'challenge', 'setViewport'], default: 'state' },
    width: { type: 'number', description: 'action=setViewport 时必填（320–1920，低于 640 按 640 兜底）' },
    height: { type: 'number', description: 'action=setViewport 时必填（240–1200，低于 360 按 360 兜底）' },
    ctx: { type: 'string', description: '上下文 id（challenge 用；省略=最近活跃）' },
    tab: { type: 'string', description: '标签 id（challenge 用）' },
  },
};

import { ok } from '../_internal/result.mjs';
import { basenameOnly, ctxRefOf, readConfigSnapshot, requireServiceMethod, stripPathsDeep, summarizeContexts } from '../_internal/shape.mjs';

/** challenge 的返回收敛成契约 §2.1 的三个字段，能力层多给的东西不外泄。 */
function normalizeChallenge(raw) {
  return {
    blocked: raw?.blocked === true,
    kind: typeof raw?.kind === 'string' ? raw.kind : null,
    markers: Array.isArray(raw?.markers) ? raw.markers.filter((item) => typeof item === 'string') : [],
  };
}

export async function run(args, { service }) {
  if (args.action === 'setViewport') {
    // 立刻作用于当前活动页，并写回配置（新上下文沿用）
    const changed = await service.page.setViewport({ ctx: args.ctx }, { width: args.width, height: args.height });
    // 透传能力层给的全部信息：requested（原始请求）/ dpr / screen —— 只有 clamped 布尔看不出"被夹了多少"
    return ok({
      action: 'setViewport',
      viewport: changed.viewport,
      requested: changed.requested,
      clamped: changed.clamped,
      dpr: changed.dpr,
      screen: changed.screen,
    });
  }

  if (args.action === 'challenge') {
    const challenge = requireServiceMethod(service, 'page.challenge');
    return ok(normalizeChallenge(await challenge(ctxRefOf(args), {})));
  }

  // 三路并行：运行时状态（status）、上下文清单（sessions）、配置快照（config）。
  // 配置类字段（maxTabs/downloadDir/观测开关/viewport）**不在 status 里**（internal-api §0.1 裁决）。
  const [daemon, contexts, cfg] = await Promise.all([
    typeof service?.daemon?.status === 'function' ? service.daemon.status() : null,
    typeof service?.sessions?.list === 'function' ? service.sessions.list() : [],
    Promise.resolve(readConfigSnapshot(service)),
  ]);

  // 深度脱敏：daemon.status() 里有内核绝对路径等本机信息，工具面不该吐出去。
  const safe = stripPathsDeep(daemon ?? {});
  const settings = cfg ?? {};

  return ok({
    daemon: {
      running: safe.running === true,
      pid: safe.pid ?? null,
      browserPid: safe.browserPid ?? null,
      port: safe.port ?? null,
      kernel: safe.kernel ?? '',
      kernelKind: safe.kernelKind ?? '',
      browserVersion: safe.browserVersion ?? null,
      startedAt: safe.startedAt ?? null,
      connections: Number(safe.connections ?? 0),
      // 「是否要求 token」是**设计事实**（HTTP/MCP 面永远要凭据），不是「此刻有没有 token」：
      // 用后者的话，守护没起来时会报成「不需要凭据」，把安全语义说反。
      tokenRequired: true,
      // 当场可判的重启信息：调用方不该靠比较 startedAt 去猜「是不是刚重启过」。
      // 三字段由能力层维护（internal-api §2.3），这里只是白名单透传，默认值与 core 保持一致。
      restartCount: Number(safe.restartCount ?? 0),
      lastRestartAt: typeof safe.lastRestartAt === 'string' ? safe.lastRestartAt : null,
      lastRestartReason: typeof safe.lastRestartReason === 'string' ? safe.lastRestartReason : null,
    },
    contexts: summarizeContexts(contexts),
    idleMs: Number(safe.idleMs ?? settings.idleMs ?? 0),
    maxTabs: settings.maxTabs ?? null,
    // 契约要求给「下载目录」，HTTP 面禁止绝对路径；两个面同源，统一只回目录名。
    downloadDir: basenameOnly(settings.downloadDir ?? ''),
    observe: { ops: true, console: settings.captureConsole !== false, network: settings.captureNetwork !== false },
    ...(settings.viewport ? { viewport: settings.viewport } : {}),
  });
}
