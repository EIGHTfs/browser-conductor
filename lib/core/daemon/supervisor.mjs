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
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, openSync } from 'node:fs';
import { assertKernel, ensureRoot, logFile } from '../config.mjs';
import { createProxy } from '../proxy/index.mjs';
import { launchArgs } from '../driver/launch.mjs';
import { clearState, isAlive, pickPort, probeVersion, writeState } from './state.mjs';

const sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

/**
 * 前台运行守护进程，直到空闲自杀、收到信号或崩溃预算耗尽。
 * @param {object} config 已解析配置（resolveConfig 的结果）
 * @param {{log?: (message: string) => void, onReady?: (state: object) => void}} [hooks]
 */
export async function runSupervisor(config, { log, onReady } = {}) {
  ensureRoot(config.root);
  assertKernel(config);
  const writeLog = log ?? ((message) => {
    try {
      appendFileSync(logFile(config.root), `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
    } catch {
      /* 日志写不进去也不能把守护进程搞挂 */
    }
  });

  const token = randomUUID();
  let shuttingDown = false;
  let browser = null;
  let proxy = null;
  let idleTimer = null;
  let lastActivityAt = Date.now();
  let restarts = 0;
  let respawning = false;
  let startedAt = null;
  let restartWindowStart = Date.now();
  let internalPort = await pickPort(config.internalPortBase);
  const version = {};
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const writeStateNow = (extra = {}) => {
    startedAt ??= new Date().toISOString();
    const state = {
      supervisorPid: process.pid,
      browserPid: browser?.pid ?? null,
      port: proxy?.port ?? null,
      internalPort,
      listening: Boolean(proxy?.listening),
      token,
      kernel: config.kernel,
      kernelKind: config.kernelKind,
      protocolVersion: version['Protocol-Version'] ?? null,
      browserVersion: version.Browser ?? null,
      startedAt,
      idleMs: config.idleMs,
      maxTabs: config.maxTabs,
      viewport: { width: config.viewportWidth, height: config.viewportHeight },
      ...extra,
    };
    writeState(config.root, state);
    return state;
  };

  const waitHealthy = async (port, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (shuttingDown) return null;
      const found = await probeVersion(port, { timeoutMs: 2000, token });
      if (found) return found;
      await sleep(150);
    }
    return null;
  };

  /** 收工：先停代理（不再接新连接）→ 再收内核 → 最后删状态文件。 */
  const shutdown = async (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) clearInterval(idleTimer);
    writeLog(`shutdown: ${reason}`);
    if (proxy) await proxy.close().catch(() => {});
    const child = browser;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      for (let tick = 0; tick < 30 && child.exitCode === null && child.signalCode === null; tick += 1) await sleep(100);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    clearState(config.root);
    resolveDone({ reason });
  };

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => void shutdown(`signal:${signal}`));
  }
  process.once('exit', () => {
    try {
      browser?.kill?.('SIGKILL');
    } catch {
      /* 退出钩子里只能尽力而为 */
    }
  });

  const spawnBrowser = async () => {
    if (shuttingDown) throw new Error('已取消启动（守护进程正在退出）');
    internalPort = await pickPort(config.internalPortBase);
    const args = launchArgs(config, internalPort);
    writeLog(`spawn ${config.kernel} ${args.join(' ')}`);
    const out = openSync(logFile(config.root), 'a', 0o600);
    let child;
    try {
      child = spawn(config.kernel, args, { stdio: ['ignore', out, out], env: process.env });
    } finally {
      try {
        closeSync(out);
      } catch {
        /* 已关 */
      }
    }
    browser = child;
    if (shuttingDown) {
      child.kill('SIGKILL');
      throw new Error('已取消启动（守护进程正在退出）');
    }
    // 没有 'error' 监听时 spawn 失败会以 Unhandled 'error' event 从进程顶层崩掉。
    child.on('error', (error) => {
      writeLog(`spawn error: ${error.message}`);
      if (!shuttingDown) void shutdown('spawn-error');
    });
    child.on('exit', (code, signal) => {
      writeLog(`browser exited code=${code} signal=${signal}`);
      if (shuttingDown) return;
      const now = Date.now();
      if (now - restartWindowStart > config.restartWindowMs) {
        restartWindowStart = now;
        restarts = 0;
      }
      restarts += 1;
      if (restarts > config.maxRestarts) {
        writeLog(`restart budget exhausted (${restarts - 1}) -> shutdown`);
        void shutdown('crash-loop');
        return;
      }
      if (respawning) {
        writeLog('respawn already in flight -> skip');
        return;
      }
      respawning = true;
      writeLog(`restart #${restarts}`);
      void (async () => {
        try {
          await spawnBrowser();
        } catch (error) {
          writeLog(`respawn failed: ${error.message}`);
          void shutdown('respawn-failed');
        } finally {
          respawning = false;
        }
      })();
    });
    const ready = await waitHealthy(internalPort, config.startTimeoutMs);
    if (!ready) {
      writeLog(`kernel not ready in ${config.startTimeoutMs}ms -> kill`);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      throw new Error(`浏览器在 ${config.startTimeoutMs}ms 内未就绪（见 ${logFile(config.root)}）`);
    }
    Object.assign(version, ready);
    proxy?.setTarget(internalPort);
    if (proxy) writeStateNow();
    writeLog(`cdp ready on 127.0.0.1:${internalPort} (${ready.Browser})`);
  };

  let state;
  try {
    await spawnBrowser();
    proxy = createProxy({
      listenPort: config.port,
      targetPort: internalPort,
      token,
      log: writeLog,
      onConnect: () => {
        lastActivityAt = Date.now();
      },
    });
    const publicPort = await proxy.listen();
    const viaProxy = await waitHealthy(publicPort, 5000);
    if (!viaProxy) throw new Error(`代理端口 ${publicPort} 无法访问 CDP（见 ${logFile(config.root)}）`);
    lastActivityAt = Date.now();
    state = writeStateNow();
    writeLog(`listening on 127.0.0.1:${publicPort} -> :${internalPort}（要求 Bearer token）`);
    onReady?.(state);
    process.stdout.write(`${JSON.stringify({ ready: true, ...state })}\n`);
  } catch (error) {
    await shutdown('startup-failed');
    throw error;
  }

  // 空闲回收：只有「代理连接数为 0」才计时——用内核活动猜会把正在跑的页面判成空闲。
  idleTimer = setInterval(() => {
    if (shuttingDown) return;
    if (proxy.connections === 0 && Date.now() - lastActivityAt >= config.idleMs) void shutdown('idle');
  }, Math.min(1000, Math.max(200, Math.floor(config.idleMs / 4))));
  idleTimer.unref?.();

  await done;
  return state;
}

/** 守护进程是否还活着（状态文件 + pid 存活；不探端口，供 status 快速判）。 */
export function supervisorAlive(rootState) {
  return Boolean(rootState?.supervisorPid) && isAlive(rootState.supervisorPid);
}
