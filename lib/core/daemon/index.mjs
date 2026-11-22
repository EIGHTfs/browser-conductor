/**
 * 守护进程门面：状态查询、自启、停止、重启。
 *
 * 这是 CLI（bin/browsersvc.mjs）与 service 层共用的唯一实现——CLI 只是它的薄壳，
 * 免得两边各写一套「怎么算就绪」「怎么核对 pid 身份」。
 *
 * 返回结构定死（docs/internal-api.md §2.3）：单字段名，不做别名兼容。
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ensureRoot, logFile } from '../config.mjs';
import { BrowserError, ERROR_CODES } from '../errors.mjs';
import { findSupervisorPids, verifyIdentity } from './identity.mjs';
import { clearState, isAlive, probeVersion, readState, waitUntil } from './state.mjs';
import { appendEntry } from '../observe/index.mjs';
import { readRestarts } from './restarts.mjs';

/** 记一条守护生命周期事件到 ops（与 supervisor 内的事件同一形态，便于按时间轴对齐）。 */
function recordDaemonEvent(config, entry) {
  try {
    appendEntry('ops', { at: new Date().toISOString(), action: 'daemon', ...entry }, { root: config.root });
  } catch {
    /* 观测失败不影响守护进程控制 */
  }
}

/** 服务日志尾部读取上限：只读最后一段，避免几十 MB 的日志被整读进内存。 */
const LOG_TAIL_MAX_BYTES = 8192;
/** 失败线索备选行数上限：够看出「缺内核 / 缺库 / 端口被占」，又不至于抓不到重点。 */
const LOG_TAIL_LINES = 30;
/** 线索进错误体的字符上限：错误体是给人看的摘要，不搬日志原文。 */
const CLUE_MAX_CHARS = 320;

/** 脱敏：把绝对路径换成 `<path>`，URL 原样保留——错误体对外不得含内部路径。 */
function redactAbsolutePaths(text) {
  const urls = [];
  const guarded = String(text).replace(/\b(?:https?|wss?|ftp):\/\/[^\s"'`]+/g, (match) => {
    urls.push(match);
    return `\u0000URL${urls.length - 1}\u0000`;
  });
  // 不能只认「空白/引号/半角冒号」作为前导：中文句子里路径常紧跟在「：」后（内核不存在：/x/y），
  // 那种写法曾让整条脱敏静默失效。这里按「以 / 起始的路径段」整体匹配，并排除标点之间的单独斜杠。
  const redacted = guarded.replace(/(?<![\w.\-/])\/(?:[\w.@+\-\u4e00-\u9fa5]+\/?)+/g, (match) => (
    match.length >= 6 ? '<path>' : match
  ));
  return redacted.replace(/\u0000URL(\d+)\u0000/g, (_match, index) => urls[Number(index)]);
}

/**
 * 读服务日志尾部若干行。
 * 文件不存在或读失败都返回空数组：诊断是加分项，不能反过来让启动失败变得更难解释。
 */
function readLogTail(root, { lines = LOG_TAIL_LINES } = {}) {
  const file = logFile(root);
  if (!existsSync(file)) return [];
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    if (size <= 0) return [];
    const start = Math.max(0, size - LOG_TAIL_MAX_BYTES);
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    return buffer
      .toString('utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-lines);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* 关不掉也不影响诊断结论 */
      }
    }
  }
}

/**
 * 从日志尾行挑一条最能说明失败原因的：优先带失败关键词的最后一条，退化成最后一行。
 * 为什么不整段回传：调用方要的是一屏能看懂的摘要，堆原文等于没给。
 */
function pickFailureClue(tailLines) {
  const failurePattern = /error|cannot|can't|no such|not found|missing|fail|failed|exit|terminated|eaddrinuse|denied|缺失|失败|不可用|未就绪/i;
  for (let index = tailLines.length - 1; index >= 0; index -= 1) {
    if (failurePattern.test(tailLines[index])) return tailLines[index];
  }
  return tailLines[tailLines.length - 1] ?? null;
}

/** 把日志尾部收敛成一句可直接贴进错误体的线索（脱敏 + 截断）。 */
function buildFailureHint(root) {
  const clue = pickFailureClue(readLogTail(root));
  const baseHint = '查看 browsersvc logs 定位启动失败原因';
  if (!clue) return baseHint;
  const safeClue = redactAbsolutePaths(clue).slice(0, CLUE_MAX_CHARS);
  return `${baseHint}；服务日志最后一条：${safeClue}`;
}

/** 本项目自带的 CLI 入口（由本文件位置推导，不写死路径）。 */
export const CLI_PATH = fileURLToPath(new URL('../../../bin/browsersvc.mjs', import.meta.url));

