/**
 * 状态文件与就绪探测（守护进程与调用方共用的小工具）。
 *
 * 状态文件是守护进程唯一对外的「握手点」：里面有公开端口、内部端口、token 与两个 pid。
 * 权限必须 0600（token 就是访问公开端口的凭据）。
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { stateFile } from '../config.mjs';

/** 读状态文件（缺失/损坏返回 null，调用方按「没在跑」处理）。 */
export function readState(root) {
  const file = stateFile(root);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** 写状态文件（0600 一次性原子写；失败直接抛，启动必须因此失败）。 */
export function writeState(root, state) {
  writeFileSync(stateFile(root), JSON.stringify(state, null, 2), { mode: 0o600 });
  return state;
}

export const clearState = (root) => rmSync(stateFile(root), { force: true });

/** pid 是否还活着（信号 0 探测；对任何同 uid 进程都返回 true，所以不能单独当身份校验用）。 */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 端口是否空闲（用于给内核挑内部端口）。 */
export function portFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

/** 从 base 往后找第一个空闲端口。 */
export async function pickPort(base, { span = 500, host = '127.0.0.1' } = {}) {
  for (let offset = 0; offset < span; offset += 1) {
    const port = base + offset;
    if (await portFree(port, host)) return port;
  }
  throw new Error(`从 ${base} 起找不到空闲端口`);
}

/**
 * 走（代理）端口探一次 CDP 元数据；不可达或状态码不对返回 null。
 * 这是「健康检查」的唯一实现：内核就绪与代理转发都用它判。
 */
export async function probeVersion(port, { timeoutMs = 2000, token } = {}) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    });
    if (!response.ok) return null;
    const json = await response.json();
    return json && typeof json === 'object' ? json : null;
  } catch {
    return null;
  }
}

/** 轮询直到 predicate 返回真值或超时。 */
export async function waitUntil(predicate, { timeoutMs = 25_000, intervalMs = 150 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    // 注意：这里不能 unref —— CLI 的生命周期就靠这个定时器撑着，
    // unref 后事件循环一空，进程会在等到就绪之前静默 exit 0。
    await new Promise((resolve) => {
      setTimeout(resolve, intervalMs);
    });
  }
  return null;
}
