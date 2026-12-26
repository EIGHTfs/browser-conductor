/**
 * 守护进程（supervisor）：spawn 内核 → 等 CDP 就绪 → 在公开端口起回环代理 → 写状态文件
 * → 空闲自杀 / 崩溃重启。前台运行，`browsersvc run` 直接调它；`browsersvc start` 后台拉起。
 *
 * 历史缺陷换来的三条硬规则（照做，别"优化"掉）：
 *  1) 信号与退出钩子必须在拉起内核**之前**装好，否则启动窗口内收到 SIGTERM 会留下没有状态
 *     文件、事后无法回收的孤儿内核。
 *  2) 用 spawn 返回的子进程句柄判活，不要用裸 pid：pid 会被系统复用，SIGKILL 可能落到同
 *     uid 的无关进程上。
 *  3) 启动失败路径也要先收干净（代理/内核/状态文件）再抛，不留半启状态。
 *
 * 状态集中在 runtime 对象里，下面每个步骤都是独立小函数（单函数 ≤50 行）。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, openSync } from 'node:fs';
import { assertKernel, ensureRoot, logFile } from '../config.mjs';
import { launchArgs } from '../driver/launch.mjs';
import { createProxy } from '../proxy/index.mjs';
import { clearState, isAlive, pickPort, probeVersion, writeState } from './state.mjs';
import { appendEntry } from '../observe/index.mjs';
import { readRestarts, recordRestart } from './restarts.mjs';

/**
 * 记一条守护生命周期事件到 ops 流。
 *
 * 为什么要有它：出问题时（页面变 about:blank、tab 不见了）现场只能靠 startedAt 事后推断，
 * 分不清"我操作错了"还是"守护刚重启"。事件写进 ops 后，调用方按时间轴一眼就能对上。
 */
function recordDaemonEvent(config, entry) {
  try {
    appendEntry('ops', { at: new Date().toISOString(), action: 'daemon', ...entry }, { root: config.root });
  } catch {
    /* 观测失败不能影响守护进程本身 */
  }
}

