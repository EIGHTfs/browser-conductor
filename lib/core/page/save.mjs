/**
 * 落盘路径守卫（截图 / 下载共用）。
 *
 * 规则（契约）：savePath 必须落在配置的下载目录内；**拒绝覆盖已存在文件**。
 * 越界报 BROWSER_SAVE_BLOCKED，且报错文案里不出现绝对路径（内部路径只进日志）。
 */
import { access, constants, mkdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { resolveDownloadDir } from '../config.mjs';
import { BrowserError, ERROR_CODES } from '../errors.mjs';

/** 判定 child 是否在 parent 目录内（同一前缀不算：/a/bc 不在 /a/b 内）。 */
export function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel.length > 0 && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
}

/** 目标文件是否存在（存在即拒绝覆盖）。 */
async function exists(file) {
  try {
    await access(file, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析并校验落盘路径。
 * @param {object} config
 * @param {string|undefined} savePath 省略时由调用方生成文件名
 * @param {{fallbackName?: string, env?: object}} [options]
 * @returns {Promise<string>} 绝对路径
 */
export async function resolveSavePath(config, savePath, { fallbackName } = {}) {
  const downloadDir = resolve(resolveDownloadDir(config));
  const target = resolve(savePath ?? `${downloadDir}${sep}${fallbackName ?? `browser-${Date.now()}.bin`}`);
  if (!isInside(downloadDir, target)) {
    throw new BrowserError(ERROR_CODES.SAVE_BLOCKED, '保存路径超出允许的下载目录', {
      hint: '把 savePath 放到配置的下载目录里，或不传 savePath 让服务自动命名',
    });
  }
  if (await exists(target)) {
    throw new BrowserError(ERROR_CODES.SAVE_BLOCKED, '目标文件已存在，拒绝覆盖', { hint: '换一个文件名' });
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  return target;
}

/** 写盘后回报字节数（调用方需要 bytes 字段）。 */
export async function fileSize(file) {
  const info = await stat(file);
  return info.size;
}
