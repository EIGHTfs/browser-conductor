/**
 * 登录态存取：cookie 导出/导入。
 *
 * 契约（contract-proposal 2.16）：导出格式 `{ exportedAt, cookies: [...] }`，文件权限 0600、
 * **拒绝覆盖已有文件**；导入默认注入到**新建上下文**（避免污染现有会话），给了 ctxId 才写进该上下文。
 *
 * 导出的 cookie 是凭据：只写文件、不回显、不进日志。
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveDownloadDir } from '../config.mjs';
import { BrowserError, ERROR_CODES } from '../errors.mjs';

const DEFAULT_COOKIE_FILE = 'cookies.json';

/** 只保留稳定字段，避免把内部噪声（partitionKey 之类）写进文件。 */
function stableCookie(cookie) {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    expires: cookie.expires,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
    ...(cookie.url ? { url: cookie.url } : {}),
  };
}

/** 只注入匹配该 URL 的 cookie（domain 后缀匹配）。 */
function matchesUrl(cookie, url) {
  try {
    const host = new URL(url).hostname;
    const domain = String(cookie.domain ?? '').replace(/^\./, '');
    return domain.length > 0 ? host === domain || host.endsWith(`.${domain}`) : true;
  } catch {
    return true;
  }
}

/** 读 cookie 文件并取出数组（两种形状都接受：裸数组或 { cookies }）。 */
async function readCookieFile(path) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    throw new BrowserError(ERROR_CODES.INTERNAL, `读不到 cookie 文件：${reason}`);
  }
  const cookies = Array.isArray(parsed) ? parsed : parsed?.cookies;
  if (!Array.isArray(cookies)) throw new BrowserError(ERROR_CODES.INTERNAL, 'cookie 文件格式不对（缺少 cookies 数组）');
  return cookies;
}

/**
 * @param {{sessions: object, config: object, log?: Function}} deps
 */
export function createAuthApi({ sessions, config, log = () => {} }) {
  return {
    /** 导出某个上下文的 cookie 到文件（0600，不覆盖已有文件）。 */
    async exportCookies(ctxId, { path } = {}) {
      const ref = await sessions.resolveRef({ ctx: ctxId });
      const target = path ?? join(resolveDownloadDir(config), DEFAULT_COOKIE_FILE);
      if (existsSync(target)) {
        throw new BrowserError(ERROR_CODES.SAVE_BLOCKED, 'cookie 文件已存在，拒绝覆盖', { hint: '换一个 path' });
      }
      const cookies = (await ref.record.context.cookies()).map(stableCookie);
      const payload = { exportedAt: new Date().toISOString(), cookies };
      await writeFile(target, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      log(`导出 ${cookies.length} 条 cookie`);
      return { path: target, count: cookies.length };
    },

    /** 导入 cookie：默认注入到新建上下文（隔离），给了 ctxId 才写进该上下文。 */
    async importCookies({ path, ctxId, url } = {}) {
      if (!path) throw new BrowserError(ERROR_CODES.TARGET_INVALID, 'importCookies 需要 path');
      const all = await readCookieFile(path);
      const cookies = url ? all.filter((cookie) => matchesUrl(cookie, url)) : all;
      const targetCtx = ctxId ?? (await sessions.open()).ctx;
      const ref = await sessions.resolveRef({ ctx: targetCtx });
      await ref.record.context.addCookies(cookies);
      return { count: cookies.length, ctx: ref.ctx };
    },
  };
}