/** 等待一律用「被引用的」定时器：前台 run 的生命周期靠它撑着，unref 会让进程提前静默退出。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 建 runtime：所有可变状态挂这里，避免 200 行的大函数。 */
function createRuntime(config, { log, onReady } = {}) {
  const writeLog = log ?? ((message) => {
    try {
      appendFileSync(logFile(config.root), `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
    } catch {
      /* 日志写不进去也不能把守护进程搞挂 */
    }
  });
  let resolveDone = () => {};
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  // 启动时把落盘计数读回来（跨进程延续的关键一步）
  const persisted = readRestarts(config.root);
  return {
    config,
    onReady,
    writeLog,
    persistedRestarts: persisted.restartCount,
    lastRestartAt: persisted.lastRestartAt,
    lastRestartReason: persisted.lastRestartReason,
    token: randomUUID(),
    shuttingDown: false,
    browser: null,
    proxy: null,
    idleTimer: null,
    lastActivityAt: Date.now(),
    // 窗口内的重启预算（会随窗口滑动清零）
    restarts: 0,
    // 跨重启累积的计数（落盘 daemon-restarts.json）：这两个是不同的东西，别合并
    // 注意：persistedRestarts / lastRestartAt / lastRestartReason 由上面的 readRestarts 种子化，
    // 这里不能再初始化一遍，否则后面的 0 会把读回来的值覆盖掉（踩过）。
    respawning: false,
    startedAt: null,
    restartWindowStart: Date.now(),
    internalPort: null,
    version: {},
    state: null,
    done,
    resolveDone,
  };
}

/** 写状态文件（含连接数等对外字段）。 */
function writeStateNow(rt, extra = {}) {
  rt.startedAt ??= new Date().toISOString();
  rt.state = {
    supervisorPid: process.pid,
    browserPid: rt.browser?.pid ?? null,
    port: rt.proxy?.port ?? null,
    internalPort: rt.internalPort,
    listening: Boolean(rt.proxy?.listening),
    token: rt.token,
    kernel: rt.config.kernel,
    kernelKind: rt.config.kernelKind,
    protocolVersion: rt.version['Protocol-Version'] ?? null,
    browserVersion: rt.version.Browser ?? null,
    startedAt: rt.startedAt,
    idleMs: rt.config.idleMs,
    maxTabs: rt.config.maxTabs,
    viewport: { width: rt.config.viewportWidth, height: rt.config.viewportHeight },
    // 代理上的活跃连接数：service.daemon.status() 要把它原样报出去（空闲回收判据）
    connections: rt.proxy?.connections ?? 0,
    // 当场可判的重启信息（不必先存 startedAt 再比）
    restartCount: rt.persistedRestarts ?? 0,
    lastRestartAt: rt.lastRestartAt ?? null,
    lastRestartReason: rt.lastRestartReason ?? null,
    ...extra,
  };
  writeState(rt.config.root, rt.state);
  return rt.state;
}

/** 轮询等 CDP 就绪（走代理或内部端口都行，判据同一条）。 */
async function waitHealthy(rt, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (rt.shuttingDown) return null;
    const found = await probeVersion(port, { timeoutMs: 2000, token: rt.token });
    if (found) return found;
    await sleep(150);
  }
  return null;
}

/** 收工：先停代理（不再接新连接）→ 再收内核 → 最后删状态文件。 */
/** 把内部停止原因映射成契约里的枚举值（idle-timeout / manual-stop / startup-failed / crash-loop）。 */
function normalizeReason(reason) {
  const text = String(reason ?? '');
  if (text.startsWith('idle')) return 'idle-timeout';
  if (text.startsWith('signal:')) return 'manual-stop';
  if (text.startsWith('startup-failed')) return 'startup-failed';
  if (text.startsWith('crash-loop')) return 'crash-loop';
  return text || 'unknown';
}

async function shutdown(rt, reason) {
  if (rt.shuttingDown) return;
  rt.shuttingDown = true;
  // 停止原因要落成事件（idle-timeout / crash-loop / startup-failed / signal:*）
  recordDaemonEvent(rt.config, { event: 'stopped', pid: process.pid, reason });
  // 同时把这次停止记进落盘计数：下次被拉起就是一次"生命周期重启"，计数必须延续
  const persistedStop = recordRestart(rt.config.root, { reason: normalizeReason(reason) });
  rt.persistedRestarts = persistedStop.restartCount;
  rt.lastRestartAt = persistedStop.lastRestartAt;
  rt.lastRestartReason = persistedStop.lastRestartReason;
  if (rt.idleTimer) clearInterval(rt.idleTimer);
  rt.writeLog(`shutdown: ${reason}`);
  if (rt.proxy) await rt.proxy.close().catch(() => {});
  const child = rt.browser;
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    for (let tick = 0; tick < 30 && child.exitCode === null && child.signalCode === null; tick += 1) await sleep(100);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  clearState(rt.config.root);
  rt.resolveDone({ reason });
}

/** 信号与退出钩子：必须在拉起内核之前装（否则启动窗口内的 SIGTERM 会留下孤儿内核）。 */
function installSignalHooks(rt) {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => void shutdown(rt, `signal:${signal}`));
  }
  process.once('exit', () => {
    try {
      rt.browser?.kill?.('SIGKILL');
    } catch {
      /* 退出钩子里只能尽力而为 */
    }
  });
}

/** 内核崩溃/退出：滑动窗口预算内重启，超了就整体退出（避免崩溃循环烧机器）。 */
function handleKernelExit(rt, code, signal) {
  rt.writeLog(`browser exited code=${code} signal=${signal}`);
  if (rt.shuttingDown) return;
  const now = Date.now();
  if (now - rt.restartWindowStart > rt.config.restartWindowMs) {
    rt.restartWindowStart = now;
    rt.restarts = 0;
  }
  rt.restarts += 1;
  // 落盘的是"跨重启累积"，不能跟窗口预算 rt.restarts 混用
  const persisted = recordRestart(rt.config.root, { reason: `crash-restart#${rt.restarts}` });
  rt.persistedRestarts = persisted.restartCount;
  rt.lastRestartAt = persisted.lastRestartAt;
  rt.lastRestartReason = persisted.lastRestartReason;
  recordDaemonEvent(rt.config, {
    event: 'crashed',
    pid: rt.browser?.pid ?? null,
    reason: signal ? `signal:${signal}` : `exit:${code}`,
  });
  if (rt.restarts > rt.config.maxRestarts) {
    rt.writeLog(`restart budget exhausted (${rt.restarts - 1}) -> shutdown`);
    recordDaemonEvent(rt.config, { event: 'stopped', pid: process.pid, reason: 'crash-loop' });
    void shutdown(rt, 'crash-loop');
    return;
  }
  if (rt.respawning) {
    rt.writeLog('respawn already in flight -> skip');
    return;
  }
  rt.respawning = true;
  rt.writeLog(`restart #${rt.restarts}`);
  void bootKernel(rt)
    .catch((error) => {
      rt.writeLog(`respawn failed: ${error.message}`);
      void shutdown(rt, 'respawn-failed');
    })
    .finally(() => {
      rt.respawning = false;
    });
}

/**
 * 挑一个"干净"的内部端口：既要 bind 得开，也要没有别的东西已经在应答 /json/version。
 * 只测 bind 不够——上一个实例残留的内核可能还在监听，于是我们一探就"就绪"，假成功。
 */
async function pickCleanCdpPort(config) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = await pickPort(config.internalPortBase + attempt * 100);
    const answered = await probeVersion(port, { timeoutMs: 300 });
    if (!answered) return port;
  }
  throw new Error('找不到干净的内部端口（疑有残留 CDP 监听进程）');
}

/** 拉起内核并等它就绪；未就绪就杀掉并抛错（不静默成功）。 */
async function bootKernel(rt) {
  if (rt.shuttingDown) throw new Error('已取消启动（守护进程正在退出）');
  rt.internalPort = await pickCleanCdpPort(rt.config);
  const args = launchArgs(rt.config, rt.internalPort);
  rt.writeLog(`spawn ${rt.config.kernel} ${args.join(' ')}`);
  const out = openSync(logFile(rt.config.root), 'a', 0o600);
  let child;
  try {
    child = spawn(rt.config.kernel, args, { stdio: ['ignore', out, out], env: process.env });
  } finally {
    closeSync(out);
  }
  rt.browser = child;
  if (rt.shuttingDown) {
    child.kill('SIGKILL');
    throw new Error('已取消启动（守护进程正在退出）');
  }
  // 没有 'error' 监听时 spawn 失败会以 Unhandled 'error' event 从进程顶层崩掉。
  child.on('error', (error) => {
    rt.writeLog(`spawn error: ${error.message}`);
    if (!rt.shuttingDown) void shutdown(rt, 'spawn-error');
  });
  child.on('exit', (code, signal) => handleKernelExit(rt, code, signal));

  const ready = await waitHealthy(rt, rt.internalPort, rt.config.startTimeoutMs);
  if (!ready) {
    rt.writeLog(`kernel not ready in ${rt.config.startTimeoutMs}ms -> kill`);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    throw new Error(`浏览器在 ${rt.config.startTimeoutMs}ms 内未就绪（见 ${logFile(rt.config.root)}）`);
  }
  Object.assign(rt.version, ready);
  rt.proxy?.setTarget(rt.internalPort);
  if (rt.proxy) writeStateNow(rt);
  rt.writeLog(`cdp ready on 127.0.0.1:${rt.internalPort} (${ready.Browser})`);
  if (rt.restarts > 0) {
    // 重启后的内核是新的 pid：调用方需要知道"现在这个浏览器是重启出来的"
    recordDaemonEvent(rt.config, { event: 'restarted', pid: child.pid, reason: rt.lastRestartReason ?? `crash-restart#${rt.restarts}` });
  }
}

/** 起回环代理并自检一次（代理不通就等于没起来）。 */
async function bootProxy(rt) {
  // 连接数变化要尽快落到状态文件：service.daemon.status().connections 是给调用方看的实时值，
  // 只靠空闲轮询（最长 1s）同步的话，紧跟着读状态会读到旧值（并发跑测试时暴露过）。
  let flushTimer = null;
  const flushSoon = () => {
    if (flushTimer || rt.shuttingDown) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (!rt.shuttingDown && rt.proxy) writeStateNow(rt);
    }, 100);
    flushTimer.unref?.();
  };
  rt.proxy = createProxy({
    listenPort: rt.config.port,
    targetPort: rt.internalPort,
    token: rt.token,
    log: rt.writeLog,
    maxConnectionMs: rt.config.maxConnectionMs,
    onConnect: () => {
      rt.lastActivityAt = Date.now();
      flushSoon();
    },
  });
  const publicPort = await rt.proxy.listen();
  const viaProxy = await waitHealthy(rt, publicPort, 5000);
  if (!viaProxy) throw new Error(`代理端口 ${publicPort} 无法访问 CDP（见 ${logFile(rt.config.root)}）`);
  rt.lastActivityAt = Date.now();
  return publicPort;
}

