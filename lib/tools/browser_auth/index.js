/**
 * auth —— 登录态存取（契约 §2.16）。
 *
 * 两条设计取舍（跟着契约走，理由记下来）：
 *   1) 导出格式 `{ exportedAt, cookies }` 只含 cookie 本身，不含 header/请求体——
 *      请求头里的 Authorization / CSRF token 一旦落盘就成了长期有效凭据，比 cookie 危险得多。
 *   2) 导入进**新建上下文**：往当前上下文灌 cookie 会让「这个会话到底是谁」变得不可知，
 *      隔离上下文才是可解释的（用完就关，凭据随上下文消失）。
 */

export const description =
  '登录态存取：action=export 导出当前上下文的 cookie 到文件（0600，省略 path 用配置的默认位置），action=import 从文件导入到新建上下文（url 可选，只注入匹配该 URL 的 cookie）。用于跨会话复用登录态。';

// 工具裸名（前缀由各协议面自己加：MCP 面 → mcp__<server>__auth）。
export const name = 'auth';

export const parameters = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['export', 'import'], default: 'export' },
    path: { type: 'string', description: '绝对路径（0600）；省略则用配置的默认位置' },
    url: { type: 'string', description: 'action=import 时只注入匹配该 URL 的 cookie' },
    ctx: { type: 'string' },
  },
};

import { fail, ok } from '../_internal/result.mjs';

export async function run(args, { service }) {
  const action = args.action ?? 'export';

  if (action === 'export') {
    const result = await service.auth.exportCookies(args.ctx, { path: args.path });
    // 不回传 cookie 内容本身（模型不需要，泄漏面却会扩大一圈），只给计数与落盘位置。
    return ok({
      path: result?.path ?? args.path ?? '',
      count: Number(result?.count ?? (Array.isArray(result?.cookies) ? result.cookies.length : 0)),
      exportedAt: result?.exportedAt ?? null,
    });
  }

  if (typeof args.path !== 'string' || !args.path) {
    return fail('BROWSER_TARGET_INVALID', 'action=import 需要 path（先用 action=export 导出的那个文件）');
  }

  // 合并进新上下文，避免污染调用方正在用的会话（契约 §2.16）。
  const opened = await service.sessions.open({});
  const ctxId = opened?.ctx ?? null;
  const imported = await service.auth.importCookies({ path: args.path, ctxId, url: args.url });

  return ok({
    ctx: ctxId,
    count: Number(imported?.count ?? (Array.isArray(imported?.cookies) ? imported.cookies.length : 0)),
    importedAt: imported?.importedAt ?? null,
  });
}
