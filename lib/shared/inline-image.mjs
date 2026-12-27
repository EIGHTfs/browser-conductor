/**
 * 把内联截图（base64）落盘成路径，避免几十万字符的 base64 直接进模型上下文。
 *
 * 为什么在「截图步骤」做，而不只在 DSH 渲染层做：
 * DSH 壳的 output.render 只覆盖 DSH 工具面；MCP 面走的是 stdio 协议的 content 数组，
 * 同样会把 screenshot 的 base64 原样吐给客户端（实测 49,933 字）。
 * 放到步骤层后，两面共用同一条落盘逻辑，render 层只保留兜底。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const INLINE_IMAGE_MIN_CHARS = 256;   // 比这还小的 data 不可能是真截图，不值得落盘
const SCREENSHOT_DIR_FALLBACK = 'dsh-screenshots';

/** 把 `{ mimeType: 'image/*', data: <base64> }` 落盘，返回带 path 的同形对象；失败也不回吐 base64。 */
export function saveInlineImage(shot, { downloadDir, counter }) {
  const dropData = () => {
    const { data: _dropped, ...rest } = shot;
    return rest;
  };
  try {
    const targetDir = downloadDir ? path.join(downloadDir, SCREENSHOT_DIR_FALLBACK) : path.join(os.tmpdir(), SCREENSHOT_DIR_FALLBACK);
    fs.mkdirSync(targetDir, { recursive: true });
    const extension = shot.mimeType === 'image/jpeg' ? 'jpg' : 'png';
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    // 同一次调用里可能有多张图，用计数避免互相覆盖
    const serial = counter.value++;
    const targetPath = path.join(targetDir, `screenshot-${stamp}-${serial}.${extension}`);
    fs.writeFileSync(targetPath, Buffer.from(shot.data, 'base64'));
    return { ...dropData(), path: targetPath, offloaded: true };
  } catch {
    return {
      ...dropData(),
      offloaded: false,
      hint: '内联截图无法落盘；需要看图请传 savePath 指定保存路径后重试',
    };
  }
}

/** 递归把结果里的内联截图换掉（只认截图那层形状，不搬任意 base64 字段）。 */
export function offloadInlineImages(node, options) {
  if (Array.isArray(node)) return node.map((item) => offloadInlineImages(item, options));
  if (!node || typeof node !== 'object') return node;

  const looksLikeScreenshot = typeof node.data === 'string'
    && typeof node.mimeType === 'string'
    && node.mimeType.startsWith('image/')
    && node.data.length >= INLINE_IMAGE_MIN_CHARS;
  if (looksLikeScreenshot) return saveInlineImage(node, options);

  const rewritten = {};
  for (const [key, child] of Object.entries(node)) rewritten[key] = offloadInlineImages(child, options);
  return rewritten;
}
