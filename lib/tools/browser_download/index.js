/**
 * browser_download —— 下载（契约 §2.14）。
 *
 * 与宿主侧 fetch 的区别：下载在**浏览器上下文里**发起，带该上下文的 cookie 与登录态，
 * 所以需要登录的目标站也能下（参考实现里就是这么做的）。
 *
 * 落盘校验（必须在下载目录内、不覆盖已有文件）属能力层——只有它知道配置的下载目录，
 * 也只有它能保证「先到先得」的原子性。工具层只拦无意义调用。
 */

export const description =
  '在浏览器上下文里下载一个 URL 到本地（带该上下文的 cookie 与登录态），落盘路径必须在下载目录内且不覆盖已有文件；返回 path / bytes / contentType。';

export const parameters = {
  type: 'object',
  properties: {
    url: { type: 'string' },
    savePath: { type: 'string', description: '绝对路径；必须落在下载目录内；不覆盖已有文件' },
    ctx: { type: 'string' },
  },
};

import { fail, ok } from '../_internal/result.mjs';

export async function run(args, { service }) {
  if (typeof args.url !== 'string' || args.url.trim() === '') {
    return fail('BROWSER_TARGET_INVALID', 'url 不能为空', '要下「点击后才触发」的文件，先 browser_click，再用 browser_observe 看 ops 日志里的落盘记录');
  }

  // download 只吃 ctx（没有 tab 维度：下载挂在上下文上，与当前标签无关）。
  const ctxRef = typeof args.ctx === 'string' && args.ctx ? { ctx: args.ctx } : {};
  const result = await service.page.download(ctxRef, { url: args.url, savePath: args.savePath });

  return ok({
    path: result?.path ?? args.savePath ?? '',
    bytes: Number(result?.bytes ?? 0),
    contentType: result?.contentType ?? '',
  });
}
