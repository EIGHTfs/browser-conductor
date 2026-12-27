/**
 * 配置解析与运行目录。
 *
 * 优先级（高 → 低）：CLI 参数 > 环境变量 > $ROOT/config.json > 默认值。
 * 数值配置任何越界/非整数都**直接拒绝**，不让 NaN 静默打穿定时器与重启预算。
 *
 * 运行目录零写死：按 env(MCP_BROWSER_ROOT) → $XDG_RUNTIME_DIR/mcp-browser →
 * 系统临时目录下的 mcp-browser-<uid> 逐级推导；**不存在任何写死的用户绝对路径**。
 */
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { KERNEL_HINT, assertExecutable, detectKernels } from '../shared/detect-browser-kernel.mjs';

export const DEFAULTS = Object.freeze({
  port: 9333, // 公开（代理）CDP 端口；0 = 自动择取
  idleMs: 300_000, // 无客户端连接多久后守护进程自杀（5 分钟）
  // 有连接挂着但长时间没有任何工具活动时，也允许回收（防僵尸连接钉住守护一整天）。
  // 默认 15 分钟：正常一次调试会话远短于此，而无人使用时能自清。
  staleIdleMs: 900_000,
  // 单条 CDP 连接的最大寿命。超时强拆，防半开连接永久占着 connections 计数。
  maxConnectionMs: 600_000,
  maxRestarts: 5, // 滑动窗口内允许的重启次数
  restartWindowMs: 60_000,
  startTimeoutMs: 25_000,
  internalPortBase: 9300,
  maxTabs: 5, // 每个上下文标签上限（1 标签 ≈ 1 渲染进程，实测 +93MB）
  viewportWidth: 1920,
  viewportHeight: 1080,
  lines: 40,
});

/** 数值配置的合法区间：越界或非整数一律拒绝。 */
const LIMITS = Object.freeze({
  port: [0, 65535],
  idleMs: [1000, 24 * 3600_000],
  staleIdleMs: [1000, 24 * 3600_000],
  maxConnectionMs: [1000, 24 * 3600_000],
  maxRestarts: [0, 10_000],
  startTimeoutMs: [1000, 10 * 60_000],
  internalPortBase: [1, 65534],
  maxTabs: [1, 100],
  viewportWidth: [320, 7680],
  viewportHeight: [240, 4320],
  lines: [1, 100_000],
});

/**
 * 从 DSH 的 MCP 配置里反查浏览器服务的 root。
 *
 * 宿主（DSH）按 `$DSH_HOME/mcp.json` 里 `mcpServers.*.env` 拉起本守护进程，
 * 那份 env 只存在于宿主进程内部。CLI 在普通 shell 里跑时拿不到它，
 * 若只按 XDG/临时目录推导就会指向另一处空目录 —— 于是 `browsersvc stop`
 * 看不见正在跑的守护进程，只报"未运行"，用户只能去手动 kill。
 * 这里按**同一份配置**反查，CLI 与宿主就指向同一个 root。
 *
 * 只读、找不到就返回 null（由调用方继续走后面的推导），不写任何东西。
 * 配置损坏也当没有 —— 宁可退回原推导，也不要因为解析失败让 CLI 直接崩。
 */
function dshConfiguredRoot(env = process.env, found = existsSync, read = readFileSync) {
  const dshHome = env.DSH_HOME?.trim();
  if (!dshHome) return null;
  const file = join(dshHome, 'mcp.json');
  if (!found(file)) return null;
  try {
    const servers = JSON.parse(read(file, 'utf8'))?.mcpServers ?? {};
    for (const entry of Object.values(servers)) {
      const root = entry?.env?.MCP_BROWSER_ROOT;
      // MCP_BROWSER_ROOT 是浏览器服务专属变量，命中即是本服务；不必再匹配 args
      if (typeof root === 'string' && root.trim()) return root.trim();
    }
  } catch {
    /* 配置损坏/不可读：退回后面的推导 */
  }
  return null;
}

/**
 * 运行根目录：状态文件、内核 profile、观测日志都在这下面。
 * 只经 env / DSH 配置 / XDG / 系统临时目录推导，不出现任何写死的用户目录。
 */
