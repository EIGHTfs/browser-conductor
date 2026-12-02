/**
 * screenshot —— 截图（契约 §2.13，返回形状见 internal-api §2.3）。
 *
 * 两个产物形态由 savePath 决定：
 *   不给 → 内联 base64（MCP 侧映射成 image content，宿主可直接渲染）
 *   给了 → 落盘 { path, bytes }（能力层负责「必须在下载目录内」「不覆盖已有文件」）
 *
 * 夹取放在工具层：maxWidth/maxHeight 是模型随手填的数，越界会拖垮内核或产出看不出控件的图；
 * 夹取常量与 HTTP 取帧路由共用一份（_internal/limits.mjs），免得两边漂移。
 */

export const parameters = {
  type: 'object',
  properties: {
    format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
    fullPage: { type: 'boolean', default: false },
    maxWidth: { type: 'number' },
    maxHeight: { type: 'number' },
    savePath: { type: 'string', description: '绝对路径；必须落在配置的下载目录内' },
    target: {
      type: 'object',
      description: '按元素截图（{by, value}）；不给则截整页/整视口。定位失败直接报错，不退回整页',
      properties: {
        by: { type: 'string', enum: ['css', 'text', 'xpath'] },
        value: { type: 'string' },
      },
      required: ['by', 'value'],
    },
    transparent: {
      type: 'boolean',
      default: false,
      description: '把元素圆角之外的像素变透明（只对 target 生效）。输出强制 png —— jpeg 没有 alpha 通道；结果里的 format 会如实回报',
    },
    ctx: { type: 'string' },
    tab: { type: 'string' },
  },
};

import { ok } from '../result.mjs';
import { clampMaxHeight, clampMaxWidth } from '../limits.mjs';
import { ctxRefOf, normalizeScreenshot, pageParams } from '../shape.mjs';

export async function run(args, { service }) {
  const format = args.format === 'jpeg' ? 'jpeg' : 'png';
  const params = pageParams(args);
  // 只在真的给了值时才夹取：没给就让能力层用它自己的默认分辨率，别在这里替它拍一个数。
  if (args.maxWidth !== undefined) params.maxWidth = clampMaxWidth(args.maxWidth);
  if (args.maxHeight !== undefined) params.maxHeight = clampMaxHeight(args.maxHeight);

  const shot = normalizeScreenshot(await service.page.screenshot(ctxRefOf(args), params), { format, savePath: args.savePath ?? '' });
  return ok(shot);
}