/**
 * 空闲回收，两条独立触发：
 * 1. 常规：代理连接数为 0 且超过 idleMs —— 用内核活动猜会把正在跑的页面判成空闲，所以看连接
 * 2. 兜底：连接数非 0 但超过 staleIdleMs 没有任何工具活动 —— 防僵尸连接/半开连接把守护钉住一整天
 *    （实测：13 个上下文挂着 1 条连接，从 12-25 跑到 12-27，chrome 子进程空转 80%+）
 */
function startIdleTimer(rt) {
  const interval = Math.min(1000, Math.max(200, Math.floor(rt.config.idleMs / 4)));
  rt.idleTimer = setInterval(() => {
    if (rt.shuttingDown) return;
    // 顺手把连接数同步进状态文件（服务侧 daemon.status().connections 依赖它），只在真变化时写
    if (rt.state && rt.proxy && rt.state.connections !== rt.proxy.connections) writeStateNow(rt);
    const silentMs = Date.now() - rt.lastActivityAt;
    const noClients = rt.proxy.connections === 0 && silentMs >= rt.config.idleMs;
    const staleClients = silentMs >= rt.config.staleIdleMs;
    if (noClients || staleClients) {
      void shutdown(rt, staleClients && !noClients ? 'idle-stale' : 'idle');
    }
  }, interval);
  // 空闲计时器不能撑住进程：它只是「要不要退出」的判据，不是"必须活着"的理由
  rt.idleTimer.unref?.();
}

/**
 * 前台运行守护进程，直到空闲自杀、收到信号或崩溃预算耗尽。
 * @param {object} config 已解析配置（resolveConfig 的结果）
 * @param {{log?: (message: string) => void, onReady?: (state: object) => void}} [hooks]
 */
export async function runSupervisor(config, hooks = {}) {
  ensureRoot(config.root);
  assertKernel(config);
  const rt = createRuntime(config, hooks);
  installSignalHooks(rt);
  try {
    await bootKernel(rt);
    const publicPort = await bootProxy(rt);
    const state = writeStateNow(rt);
    rt.writeLog(`listening on 127.0.0.1:${publicPort} -> :${rt.internalPort}（要求 Bearer token）`);
    rt.onReady?.(state);
    process.stdout.write(`${JSON.stringify({ ready: true, ...state })}\n`);
  } catch (error) {
    await shutdown(rt, 'startup-failed');
    throw error;
  }
  startIdleTimer(rt);
  await rt.done;
  return rt.state;
}

/** 守护进程是否还活着（状态文件 + pid 存活；不探端口，供快速判定用）。 */
export function supervisorAlive(rootState) {
  return Boolean(rootState?.supervisorPid) && isAlive(rootState.supervisorPid);
}