export function defaultRoot(env = process.env, found = existsSync) {
  const fromEnv = env.MCP_BROWSER_ROOT?.trim();
  if (fromEnv) return fromEnv;
  const fromDsh = dshConfiguredRoot(env, found);
  if (fromDsh) return fromDsh;
  const dshHome = env.DSH_HOME?.trim();
  if (dshHome) {
    // 没有 mcp.json 时的兜底：DSH 也把这个目录当作服务根
    const underDsh = join(dshHome, 'mcp-browser-service');
    if (found(underDsh)) return underDsh;
  }
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (runtimeDir) return join(runtimeDir, 'mcp-browser');
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return join(tmpdir(), `mcp-browser-${uid}`);
}

/** 读 $ROOT/config.json（缺失或损坏返回 {}，由调用方按空配置处理）。 */
export function readConfigFile(root) {
  const file = join(root, 'config.json');
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 解析数值配置：空值走下一级，非整数或越界抛错（CLI 会把它转成 exit 2）。
 * @param {unknown} value 原始值
 * @param {string} key 配置名（用于报错文案与区间查表）
 */
export function parseNumber(value, key) {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  const [low, high] = LIMITS[key];
  if (!Number.isInteger(parsed)) throw new Error(`无效的 ${key}：${JSON.stringify(value)}（需要整数）`);
  if (parsed < low || parsed > high) throw new Error(`无效的 ${key}：${parsed}（允许 ${low}..${high}）`);
  return parsed;
}

/** 视口：接受 "1920x1080" 字符串或 {width,height}；越界夹到合法范围而非拒绝启动（自愈）。 */
function clampViewportAxis(text, key) {
  const [low, high] = LIMITS[key];
  const parsed = Number(String(text).trim());
  if (!Number.isInteger(parsed)) throw new Error(`无效的 ${key}：${JSON.stringify(text)}（需要整数）`);
  return Math.min(high, Math.max(low, parsed));
}

function parseViewport(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = typeof value === 'string' ? value.split(/[xх*×]/) : [value.width, value.height];
  if (raw.length !== 2) throw new Error(`无效的 viewport：${JSON.stringify(value)}（形如 1920x1080）`);
  return {
    width: clampViewportAxis(raw[0], 'viewportWidth'),
    height: clampViewportAxis(raw[1], 'viewportHeight'),
  };
}

const firstDefined = (...values) => values.find((value) => value !== undefined && value !== null && value !== '');

/** 布尔配置：接受 true/false 与 "true"/"false"/"1"/"0"，其余走默认值（不做隐式真值判断）。 */
function toBoolean(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(text)) return true;
  if (['false', '0', 'no', 'off'].includes(text)) return false;
  return fallback;
}

/**
 * 合并出最终配置。
 * @param {object} cli CLI 参数（camelCase）
 * @param {NodeJS.ProcessEnv} env
 */
export function resolveConfig(cli = {}, env = process.env) {
  const root = cli.root ?? defaultRoot(env);
  const file = readConfigFile(root);
  const pick = (key, envKey) => firstDefined(
    parseNumber(cli[key], key),
    parseNumber(envKey ? env[envKey] : undefined, key),
    parseNumber(file[key], key),
  );
  const viewport = parseViewport(firstDefined(cli.viewport, env.MCP_BROWSER_VIEWPORT, file.viewport)) ?? {};
  const config = {
    root,
    port: pick('port', 'MCP_BROWSER_PORT') ?? DEFAULTS.port,
    idleMs: pick('idleMs', 'MCP_BROWSER_IDLE_MS') ?? DEFAULTS.idleMs,
    staleIdleMs: pick('staleIdleMs', 'MCP_BROWSER_STALE_IDLE_MS') ?? DEFAULTS.staleIdleMs,
    maxConnectionMs: pick('maxConnectionMs', 'MCP_BROWSER_MAX_CONNECTION_MS') ?? DEFAULTS.maxConnectionMs,
    maxRestarts: pick('maxRestarts') ?? DEFAULTS.maxRestarts,
    restartWindowMs: DEFAULTS.restartWindowMs,
    startTimeoutMs: pick('startTimeoutMs') ?? DEFAULTS.startTimeoutMs,
    internalPortBase: pick('internalPortBase') ?? DEFAULTS.internalPortBase,
    maxTabs: pick('maxTabs', 'MCP_BROWSER_MAX_TABS') ?? DEFAULTS.maxTabs,
    viewportWidth: viewport.width ?? DEFAULTS.viewportWidth,
    viewportHeight: viewport.height ?? DEFAULTS.viewportHeight,
    userDataDir: firstDefined(cli.userDataDir, env.MCP_BROWSER_PROFILE, file.userDataDir) || join(root, 'profile'),
    downloadDir: firstDefined(cli.downloadDir, env.MCP_BROWSER_DOWNLOAD_DIR, file.downloadDir) || null,
    // 落盘路径约束：默认关闭（savePath 允许任意绝对路径）。需要限制时开这个开关，
    // 开启后越界会报 BROWSER_SAVE_BLOCKED。单次调用也能用 restrictSavePath 覆盖。
    restrictSavePath: toBoolean(firstDefined(cli.restrictSavePath, env.MCP_BROWSER_RESTRICT_SAVE_PATH, file.restrictSavePath), false),
    // 观测开关：默认都采集；关掉可以避免 console/network 里出现敏感内容
    captureConsole: toBoolean(firstDefined(cli.captureConsole, env.MCP_BROWSER_CAPTURE_CONSOLE, file.captureConsole), true),
    captureNetwork: toBoolean(firstDefined(cli.captureNetwork, env.MCP_BROWSER_CAPTURE_NETWORK, file.captureNetwork), true),
    kernel: null,
    kernelKind: null,
    kernelSource: null,
  };
  const wrapper = firstDefined(cli.wrapper, env.MCP_BROWSER_WRAPPER, file.wrapper);
  const chrome = firstDefined(cli.kernel, env.MCP_BROWSER_CHROME, file.kernel);
  if (wrapper) {
    config.kernel = wrapper;
    config.kernelKind = 'wrapper';
    config.kernelSource = cli.wrapper ? 'cli' : env.MCP_BROWSER_WRAPPER ? 'env' : 'config';
  } else if (chrome) {
    config.kernel = chrome;
    config.kernelKind = 'chrome';
    config.kernelSource = cli.kernel ? 'cli' : env.MCP_BROWSER_CHROME ? 'env' : 'config';
  } else {
    const [first] = detectKernels(env, existsSync);
    if (first) {
      config.kernel = first.path;
      config.kernelKind = first.kind;
      config.kernelSource = first.source;
    }
  }
  return config;
}

