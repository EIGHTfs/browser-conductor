/**
 * 落盘路径解析（截图 / 下载共用）。
 *
 * 路径约束是**可选**的：默认允许任意绝对路径（调用方想存哪就存哪）。
 * 需要限制时由配置 `restrictSavePath: true` 或单次调用传 `restrictSavePath` 开启，
 * 开启后越界报 BROWSER_SAVE_BLOCKED。
 *
 * 覆盖保护**始终生效**：目标文件已存在就拒绝（防误覆盖），这条与路径约束无关。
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
 * 解析落盘路径。
 * @param {object} config
 * @param {string|undefined} savePath 省略时落到下载目录并自动命名
 * @param {{fallbackName?: string, restrictSavePath?: boolean}} [options]
 *        `restrictSavePath` 显式传了就按它；没传则看配置（配置也没有 = 不限制）
 * @returns {Promise<string>} 绝对路径
 */
export async function resolveSavePath(config, savePath, { fallbackName, restrictSavePath } = {}) {
  const downloadDir = resolve(resolveDownloadDir(config));
  const restricted = restrictSavePath ?? config?.restrictSavePath === true;
  const target = resolve(savePath ?? `${downloadDir}${sep}${fallbackName ?? `browser-${Date.now()}.bin`}`);

  // 只有显式开启限制时才校验目录；默认放行任意绝对路径
  if (restricted && !isInside(downloadDir, target)) {
    // 报错里直接给出允许的绝对目录：否则调用方只能去翻进程环境变量才知道真值是什么，
    // 「知道被拒但不知道往哪放」是最消耗耐心的一类报错。
    throw new BrowserError(ERROR_CODES.SAVE_BLOCKED, '保存路径超出允许的下载目录（当前开启了路径约束）', {
      hint: `允许的目录：${downloadDir}；也可以关掉 restrictSavePath、或不传 savePath 让服务自动命名`,
    });
  }
  // 覆盖保护与路径约束无关：任何模式下都不覆盖已有文件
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
