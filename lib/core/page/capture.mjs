/**
 * 截图与下载。
 *
 * 契约（docs/internal-api.md §2.3）：
 *   截图 → { format, mimeType, width, height, data? | path?+bytes? }
 *   data 只在未给 savePath 时出现；给了 savePath 就必须落在下载目录内且不覆盖已有文件。
 * 下载保留上下文 cookie 与登录态（走 context.request，不另开裸 HTTP 请求）。
 */
import { writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { BrowserError, ERROR_CODES } from '../errors.mjs';
import { withRedactions } from './redact.mjs';
import { applyRoundedMask } from './rounded.mjs';
import { resolveSavePath, fileSize } from './save.mjs';
import { locate } from './target.mjs';

/**
 * 内联 base64 超过这个体积就提示改用 savePath。
 * 经验值：约 100KB 的 PNG base64 后接近 140K 字符，足以把一个会话的上下文吃掉相当一块。
 */
const LARGE_INLINE_WARN_BYTES = 100 * 1024;

/** PNG：IHDR 紧随 8 字节签名 + 4 字节长度 + 4 字节类型，宽高各 4 字节大端。 */
function pngSize(buffer) {
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/** JPEG：扫描段，找 SOF0/SOF2（0xC0/0xC2）读宽高。 */
function jpegSize(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    const length = buffer.readUInt16BE(offset + 2);
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
    }
    offset += 2 + length;
  }
  return null;
}

/** 真实像素尺寸（读文件头，不依赖驱动自报）。 */
export function imageSize(buffer) {
  return pngSize(buffer) ?? jpegSize(buffer) ?? { width: 0, height: 0 };
}

/**
 * 单帧截图。给了 savePath 就落盘并回 path/bytes，否则回 base64 data。
 * @param {{driver: object, config: object}} deps
 * @param {{page: object}} ref
 */
export async function screenshotOp(deps, ref, params = {}) {
  // JPEG 没有 alpha 通道：要求圆角透明时静默改 PNG，并在结果里如实报实际格式，
  // 不猜调用方意图、也不返回一张「以为透明其实白底」的图。
  const wantsTransparent = params.transparent === true;
  const requested = params.format === 'jpeg' ? 'jpeg' : 'png';
  const format = wantsTransparent && requested === 'jpeg' ? 'png' : requested;

  let shot;
  let clip = null;

  // 打码覆盖层只在截图那一下存在：进 withRedactions 之前插、截完立刻摘。
  // 圆角遮罩放在打码之后（它只处理像素，不关心页面现状）。
  const captureOnce = async () => {
    let captured;
    if (params.target) {
      // 按元素截图：定位失败直接抛出（不能悄悄退回整页，那样调用方拿到的是错的图）
      const located = await locate(ref.page, params.target);
      captured = await deps.driver.elementScreenshot(located.locator, { format, quality: params.quality });
      clip = await located.locator.boundingBox().catch(() => null);
      if (wantsTransparent) {
        // 圆角遮罩失败会原样返回入参，不会让截图整体失败
        captured = { ...captured, buffer: await applyRoundedMask(ref.page, located.locator, captured.buffer) };
      }
    } else {
      captured = await deps.driver.screenshot(ref.page, {
        format,
        fullPage: params.fullPage === true,
        maxWidth: params.maxWidth,
        maxHeight: params.maxHeight,
        quality: params.quality,
      });
    }
    return captured;
  };

  // 打码目标：`redact` 是正式名，`mask` 是别名（两种写法都认，避免调用方因为名字记错而漏打码）
  const redactTargets = params.redact ?? params.mask;
  shot = await withRedactions(ref.page, redactTargets, params.redactMode, captureOnce);

  const size = imageSize(shot.buffer);
  const base = { format, mimeType: shot.mimeType, width: size.width, height: size.height };
  // 如实标注这次是否真做了圆角透明（失败降级时 transparent 为 false，调用方不会误判）
  if (params.target) base.element = params.target;
  if (wantsTransparent) base.transparent = format === 'png';
  if (clip) base.clip = { x: clip.x, y: clip.y, width: clip.width, height: clip.height };

  if (params.savePath) {
    const target = await resolveSavePath(deps.config, params.savePath, {
      fallbackName: `screenshot-${Date.now()}.${format}`,
      restrictSavePath: params.restrictSavePath,
    });
    await writeFile(target, shot.buffer, { mode: 0o600 });
    return { ...base, path: target, bytes: shot.buffer.length };
  }

  // 不给 savePath 就内联 base64 —— 大图会显著吃调用方的上下文，明确提示它换 savePath。
  // 只提示不改行为：内联是合法用法（小图、或调用方就是要字节）。
  const inline = { ...base, data: shot.buffer.toString('base64') };
  if (shot.buffer.length > LARGE_INLINE_WARN_BYTES) {
    inline.hint = `图片 ${Math.round(shot.buffer.length / 1024)}KB，base64 内联会占用较多上下文；建议传 savePath 只拿路径`;
  }
  return inline;
}

/** 从 URL 推出默认文件名（去掉 query）。 */
function defaultNameFrom(url) {
  try {
    const name = basename(new URL(url).pathname);
    return name && name !== '/' ? decodeURIComponent(name) : `download-${Date.now()}.bin`;
  } catch {
    return `download-${Date.now()}.bin`;
  }
}

/**
 * 下载并落盘：走上下文的 request 客户端（自带 cookie/登录态），不覆盖已有文件。
 * @param {{config: object}} deps
 * @param {{page: object, record: object}} ref
 */
export async function downloadOp(deps, ref, params = {}) {
  if (!params.url) throw new BrowserError(ERROR_CODES.TARGET_INVALID, 'download 需要 url');
  if (!ref.record?.context?.request) {
    throw new BrowserError(ERROR_CODES.DOWNLOAD_FAILED, '当前上下文不支持带登录态的下载');
  }
  const target = await resolveSavePath(deps.config, params.savePath, {
    fallbackName: defaultNameFrom(params.url),
    restrictSavePath: params.restrictSavePath,
  });
  let response;
  try {
    response = await ref.record.context.request.get(params.url, { timeout: params.timeoutMs ?? 60_000 });
  } catch (error) {
    throw new BrowserError(ERROR_CODES.DOWNLOAD_FAILED, error instanceof Error ? error.message.split('\n')[0] : String(error), {
      cause: error,
    });
  }
  if (!response.ok()) {
    throw new BrowserError(ERROR_CODES.DOWNLOAD_FAILED, `下载失败：HTTP ${response.status()}`);
  }
  const body = await response.body();
  await writeFile(target, body, { mode: 0o600 });
  return {
    path: target,
    bytes: await fileSize(target),
    contentType: response.headers()['content-type'] ?? null,
  };
}
