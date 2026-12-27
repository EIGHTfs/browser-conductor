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
  // 未知参数直接报错，不静默忽略。静默忽略的后果很严重：传 `selector` 这种不存在的参数时
  // 会「成功」返回整页图，调用方以为截到了元素 —— 错的图比报错更难发现。
  additionalProperties: false,
  properties: {
    format: { type: 'string', enum: ['png', 'jpeg'], default: 'png' },
    fullPage: { type: 'boolean', default: false },
    maxWidth: { type: 'number' },
    maxHeight: { type: 'number' },
    savePath: { type: 'string', description: '绝对路径；默认不限制目录（配置 restrictSavePath 可开启约束）' },
    restrictSavePath: {
      type: 'boolean',
      description: '把 savePath 限制在下载目录内；不传则按配置（配置默认也不限制）',
    },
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
    redact: {
      type: 'array',
      description: '要打码的目标列表（`{by, value}`，与 target 同格式）。截图前临时盖住，截完立刻移除；任一目标定位失败会直接报错（漏打等于泄露隐私）',
      items: {
        type: 'object',
        properties: {
          by: { type: 'string', enum: ['css', 'text', 'xpath'] },
          value: { type: 'string' },
        },
        required: ['by', 'value'],
      },
    },
    redactMode: {
      type: 'string',
      enum: ['blur', 'solid'],
      default: 'blur',
      description: 'blur 用背景模糊（保留轮廓）；solid 用纯黑色块（彻底看不出内容）',
    },
    mask: {
      type: 'array',
      description: '`redact` 的别名（两种写法都认），要打码的目标列表',
      items: {
        type: 'object',
        properties: {
          by: { type: 'string', enum: ['css', 'text', 'xpath'] },
          value: { type: 'string' },
        },
        required: ['by', 'value'],
      },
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
  // 没给 savePath 时把内联 base64 落盘成路径，避免 DSH 壳与 MCP 面把几十万字符塞进上下文
  // （两面共用同一步骤；DSH 壳的 renderToolResult 仅作兜底）
  if (typeof shot?.data === 'string' && shot.data.length >= 256) {
    const { offloadInlineImages } = await import('../../../shared/inline-image.mjs');
    return ok(offloadInlineImages(shot, {
      downloadDir: service.config?.().snapshot?.().downloadDir ?? '',
      counter: { value: 0 },
    }));
  }
  return ok(shot);
}
