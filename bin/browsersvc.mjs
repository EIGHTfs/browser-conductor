#!/usr/bin/env node
/**
 * browsersvc —— 浏览器守护进程 CLI。
 *
 *   browsersvc start|stop|status|restart [--port=9333] [--root=...] [--idle-ms=300000]
 *              [--internal-port-base=9300] [--max-tabs=5] [--viewport=1920x1080]
 *              [--kernel=...] [--wrapper=...] [--start-timeout=25000] [--max-restarts=5]
 *              [--force]
 *   browsersvc run        # 前台跑守护进程（start 内部就是这么拉起的）
 *   browsersvc logs [--lines=60]
 *
 * 退出码：0 成功 / 1 操作失败（未运行、启动失败、身份校验拒绝）/ 2 参数不合法。
 * 所有输出都是 JSON（人看和脚本读同一份，不再维护第二套格式）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { parseNumber, resolveConfig, logFile } from '../lib/core/config.mjs';
import { daemonStatus, restartDaemon, startDaemon, stopDaemon } from '../lib/core/daemon/index.mjs';
import { runSupervisor } from '../lib/core/daemon/supervisor.mjs';

/** CLI 短横线参数 → 配置键。加参数只改这张表。 */
const FLAG_TO_KEY = Object.freeze({
  port: 'port',
  root: 'root',
  'idle-ms': 'idleMs',
  'stale-idle-ms': 'staleIdleMs',
  'max-connection-ms': 'maxConnectionMs',
  'internal-port-base': 'internalPortBase',
  'max-tabs': 'maxTabs',
  'max-restarts': 'maxRestarts',
  'start-timeout': 'startTimeoutMs',
  viewport: 'viewport',
  kernel: 'kernel',
  wrapper: 'wrapper',
  'user-data-dir': 'userDataDir',
  'download-dir': 'downloadDir',
});

const USAGE = 'browsersvc start|stop|status|restart|run|logs [--root=...] [--port=9333] [--idle-ms=300000] [--stale-idle-ms=900000] [--max-connection-ms=600000] [--internal-port-base=9300] [--max-tabs=5] [--viewport=1920x1080] [--kernel=...] [--wrapper=...] [--start-timeout=25000] [--max-restarts=5] [--lines=60] [--force]';

/** 输出并退出（JSON 一行一个对象，脚本可直接 parse）。 */
function print(payload, code = 0) {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exit(code);
}

/** 解析 --key=value / --flag；未知参数直接报错退出 2（不静默忽略）。 */
export function parseArgs(argv) {
  const [command = 'status', ...rest] = argv;
  const flags = {};
  for (const token of rest) {
    if (!token.startsWith('--')) return { error: `未知参数：${token}` };
    const body = token.slice(2);
    const [name, ...valueParts] = body.split('=');
    const value = valueParts.length > 0 ? valueParts.join('=') : true;
    flags[name] = value;
  }
  return { command, flags };
}

/** 把 CLI flags 收敛成 resolveConfig 需要的形状（数值校验交给 config 层统一做）。 */
function toConfigInput(flags) {
  const input = {};
  for (const [flag, key] of Object.entries(FLAG_TO_KEY)) {
    if (flags[flag] !== undefined) input[key] = flags[flag];
  }
  return input;
}

/** logs：读 service.log 尾部若干行（不整份读，日志会一直长）。 */
function logsTail(root, lines) {
  const file = logFile(root);
  if (!existsSync(file)) return { file, lines: [], reason: '还没有日志文件' };
  const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  return { file, lines: rows.slice(-lines) };
}

/** 子命令实现表：每个都是短路返回，避免 if 链越写越长。 */
const COMMANDS = {
  async run(config) {
    // 前台跑守护进程：stdout 打一行 ready JSON，进程一直活到空闲自杀/信号/崩溃预算耗尽。
    await runSupervisor(config);
    return { exited: true };
  },
  async start(config) {
    const info = await startDaemon(config);
    return { ...info, root: config.root, logFile: logFile(config.root) };
  },
  async stop(config, flags) {
    return stopDaemon(config, { force: flags.force === true });
  },
  async restart(config) {
    return restartDaemon(config);
  },
  async status(config) {
    const info = await daemonStatus(config);
    return { ...info, root: config.root, logFile: logFile(config.root) };
  },
  async logs(config, flags) {
    const lines = parseNumber(flags.lines, 'lines') ?? 60;
    return logsTail(config.root, lines);
  },
};

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) print({ error: parsed.error, usage: USAGE }, 2);
  const { command, flags } = parsed;
  const handler = COMMANDS[command];
  if (!handler) print({ error: `未知子命令：${command}`, usage: USAGE }, 2);

  let config;
  try {
    config = resolveConfig(toConfigInput(flags), process.env);
    // --lines 不在 config 里（它只影响 logs 输出），但仍要按同一套区间校验：
    // 参数错一律 exit 2，别混进「运行失败」(exit 1)
    if (flags.lines !== undefined) parseNumber(flags.lines, 'lines');
  } catch (error) {
    print({ error: error.message, usage: USAGE }, 2);
  }

  try {
    const result = await handler(config, flags);
    // status/logs 用「有没有在跑」决定退出码，其余按是否成功
    const code = command === 'status' && result.running !== true ? 1 : 0;
    const refused = result.refused === true;
    print(result, refused ? 1 : code);
  } catch (error) {
    print({ error: error.message, code: error.code ?? null }, 1);
  }
}

main();
