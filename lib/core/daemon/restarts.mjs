/**
 * 重启计数落盘（`<root>/daemon-restarts.json`）。
 *
 * 为什么必须落盘：这三个字段的意义就是**跨重启累积**——只存进程内存时，
 * 守护一重启（空闲自杀、手动 stop、崩溃）就归零，调用方又回到"只能靠 startedAt 事后推断"。
 *
 * 写法：读-改-写 + 原子 rename（同进程内可能有多处触发，跨进程也会并发），
 * 文件缺失/损坏一律按 0 处理，绝不因为这份"记账文件"挡住守护启动。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 计数文件的唯一位置（在运行根目录内，不落到项目目录）。 */
export const RESTARTS_FILE_NAME = 'daemon-restarts.json';

export const restartsFile = (root) => join(root, RESTARTS_FILE_NAME);

/** 默认值：没有历史时从 0 开始（字段齐全，调用方不用判 undefined）。 */
function emptyRestarts() {
  return { restartCount: 0, lastRestartAt: null, lastRestartReason: null };
}

/**
 * 读落盘的重启计数；文件缺失/损坏/字段非法都返回 0 基线，不抛错。
 * @param {string} root 运行根目录
 */
export function readRestarts(root) {
  try {
    const file = restartsFile(root);
    if (!existsSync(file)) return emptyRestarts();
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const count = Number(parsed?.restartCount);
    if (!Number.isInteger(count) || count < 0) return emptyRestarts();
    return {
      restartCount: count,
      lastRestartAt: typeof parsed?.lastRestartAt === 'string' ? parsed.lastRestartAt : null,
      lastRestartReason: typeof parsed?.lastRestartReason === 'string' ? parsed.lastRestartReason : null,
    };
  } catch {
    return emptyRestarts();
  }
}

/**
 * 记一次重启：先读回再自增，然后原子写盘。
 * @param {string} root
 * @param {{reason?: string, at?: string}} [info] at 缺省取当前时间（ISO）
 */
export function recordRestart(root, { reason = null, at = null } = {}) {
  const current = readRestarts(root);
  const next = {
    restartCount: current.restartCount + 1,
    lastRestartAt: at ?? new Date().toISOString(),
    lastRestartReason: reason ?? current.lastRestartReason,
  };
  try {
    const file = restartsFile(root);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  } catch {
    /* 写不进去也不能影响守护进程本身；下一次重启会再试 */
  }
  return next;
}
