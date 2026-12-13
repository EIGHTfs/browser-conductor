/**
 * 启动时自动把 profile 里的 `@deepseek-ai/dsh-mcp-client` 对齐到宿主版本。
 *
 * 为什么需要它：`dsh-mcp-client` 的 `peerDependencies` 把十几个宿主核心包**精确锁死**
 * 在它自己那个版本（不是范围）。宿主一升级，它就必然不匹配、被宿主整行禁用 ——
 * 表现是「DSH 壳的工具还在，MCP 面那套名字全没了」。手动去改 profile 的依赖版本
 * 每次升级都要做一遍，容易忘，忘了就是静默少一半工具。
 *
 * 设计约束：
 * - **只在版本不一致时动手**，一致就直接返回（绝大多数启动走这条路，零开销）
 * - **只动这一个包**，不碰 profile 里其它依赖
 * - 失败一律降级为日志 + 手动命令，绝不让插件加载失败
 * - 加锁防多实例并发改同一个 profile
 * - 全程不阻塞工具注册（调用方 fire-and-forget）
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** 要跟随宿主版本的包。 */
const TRACKED_PACKAGE = '@deepseek-ai/dsh-mcp-client';
/** 用哪个核心包判定宿主版本 —— peerDependencies 检查的就是这些包的实际版本。 */
const HOST_VERSION_PROBE = '@deepseek-ai/dsh-llm';
/** 同步锁文件名（放在 profile 根下，避免和包内文件混）。 */
const LOCK_FILE_NAME = '.dsh-mcp-client-sync.lock';
/** 锁超过这个年龄就认为持有者已崩，可以抢占。 */
const LOCK_STALE_MS = 10 * 60 * 1000;
/** pnpm 安装超时（毫秒）。装不动就放弃，下次启动再试。 */
const INSTALL_TIMEOUT_MS = 180_000;

/** 读 JSON，失败返回 null（不抛：这些探测都在启动路径上）。 */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 找 DSH 安装根。
 *
 * 从进程参数里的 `bin.js` 往上找：`<root>/apps/cli/lib/bin.js` → `<root>`。
 * 拿不到就用 `DSH_REPAIR_ENTRY`（宿主启动脚本会设）兜底。
 */
export function detectInstallRoot(argv = process.argv, env = process.env, execPath = process.execPath) {
  const candidates = [];
  for (const argument of argv) {
    if (typeof argument === 'string' && argument.endsWith(path.join('apps', 'cli', 'lib', 'bin.js'))) {
      candidates.push(argument);
    }
  }
  if (env.DSH_REPAIR_ENTRY) candidates.push(env.DSH_REPAIR_ENTRY);
  for (const entry of candidates) {
    // <root>/apps/cli/lib/bin.js → 上溯四层到 <root>
    const root = path.resolve(entry, '..', '..', '..', '..');
    // HOST_VERSION_PROBE 已是完整包名（含 scope），这里不能再补 `@deepseek-ai` 那一段
    if (fs.existsSync(path.join(root, 'node_modules', HOST_VERSION_PROBE, 'package.json'))) {
      return root;
    }
  }
  // 兜底：宿主的 node 可执行文件在 `<root>/bin/node`，上溯两层就是安装根。
  // 为什么需要它：插件也可能被别的进程加载（自检脚本、mini-host、未来的启动方式），
  // 那时 argv 里没有 `bin.js`、也没有 `DSH_REPAIR_ENTRY` —— 只靠前两条会静默失效。
  const execRoot = path.resolve(execPath, '..', '..');
  if (fs.existsSync(path.join(execRoot, 'node_modules', HOST_VERSION_PROBE, 'package.json'))) {
    return execRoot;
  }
  return null;
}

/**
 * 宿主版本 = 核心包的实际版本。
 *
 * 不用安装根 `package.json` 的 version：两者理论上一致，但**peerDependencies 检查的是核心包**，
 * 直接读它才不会有「声明版本与实际装的版本不一致」这种偏差。
 */
export function detectHostVersion(installRoot) {
  if (!installRoot) return null;
  const manifest = readJson(path.join(installRoot, 'node_modules', HOST_VERSION_PROBE, 'package.json'));
  return typeof manifest?.version === 'string' ? manifest.version : null;
}

/** 列出所有 profile 目录（`<DSH_HOME>/profiles/<name>`）。 */
export function listProfiles(env = process.env) {
  const dshHome = env.DSH_HOME;
  if (!dshHome) return [];
  const profilesDir = path.join(dshHome, 'profiles');
  let entries;
  try {
    entries = fs.readdirSync(profilesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(profilesDir, entry.name))
    .filter((dir) => fs.existsSync(path.join(dir, 'package.json')));
}

/** 读某个 profile 里已安装的 mcp-client 版本；没装返回 null。 */
export function readInstalledVersion(profileDir) {
  const manifest = readJson(path.join(profileDir, 'node_modules', TRACKED_PACKAGE, 'package.json'));
  return typeof manifest?.version === 'string' ? manifest.version : null;
}

/** 该 profile 是否声明了这个依赖（没声明就不该由我们塞进去）。 */
function declaresDependency(profileDir) {
  const manifest = readJson(path.join(profileDir, 'package.json'));
  return Boolean(manifest?.dependencies?.[TRACKED_PACKAGE]);
}

/** 尝试拿锁；拿到返回释放函数，拿不到返回 null。 */
function acquireLock(profileDir) {
  const lockPath = path.join(profileDir, LOCK_FILE_NAME);
  try {
    const stat = fs.statSync(lockPath);
    if (Date.now() - stat.mtimeMs < LOCK_STALE_MS) return null;
    fs.rmSync(lockPath, { force: true }); // 陈旧锁：持有者已崩，抢占
  } catch {
    /* 没有锁文件 = 可以直接建 */
  }
  try {
    fs.writeFileSync(lockPath, `${process.pid} ${new Date().toISOString()}`, { flag: 'wx' });
  } catch {
    return null; // 别人刚建上
  }
  return () => {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      /* 释放失败不影响功能，陈旧锁会在下次启动被抢占 */
    }
  };
}

