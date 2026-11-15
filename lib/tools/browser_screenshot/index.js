/**
 * browser_screenshot —— 截图（契约 §2.13，返回形状见 internal-api §2.3）。
 *
 * 两个产物形态由 savePath 决定：
 *   不给 → 内联 base64（MCP 侧映射成 image content，宿主可直接渲染）
 *   给了 → 落盘 { path, bytes }（能力层负责「必须在下载目录内」「不覆盖已有文件」）
 *
 * 夹取放在工具层：maxWidth/maxHeight 是模型随手填的数，越界会拖垮内核或产出看不出控件的图；
 * 夹取常量与 HTTP 取帧路由共用一份（_internal/limits.mjs），免得两边漂移。
 */

export const description =
  '截图：默认 png、视口范围；fullPage=true 截整页；maxWidth/maxHeight 会夹到安全范围（320–1920 / 240–1200）。不给 savePath 时返回内联 base64 图片（data），给了则落盘（必须在下载目录内、不覆盖已有文件）并返回 path 与 bytes。';

export const parameters = {
  type: 'object',
  properties: {
    format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
    fullPage: { type: 'boolean', default: false },
    maxWidth: { type: 'number' },
    maxHeight: { type: 'number' },
    savePath: { type: 'string', description: '绝对路径；必须落在配置的下载目录内' },
    ctx: { type: 'string' },
    tab: { type: 'string' },
  },
};

import { ok } from '../_internal/result.mjs';
import { clampMaxHeight, clampMaxWidth } from '../_internal/limits.mjs';
import { ctxRefOf, normalizeScreenshot, pageParams } from '../_internal/shape.mjs';

export async function run(args, { service }) {
  const format = args.format === 'jpeg' ? 'jpeg' : 'png';
  const params = pageParams(args);
  // 只在真的给了值时才夹取：没给就让能力层用它自己的默认分辨率，别在这里替它拍一个数。
  if (args.maxWidth !== undefined) params.maxWidth = clampMaxWidth(args.maxWidth);
  if (args.maxHeight !== undefined) params.maxHeight = clampMaxHeight(args.maxHeight);

  const shot = normalizeScreenshot(await service.page.screenshot(ctxRefOf(args), params), { format, savePath: args.savePath ?? '' });
  return ok(shot);
}