/** 内核提示文案的权威来源在共享模块里（自包含约束），这里转出给 CLI 用。 */
export { KERNEL_HINT };

/** 选定内核必须真的能执行，否则在 spawn 之前失败（不降级、不静默）。 */
export function assertKernel(config) {
  if (!config.kernel) {
    const error = new Error(KERNEL_HINT);
    error.code = 'KERNEL_MISSING';
    throw error;
  }
  try {
    assertExecutable(config.kernel);
  } catch (cause) {
    const error = new Error(`${cause.message}。${KERNEL_HINT}`);
    error.code = 'KERNEL_UNUSABLE';
    error.cause = cause;
    throw error;
  }
  return config.kernel;
}

/**
 * 下载/截图落盘目录。
 *
 * 依据（不是机器布局猜测，故保留固定候选）：
 *  - `XDG_DOWNLOAD_DIR` 是 freedesktop xdg-user-dirs 标准变量，描述"用户可见的下载位置"；
 *  - 家目录下的 `下载/Downloads/ダウンロード` 是各语言环境的**用户可见目录名**；
 *  - 都没有时回落 `<home>/Downloads`（真正写盘时才创建）。
 * 也允许 CLI/env/config 显式指定 downloadDir 覆盖全部候选。
 */
export function resolveDownloadDir(config = {}, env = process.env, found = existsSync) {
  if (config.downloadDir) return config.downloadDir;
  const home = homedir();
  const candidates = [env.XDG_DOWNLOAD_DIR, ...['下载', 'Downloads', 'ダウンロード'].map((name) => join(home, name))];
  const existing = candidates.find((dir) => typeof dir === 'string' && dir.length > 0 && found(dir));
  return existing ?? join(home, 'Downloads');
}

/** 建运行目录并把权限收敛回 0700（mkdirSync 的 mode 只对新建生效）。 */
export function ensureRoot(root) {
  const profile = join(root, 'profile');
  for (const dir of [root, profile]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* 只读挂载等场景改不了权限，继续（读写本身会再报错） */
    }
  }
  const log = logFile(root);
  if (existsSync(log)) {
    try {
      chmodSync(log, 0o600);
    } catch {
      /* 同上 */
    }
  }
  return root;
}

export const stateFile = (root) => join(root, 'service.json');
export const logFile = (root) => join(root, 'service.log');

/** 状态文件权限必须是 0600（里面躺着访问公开端口的 token）。 */
export function assertStateMode(file) {
  const mode = statSync(file).mode & 0o777;
  return mode === 0o600;
}

/** 可执行位检查的薄封装（供 CLI 自我诊断用）。 */
export function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