/** 跑 pnpm，返回 { ok, output }；超时视为失败。 */
function runPnpm(installRoot, profileDir, spec) {
  const pnpmBin = path.join(installRoot, 'bin', 'pnpm');
  const command = fs.existsSync(pnpmBin) ? pnpmBin : 'pnpm';
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const child = spawn(command, ['add', spec], {
      cwd: profileDir,
      env: { ...process.env, npm_config_yes: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finish = (ok, reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, output: output || reason || '' });
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(false, `超时 ${INSTALL_TIMEOUT_MS}ms`);
    }, INSTALL_TIMEOUT_MS);
    child.stdout?.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', (error) => finish(false, error.message));
    child.on('close', (code) => finish(code === 0, `退出码 ${code}`));
  });
}

/**
 * 同步单个 profile。返回 `{ action, from, to, message }`。
 * `action`：`skipped`（一致/未声明）/ `updated` / `failed`。
 */
async function syncOneProfile(profileDir, hostVersion, installRoot, log) {
  if (!declaresDependency(profileDir)) {
    return { action: 'skipped', message: '该 profile 未声明这个依赖，不代它添加' };
  }
  const installed = readInstalledVersion(profileDir);
  if (installed === hostVersion) {
    return { action: 'skipped', message: `已对齐 ${hostVersion}` };
  }

  const release = () => {};
  const releaseLock = acquireLock(profileDir);
  if (!releaseLock) {
    return { action: 'skipped', message: '另一个进程正在同步，跳过' };
  }
  try {
    const spec = `${TRACKED_PACKAGE}@${hostVersion}`;
    log.info(`${LOG_PREFIX_SYNC} ${path.basename(profileDir)}: ${installed ?? '(未安装)'} → ${hostVersion}，执行 pnpm add`);
    const result = await runPnpm(installRoot, profileDir, spec);
    const after = readInstalledVersion(profileDir);
    if (result.ok && after === hostVersion) {
      return { action: 'updated', from: installed, to: after, message: '已更新，重启后生效' };
    }
    return {
      action: 'failed',
      from: installed,
      to: after,
      message: `更新未成功（${result.output.trim().split('\n').slice(-2).join(' / ').slice(0, 200)}）；可手动执行：cd ${profileDir} && pnpm add ${spec}`,
    };
  } finally {
    releaseLock();
    release();
  }
}

const LOG_PREFIX_SYNC = '[browser-conductor] 同步 MCP 客户端：';

/**
 * 该不该在本次启动时做同步。
 *
 * 两条否决理由：
 * 1. 调用方显式关掉（`config.syncMcpClient === false`）
 * 2. **当前跑在 `node --test` 里**（`NODE_TEST_CONTEXT` 是 node 测试框架给子进程设的标记）。
 *    测试会反复调 `apply()`，而测试进程的 `DSH_HOME` 往往指向真实数据目录 ——
 *    不挡住的话，跑一次测试就可能真的去改生产 profile 的依赖。
 *
 * 抽成独立函数是为了能直接断言这两种否决；写在 `apply()` 内部时只能靠"跑一遍看文件有没有变"
 * 间接验证，而那种断言在探测不到安装根时会假绿。
 */
export function shouldSyncMcpClient(config = {}, env = process.env) {
  if (config?.syncMcpClient === false) return false;
  if (typeof env?.NODE_TEST_CONTEXT === 'string') return false;
  return true;
}

/**
 * 启动时的同步入口。
 *
 * **永不抛错、永不阻塞**：调用方 `void` 掉即可。所有异常都收敛成一条日志。
 *
 * @param {{ log: { info: Function, warn: Function }, env?: object, argv?: string[], execPath?: string }} options
 * @returns {Promise<Array<{ profile: string, action: string, message: string }>>}
 */
export async function syncMcpClientOnStart({
  log,
  env = process.env,
  argv = process.argv,
  execPath = process.execPath,
} = {}) {
  const results = [];
  try {
    const installRoot = detectInstallRoot(argv, env, execPath);
    const hostVersion = detectHostVersion(installRoot);
    if (!installRoot || !hostVersion) {
      // 探测不到就安静退出：这是增强功能，不该在日志里制造噪音
      return results;
    }
    const profiles = listProfiles(env);
    if (profiles.length === 0) return results;

    for (const profileDir of profiles) {
      const outcome = await syncOneProfile(profileDir, hostVersion, installRoot, log);
      results.push({ profile: profileDir, ...outcome });
      if (outcome.action === 'updated') {
        log.warn(`${LOG_PREFIX_SYNC} ${outcome.message}（宿主 ${hostVersion}）`);
      } else if (outcome.action === 'failed') {
        log.warn(`${LOG_PREFIX_SYNC} ${outcome.message}`);
      }
    }
  } catch (error) {
    log?.warn?.(`${LOG_PREFIX_SYNC} 跳过（${error instanceof Error ? error.message : String(error)}）`);
  }
  return results;
}
