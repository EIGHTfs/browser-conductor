#!/usr/bin/env node
/**
 * 按需下载 Chrome for Testing 的 chrome-headless-shell（不随包分发内核）。
 *
 * 为什么要有它：把一个 190MB 的浏览器塞进仓库/安装包没有意义——版本会被上游淘汰，
 * 而"下载 + 校验 + 解压 + 定位可执行文件"这几步完全可以按需做一次。
 *
 * 自包含约束（与 fetch-cjk-fonts.mjs 同规格）：只依赖 `node:` 内置 + 系统 7z；
 * 7z 不存在时**显式报错并给安装建议**，不静默降级（不同解压器的行为差异比"下不下来"更难查）。
 *
 * 用法：
 *   node lib/shared/fetch-browser.mjs                    # 下载当前 Stable 的 headless-shell
 *   node lib/shared/fetch-browser.mjs --version 157.0.8103.78
 *   node lib/shared/fetch-browser.mjs --channel beta
 *   node lib/shared/fetch-browser.mjs --dir <目录>        # 默认 $MCP_BROWSER_ROOT/browsers 或 ./browsers
 *   node lib/shared/fetch-browser.mjs --dry-run           # 只查元数据：下什么版本、多大、解到哪
 *
 * 注意：linux 下 headless-shell 仍需要系统库（libatk 等）；没有系统库时用 LD_LIBRARY_PATH
 * 指向用户态库，或安装对应系统包。本脚本只负责内核文件本身。
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Chrome for Testing 的元数据入口（稳定版一览 / 全部已知版本）。 */
export const LAST_KNOWN_GOOD_URL = 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';
export const KNOWN_GOOD_VERSIONS_URL = 'https://googlechromelabs.github.io/chrome-for-testing/known-good-versions-with-downloads.json';

/** 支持的通道（大写到 API 里的 channels 键）。 */
export const CHANNELS = Object.freeze(['stable', 'beta', 'dev', 'canary']);

/** 版本号形态：157.0.8103.78 */
const VERSION_PATTERN = /^\d+\.\d+\.\d+\.\d+$/;

/** 下载产品名（Playwright 的 chromium 包与它不同名，这里只做 CFT）。 */
const PRODUCT = 'chrome-headless-shell';

/** 解出来的可执行文件名（Windows 带 .exe）。 */
const binaryName = (platform) => (platform === 'win64' ? `${PRODUCT}.exe` : PRODUCT);

/**
 * 平台映射：process.platform/arch → CFT 的 platform 标识。
 * @param {string} [platform] process.platform
 * @param {string} [arch] process.arch
 */
export function pickPlatform(platform = process.platform, arch = process.arch) {
  if (platform === 'linux') return 'linux64';
  if (platform === 'darwin') return arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
  if (platform === 'win32') return 'win64';
  throw new Error(`不支持的平台：${platform}/${arch}（CFT 只提供 linux64 / mac-arm64 / mac-x64 / win64）`);
}

/**
 * 解析命令行参数。
 * @param {string[]} argv
 */