/** 未运行时的标准形状：字段一个不少，调用方不用判 undefined。 */
function idleStatus(config) {
  // 没在运行也要报历史计数：这三个字段是"跨重启累积"，停止后归零等于又回到不可判
  const persisted = readRestarts(config.root);
  return {
    running: false,
    pid: null,
    browserPid: null,
    port: null,
    internalPort: null,
    token: null,
    kernel: config.kernel ?? null,
    kernelKind: config.kernelKind ?? null,
    browserVersion: null,
    startedAt: null,
    idleMs: config.idleMs,
    connections: 0,
    restartCount: persisted.restartCount,
    lastRestartAt: persisted.lastRestartAt,
    lastRestartReason: persisted.lastRestartReason,
  };
}

/** 状态文件 + 一次 CDP 探测 → 契约形状。 */
export async function daemonStatus(config) {
  const state = readState(config.root);
  if (!state || !isAlive(state.supervisorPid)) return idleStatus(config);
  const version = state.port ? await probeVersion(state.port, { timeoutMs: 2000, token: state.token }) : null;
  return {
    running: true,
    pid: state.supervisorPid ?? null,
    browserPid: state.browserPid ?? null,
    port: state.port ?? null,
    internalPort: state.internalPort ?? null,
    token: state.token ?? null,
    kernel: state.kernel ?? config.kernel ?? null,
    kernelKind: state.kernelKind ?? config.kernelKind ?? null,
    browserVersion: version?.Browser ?? state.browserVersion ?? null,
    startedAt: state.startedAt ?? null,
    idleMs: state.idleMs ?? config.idleMs,
    connections: state.connections ?? 0,
    // 当场可判的重启信息（不必先存 startedAt 再比）
    restartCount: state.restartCount ?? 0,
    lastRestartAt: state.lastRestartAt ?? null,
    lastRestartReason: state.lastRestartReason ?? null,
  };
}

/** 探一次端口判断「真的能用」（daemon.status() 的返回字段保持契约形状，不掺健康标志）。 */
async function healthyNow(status) {
  if (!status.running || !status.port) return false;
  const version = await probeVersion(status.port, { timeoutMs: 2000, token: status.token });
  return Boolean(version);
}

/** 把已解析配置还原成 CLI 参数，保证子进程与调用方看到同一份配置。 */
export function toCliArgs(config) {
  const args = [
    'run',
    `--root=${config.root}`,
    `--port=${config.port}`,
    `--idle-ms=${config.idleMs}`,
    `--internal-port-base=${config.internalPortBase}`,
    `--max-tabs=${config.maxTabs}`,
    `--start-timeout=${config.startTimeoutMs}`,
    `--max-restarts=${config.maxRestarts}`,
    `--viewport=${config.viewportWidth}x${config.viewportHeight}`,
    `--user-data-dir=${config.userDataDir}`,
  ];
  // 只有显式指定的内核才透传：探测出来的内核让子进程自己再探一次（配置/环境可能已变）
  if (config.kernelSource === 'cli' && config.kernel) args.push(`--kernel=${config.kernel}`);
  return args;
}

/** 后台拉起守护进程（detached），并等到「本次 spawn 的 pid 已 listening 且 CDP 可用」。 */
export async function startDaemon(config) {
  ensureRoot(config.root);
  const current = await daemonStatus(config);
  if (await healthyNow(current)) return { alreadyRunning: true, ...current };

  const out = openSync(logFile(config.root), 'a', 0o600);
  const child = spawn(process.execPath, [CLI_PATH, ...toCliArgs(config)], {
    detached: true,
    stdio: ['ignore', out, out],
    env: process.env,
  });
  child.unref();

  const ready = await waitUntil(async () => {
    const state = readState(config.root);
    // 只看「端口能连」会误报：残留状态文件里也有 port。必须确认是本次 spawn 出来的 supervisor。
    if (!state?.listening || state.supervisorPid !== child.pid || !state.port) return null;
    const version = await probeVersion(state.port, { timeoutMs: 2000, token: state.token });
    return version ? state : null;
  }, { timeoutMs: config.startTimeoutMs, intervalMs: 200 });

  if (!ready) {
    // 真正的失败原因（缺内核 / 缺共享库 / 端口被占）只写在子进程的服务日志里。
    // 这里摘一句进 hint，否则调用方只拿到「exit 1」这种无从下手的结论。
    const reason = child.exitCode !== null
      ? `守护进程提前退出（exit ${child.exitCode}）`
      : `守护进程在 ${config.startTimeoutMs}ms 内未就绪`;
    throw new BrowserError(ERROR_CODES.DAEMON_DOWN, reason, { hint: buildFailureHint(config.root) });
  }
  const status = await daemonStatus(config);
  recordDaemonEvent(config, { event: 'started', pid: status.pid ?? null, reason: 'start' });
  return { started: true, ...status };
}

/**
 * 停止守护进程。动手前必须核对 pid 身份（pid 会被复用）；--force 才跳过。
 * 顺序：SIGTERM 等它自己收尾 → 还在就 SIGKILL → 再扫尾内核 → 删状态文件。
 */
