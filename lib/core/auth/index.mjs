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

/**
 * 单个 origin 的 localStorage 导出上限。
 * 登录态正常是几条到几十条；上万条通常意味着抓到了不该抓的业务缓存（列表数据、图片 base64 之类），
 * 既拖慢导出也没有恢复价值，所以超限截断并**显式标记 truncated**，不静默丢。
 */
const MAX_ORIGIN_ENTRIES = 200;
const MAX_ORIGIN_BYTES = 64 * 1024;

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
  // origins 是后来加的（origin 级 localStorage）：老文件没有这一段时按空处理，不报错
  const rawOrigins = Array.isArray(parsed?.origins) ? parsed.origins : [];
  const origins = rawOrigins.filter((item) => typeof item?.origin === 'string' && item.localStorage && typeof item.localStorage === 'object');
  return { cookies, origins };
}

/**
 * 按 origin 注入 localStorage。
 *
 * 为什么要按 origin 分组：localStorage 是 **per-origin** 的，混在一个页面里写等于写错站点。
 * 对每个 origin，若活动页正好在那，就地写；否则开一个临时页导航过去写，写完关掉。
 * 结束后回到原来的活动页（导航行为由调用方决定）。
 */
async function restoreOrigins(ref, origins, log) {
  const injected = [];
  const skipped = [];
  const activePage = ref.page;
  const activeOrigin = await readOriginSnapshot(activePage).then((snapshot) => snapshot?.origin ?? null);
  for (const item of origins) {
    if (item.origin === activeOrigin) {
      await restoreOrigin(activePage, item.localStorage).catch((error) => skipped.push({ origin: item.origin, reason: error.message }));
      injected.push(item.origin);
      continue;
    }
    let temp = null;
    try {
      temp = await ref.record.context.newPage();
      await temp.goto(item.origin, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      await restoreOrigin(temp, item.localStorage);
      injected.push(item.origin);
    } catch (error) {
      log(`恢复 ${item.origin} 的 localStorage 失败：${error.message}`);
      skipped.push({ origin: item.origin, reason: error.message.split('\n')[0] });
    } finally {
      await temp?.close().catch(() => {});
    }
  }
  return { injected, skipped };
}

/** 读一个页面的 origin 与 localStorage 全量（页内执行，只读，不改页面状态）。 */
async function readOriginSnapshot(page) {
  try {
    return await page.evaluate(() => {
      const origin = location.origin;
      if (!origin || origin === 'null') return null;
      const entries = {};
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key !== null) entries[key] = localStorage.getItem(key);
      }
      return { origin, entries };
    });
  } catch {
    // 页面可能已关闭或在导航中：跳过这个页面，不让导出整体失败
    return null;
  }
}

/**
 * 收集当前上下文**真实访问过**的 origin（按 origin 归并）。故意不枚举"所有 origin"：
 * 那既做不到也不该做——只导出当前上下文里真的打开过的站点。
 */
async function collectOrigins(context, log) {
  const byOrigin = new Map();
  for (const page of context.pages()) {
    const snapshot = await readOriginSnapshot(page);
    if (!snapshot || Object.keys(snapshot.entries).length === 0) continue;
    byOrigin.set(snapshot.origin, { ...(byOrigin.get(snapshot.origin) ?? {}), ...snapshot.entries });
  }
  const origins = [];
  let truncatedOverall = false;
  for (const [origin, entries] of byOrigin.entries()) {
    const { kept, truncated } = capOriginEntries(entries);
    if (truncated) {
      truncatedOverall = true;
      log(`origin ${origin} 的 localStorage 超过上限，已截断`);
    }
    origins.push({ origin, localStorage: kept, ...(truncated ? { truncated: true } : {}) });
  }
  return { origins, truncated: truncatedOverall };
}

/** 按「条数 + 字节」双上限裁剪；返回保留项与是否截断。 */
function capOriginEntries(entries) {
  const kept = {};
  let bytes = 0;
  let count = 0;
  for (const [key, value] of Object.entries(entries)) {
    const size = Buffer.byteLength(key) + Buffer.byteLength(String(value ?? ''));
    if (count >= MAX_ORIGIN_ENTRIES || bytes + size > MAX_ORIGIN_BYTES) {
      return { kept, truncated: true };
    }
    kept[key] = value;
    bytes += size;
    count += 1;
  }
  return { kept, truncated: false };
}

/** 把某个 origin 的 localStorage 写回页面。 */
function restoreOrigin(page, entries) {
  return page.evaluate((payload) => {
    localStorage.clear();
    for (const [key, value] of Object.entries(payload)) localStorage.setItem(key, value);
    return Object.keys(payload).length;
  }, entries);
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
      // localStorage 也要导：现代站点把 JWT 之类放 localStorage，只导 cookie 会漏一半登录态
      const { origins, truncated } = await collectOrigins(ref.record.context, log);
      const payload = { exportedAt: new Date().toISOString(), cookies, origins };
      await writeFile(target, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      log(`导出 ${cookies.length} 条 cookie、${origins.length} 个 origin 的 localStorage`);
      return { path: target, count: cookies.length, origins: origins.length, truncated };
    },

    /** 导入 cookie：默认注入到新建上下文（隔离），给了 ctxId 才写进该上下文。 */
    async importCookies({ path, ctxId, url } = {}) {
      if (!path) throw new BrowserError(ERROR_CODES.TARGET_INVALID, 'importCookies 需要 path');
      const { cookies: all, origins } = await readCookieFile(path);
      const cookies = url ? all.filter((cookie) => matchesUrl(cookie, url)) : all;
      const targetCtx = ctxId ?? (await sessions.open()).ctx;
      const ref = await sessions.resolveRef({ ctx: targetCtx });
      // 顺序：先注 cookie（localStorage 的注入需要目标 origin 可达，cookie 可能决定鉴权）
      await ref.record.context.addCookies(cookies);
      const { injected, skipped } = await restoreOrigins(ref, origins, log);
      // 最后回到目标页（调用方给了 url 就导航回去）
      if (url) await ref.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch((error) => log(`回到目标页失败：${error.message}`));
      return { count: cookies.length, ctx: ref.ctx, origins: injected.length, skipped };
    },
  };
}