export function parseArgs(argv = []) {
  const options = { version: null, channel: 'stable', dir: null, dryRun: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${token} 需要一个值`);
      index += 1;
      return next;
    };
    if (token === '--dry-run') options.dryRun = true;
    else if (token === '--help' || token === '-h') options.help = true;
    else if (token === '--version') options.version = value();
    else if (token.startsWith('--version=')) options.version = token.slice('--version='.length);
    else if (token === '--channel') options.channel = value();
    else if (token.startsWith('--channel=')) options.channel = token.slice('--channel='.length);
    else if (token === '--dir') options.dir = value();
    else if (token.startsWith('--dir=')) options.dir = token.slice('--dir='.length);
    else throw new Error(`未知参数：${token}`);
  }
  if (options.version !== null && !VERSION_PATTERN.test(options.version)) {
    throw new Error(`--version 格式不合法：${options.version}（应形如 157.0.8103.78）`);
  }
  const channel = String(options.channel ?? '').toLowerCase();
  if (!CHANNELS.includes(channel)) {
    throw new Error(`--channel 不合法：${options.channel}（可选 ${CHANNELS.join(' / ')}）`);
  }
  options.channel = channel;
  return options;
}

/** 默认下载根：$MCP_BROWSER_ROOT/browsers，否则当前目录下的 browsers。 */
export function defaultDir(env = process.env, cwd = process.cwd()) {
  const root = env.MCP_BROWSER_ROOT?.trim();
  return root ? join(root, 'browsers') : join(cwd, 'browsers');
}

/**
 * 从元数据里挑出下载地址。
 * @param {object} metadata API 返回的 JSON
 * @param {{channel?: string, version?: string|null, platform: string}} options
 */
export function findDownload(metadata, { channel = 'stable', version = null, platform }) {
  const channelKey = channel.charAt(0).toUpperCase() + channel.slice(1);
  const entry = version
    ? (metadata?.versions ?? []).find((item) => item.version === version)
    : metadata?.channels?.[channelKey];
  if (!entry) {
    throw new Error(version ? `元数据里找不到版本 ${version}` : `元数据里找不到通道 ${channelKey}`);
  }
  const list = entry?.downloads?.[PRODUCT] ?? [];
  const match = list.find((item) => item.platform === platform);
  if (!match) throw new Error(`${entry.version} 没有 ${platform} 的 ${PRODUCT} 包（可用：${list.map((item) => item.platform).join(', ')}）`);
  return { version: entry.version, url: match.url };
}

/** 探测系统里有没有 7z（PATH 扫描 + 可执行位校验；不写死任何绝对路径）。 */
export function detect7z(env = process.env) {
  for (const dir of String(env.PATH ?? '').split(':')) {
    if (!dir) continue;
    const candidate = join(dir, '7z');
    try {
      if (statSync(candidate).isFile()) {
        const probe = spawnSync(candidate, ['i'], { stdio: 'ignore' });
        if (!probe.error) return candidate;
      }
    } catch {
      /* 继续找 */
    }
  }
  return null;
}

/** 默认的网络取 JSON。 */
async function defaultFetchJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`元数据请求失败：HTTP ${response.status}（${url}）`);
  return response.json();
}

/** 默认的下载实现：流式写 `.part`，校验 Content-Length，再改名。 */
async function defaultDownload(url, targetPath, { log = () => {} } = {}) {
  const response = await fetch(url, { signal: AbortSignal.timeout(600_000), redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`下载失败：HTTP ${response.status}（${url}）`);
  const expected = Number(response.headers.get('content-length') ?? NaN);
  const partPath = `${targetPath}.part`;
  const handle = await open(partPath, 'w', 0o644);
  let written = 0;
  try {
    for await (const chunk of response.body) {
      await handle.write(chunk);
      written += chunk.length;
    }
  } finally {
    await handle.close();
  }
  if (Number.isFinite(expected) && expected > 0 && written !== expected) {
    rmSync(partPath, { force: true });
    throw new Error(`下载不完整：期望 ${expected} 字节，实际 ${written} 字节`);
  }
  renameSync(partPath, targetPath);
  log(`已下载 ${targetPath}（${written} 字节）`);
  return written;
}

/** 默认的解压实现：7z x <zip> -o<dir> -y。 */
function defaultExtract(zipPath, outDir, sevenZip) {
  const result = spawnSync(sevenZip, ['x', zipPath, `-o${outDir}`, '-y'], { encoding: 'utf8' });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split('\n').slice(-3).join(' | ');
    throw new Error(`7z 解压失败（退出码 ${result.status}）：${detail || '无输出'}`);
  }
}

/**
 * 建安装器（依赖可注入，测试里不必真下载 190MB）。
 * @param {object} [overrides]
 */
export function createInstaller(overrides = {}) {
  const deps = {
    fetchJson: defaultFetchJson,
    download: defaultDownload,
    extract: defaultExtract,
    has7z: detect7z,
    log: (message) => process.stdout.write(`${message}\n`),
    fs: { chmodSync, existsSync, mkdirSync, rmSync, statSync },
    ...overrides,
  };

  /**
   * 确保目标目录里有一份可用的 headless-shell。
   * @param {{version?: string|null, channel?: string, dir: string, dryRun?: boolean, platform?: string}} options
   */
  async function ensureBrowser({ version = null, channel = 'stable', dir, dryRun = false, platform = pickPlatform() } = {}) {
    const targetDir = dir ?? defaultDir();
    const installDir = join(targetDir, `${PRODUCT}-${platform}`);
    const binary = join(installDir, binaryName(platform));

    // 幂等：已经有可执行文件就直接报"跳过"，不再碰网络
    if (deps.fs.existsSync(binary)) {
      const size = deps.fs.statSync(binary).size;
      deps.log(`已存在，跳过下载：${binary}（${(size / 1024 / 1024).toFixed(1)} MB）`);
      return { skipped: true, path: binary, platform, dir: installDir };
    }
    // 目录在但结构不对：不覆盖（里面可能有用户自己的东西）
    if (deps.fs.existsSync(installDir)) {
      throw new Error(`目标目录已存在但找不到可执行文件：${installDir}\n拒绝覆盖已有目录，请先自行清理或换 --dir`);
    }

    const metadataUrl = version ? KNOWN_GOOD_VERSIONS_URL : LAST_KNOWN_GOOD_URL;
    const metadata = await deps.fetchJson(metadataUrl); // dry-run 也只走到这里
    const found = findDownload(metadata, { channel, version, platform });
    const zipName = `${PRODUCT}-${platform}.zip`;
    const zipPath = join(targetDir, zipName);

    if (dryRun) {
      deps.log(`[dry-run] 版本：${found.version}（${channel}）`);
      deps.log(`[dry-run] 下载：${found.url}`);
      deps.log(`[dry-run] 解压到：${installDir}`);
      deps.log(`[dry-run] 可执行文件：${binary}`);
      deps.log('[dry-run] 未写入任何文件');
      return { dryRun: true, version: found.version, url: found.url, path: binary, platform, dir: installDir };
    }

    const sevenZip = deps.has7z();
    if (!sevenZip) {
      throw new Error('找不到 7z（解压需要它）：请先安装 7-Zip 或 p7zip，确保 `7z` 在 PATH 里；本工具不内置解压器');
    }

    deps.fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 });
    try {
      const bytes = await deps.download(found.url, zipPath, { log: deps.log });
      deps.extract(zipPath, targetDir, sevenZip);
      if (!deps.fs.existsSync(binary)) {
        throw new Error(`解压完成但没找到可执行文件：${binary}（压缩包结构可能变了）`);
      }
      deps.fs.chmodSync(binary, 0o755);
      // 压缩包只是中间产物：装好就删，避免目录里长期躺着 100MB+ 的 zip
      deps.fs.rmSync(zipPath, { force: true });
      deps.log(`已安装：${binary}`);
      deps.log(`用法：export MCP_BROWSER_CHROME=${binary}`);
      if (platform === 'linux64') {
        deps.log('注意：linux 上 headless-shell 仍需要系统库（libatk 等）。没有系统库时：');
        deps.log('  export LD_LIBRARY_PATH=<用户态库目录>:$LD_LIBRARY_PATH');
        deps.log('中文页面还需要 fontconfig 能找到字体（FONTCONFIG_FILE 指向可用的 fonts.conf）。');
      }
      return { skipped: false, version: found.version, bytes, path: binary, platform, dir: installDir };
    } catch (error) {
      // 失败不留半截：删掉这次下下来的包与可能建了一半的安装目录
      deps.fs.rmSync(zipPath, { force: true });
      deps.fs.rmSync(`${zipPath}.part`, { force: true });
      if (deps.fs.existsSync(installDir) && !deps.fs.existsSync(binary)) deps.fs.rmSync(installDir, { recursive: true, force: true });
      throw error;
    }
  }

  return { ensureBrowser };
}

const USAGE = `用法：node lib/shared/fetch-browser.mjs [--version <x.y.z.w>] [--channel stable|beta|dev|canary] [--dir <目录>] [--dry-run]

  --version  指定版本（省略则取通道当前版本）
  --channel  stable（默认）/ beta / dev / canary
  --dir      安装目录（默认 $MCP_BROWSER_ROOT/browsers 或 ./browsers）
  --dry-run  只查元数据，不下载、不写文件`;

/** CLI 入口（被 import 时不执行）。 */
async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  try {
    const installer = createInstaller();
    const result = await installer.ensureBrowser({ ...options, dir: options.dir ?? defaultDir() });
    if (result.skipped) process.stdout.write('（已安装，本次未下载）\n');
  } catch (error) {
    process.stderr.write(`失败：${error.message}\n`);
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) await main(process.argv.slice(2));