export async function stopDaemon(config, { force = false } = {}) {
  const state = readState(config.root);
  if (!state) return stopWithoutState(config, force);

  if (!force) {
    const identity = verifyIdentity(state);
    if (!identity.ok) {
      return {
        stopped: false,
        refused: true,
        reason: 'pid 身份校验未通过，未杀任何进程，状态文件已保留（确认无误后用 browsersvc stop --force）',
        details: identity.details,
      };
    }
  }

  const kill = async (pid, signal) => {
    if (!Number.isInteger(pid) || !isAlive(pid)) return;
    try {
      process.kill(pid, signal);
    } catch {
      /* 已退出 */
    }
  };
  const waitGone = async (pid, ticks) => {
    for (let tick = 0; tick < ticks && isAlive(pid); tick += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return !isAlive(pid);
  };

  await kill(state.supervisorPid, 'SIGTERM');
  if (!(await waitGone(state.supervisorPid, 100))) await kill(state.supervisorPid, 'SIGKILL');
  await kill(state.browserPid, 'SIGTERM');
  if (!(await waitGone(state.browserPid, 30))) await kill(state.browserPid, 'SIGKILL');
  clearState(config.root);
  recordDaemonEvent(config, { event: 'stopped', pid: state.supervisorPid ?? null, reason: 'manual-stop' });
  return { stopped: true, pid: state.supervisorPid ?? null, browserPid: state.browserPid ?? null, token: state.token ?? null };
}

/**
 * 没有状态文件时的 stop：可能是"真没在跑"，也可能是状态文件被删掉的孤儿守护进程。
 * 后者不处理会一直占着端口，所以按命令行扫出来如实报告；--force 才动手杀。
 */
function stopWithoutState(config, force) {
  const orphans = findSupervisorPids(config.root);
  if (orphans.length === 0) return { stopped: true, reason: 'not running', token: null };
  if (!force) {
    return {
      stopped: false,
      refused: true,
      reason: '发现没有状态文件的守护进程（状态文件可能被删）。确认无误后用 browsersvc stop --force 清理',
      details: orphans.map((pid) => `pid ${pid} 的命令行指向本 CLI 且 --root=${config.root}`),
    };
  }
  for (const pid of orphans) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* 已退出 */
    }
  }
  clearState(config.root);
  return { stopped: true, forced: true, killed: orphans, token: null };
}

/** 停旧 + 起新：两步都成功才算 restart 成功。 */
export async function restartDaemon(config) {
  const stopped = await stopDaemon(config);
  if (stopped.refused) return { restarted: false, stopped: false, reason: stopped.reason };
  const started = await startDaemon(config);
  return { restarted: Boolean(started.started && stopped.stopped), stopped: stopped.stopped === true, started: started.started === true, ...started };
}

/**
 * 走代理取一次 CDP 元数据（含被改写成带 token 的 ws 地址）。
 * 驱动连接必须用这里的地址：直连内部端口会绕过凭据门。
 */
export async function daemonEndpoint(config, { log = () => {} } = {}) {
  const status = await daemonStatus(config);
  if (!status.running) {
    log('daemon 未运行，先自启');
    await startDaemon(config);
  }
  const state = readState(config.root);
  if (!state?.port) throw new BrowserError(ERROR_CODES.DAEMON_DOWN, '守护进程未就绪');
  // 内核崩溃重启期间 `/json/version` 会短暂不可达：这里等一小会儿再报错，
  // 否则"重连即失败"，调用方会把正常重启误判成守护挂了。
  const version = await waitUntil(async () => {
    const current = readState(config.root);
    if (!current?.port) return null;
    return probeVersion(current.port, { timeoutMs: 2000, token: current.token });
  }, { timeoutMs: 10_000, intervalMs: 250 });
  if (!version?.webSocketDebuggerUrl) {
    throw new BrowserError(ERROR_CODES.DAEMON_DOWN, '无法从守护进程获取 CDP 端点', { hint: 'browsersvc logs 看启动日志' });
  }
  return { wsUrl: version.webSocketDebuggerUrl, token: readState(config.root)?.token ?? state.token, port: state.port };
}

/** service.daemon 门面的实现（ensure / status / stop）。 */
export function createDaemonController({ config, log = () => {} }) {
  return {
    /** 幂等：已在跑就直接返回状态，否则自启。 */
    async ensure() {
      const status = await daemonStatus(config);
      if (await healthyNow(status)) return status;
      await startDaemon(config);
      return daemonStatus(config);
    },
    status: () => daemonStatus(config),
    stop: () => stopDaemon(config),
    endpoint: () => daemonEndpoint(config, { log }),
    /** 无会话时主动断开 CDP 连接，让空闲回收能生效（否则守护进程约 600MB 常驻不退）。 */
    logFile: () => logFile(config.root),
  };
}
