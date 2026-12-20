/**
 * 升级 DSH 后自动修复 profile 里写死的旧版本路径。
 *
 * 背景：mcp.json 与 cordis.patch.yml 里为把浏览器服务接进 DSH，写死了版本专属路径：
 *   - MCP_BROWSER_ROOT / MCP_BROWSER_DOWNLOAD_DIR（<版本>/.dsh/mcp-browser-service）
 *   - mcp-client 那行的 env（同样版本专属）
 *   - wrapper 路径（<版本>/browser-conductor-wrapper.sh）
 * DSH 每次升级新建 <新版本>/.dsh，配置文件不会自动更新 —— 于是「每次升级都要重新配置」。
 *
 * 本脚本从 process.execPath（宿主 node 在 <安装根>/bin/node）动态推导当前版本，
 * 只替换「浏览器相关行」里指向旧版本的目录，不动其它插件（如 sub2api）的路径。
 *
 * 用法：
 *   node scripts/fix-profile-paths.mjs            # 只检查
 *   node scripts/fix-profile-paths.mjs --apply    # 真改（自动备份）
 */
import fs from 'node:fs';
import path from 'node:path';

const APPLY = process.argv.includes('--apply');
const BROWSER_MARKERS = ['MCP_BROWSER_', 'mcp-browser', 'browser-conductor'];

/** 从宿主 node 路径推导安装根 / 版本 / DSH_HOME / 数据根。 */
export function derivePaths(execPath = process.execPath) {
  const installRoot = path.resolve(execPath, '..', '..');
  let version;
  try {
    version = JSON.parse(fs.readFileSync(path.join(installRoot, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
  if (!version) return null;

  const appName = path.basename(installRoot);
  const volumeRoot = path.dirname(path.dirname(installRoot));
  const dataRoot = path.join(volumeRoot, '@appdata', appName, version);
  const dshHome = path.join(dataRoot, '.dsh');
  const wrapper = [
    path.join(dshHome, 'browser-conductor-wrapper.sh'),
    path.join(dataRoot, 'browser-conductor-wrapper.sh'),
  ].find(fs.existsSync) ?? null;

  return {
    installRoot,
    version,
    appName,
    volumeRoot,
    appdataPrefix: path.join(volumeRoot, '@appdata', appName),
    dataRoot,
    dshHome,
    serviceRoot: path.join(dshHome, 'mcp-browser-service'),
    wrapper,
    legacyWrapperRoot: path.join(dataRoot, 'browser-conductor-wrapper.sh'),
  };
}

/** 逐行替换：只动浏览器相关行里「<appdataPrefix>/<旧目录>/...」的旧版本段。 */
export function rewriteVersionPaths(text, derived) {
  if (!derived) return { text, count: 0 };
  const { appdataPrefix, dataRoot, serviceRoot, wrapper } = derived;
  const prefix = `${appdataPrefix}/`;
  let count = 0;

  const output = text.split('\n').map((line) => {
    if (!BROWSER_MARKERS.some((marker) => line.includes(marker))) return line;
    let changed = line;
    let index = changed.indexOf(prefix);
    while (index >= 0) {
      const rest = changed.slice(index + prefix.length);
      const slash = rest.indexOf('/');
      if (slash < 0) break;
      const oldDir = `${prefix}${rest.slice(0, slash)}`;
      if (oldDir !== dataRoot) {
        changed = changed.split(oldDir).join(dataRoot);
        count += 1;
      }
      index = changed.indexOf(prefix, index + dataRoot.length);
    }
    // 兜底：整段旧 service root / wrapper（防止上面按目录段替换漏掉）
    changed = changed.replace(
      new RegExp(`${appdataPrefix}/[^/"'\\s]+/\\.dsh/mcp-browser-service`, 'g'),
      serviceRoot,
    );
    if (wrapper) {
      // 旧版 wrapper 可能在版本根（<版本>/browser-conductor-wrapper.sh）或 .dsh 下；
      // 两处都替换成当前版本实际存在的位置。
      changed = changed.replace(
        new RegExp(`${appdataPrefix}/[^/"'\\s]+(?:/\\.dsh)?/browser-conductor-wrapper\\.sh`, 'g'),
        wrapper,
      );
    }
    return changed;
  });

  return { text: output.join('\n'), count };
}

/** 找要修的配置文件：DSH_HOME 根的 mcp.json + 每个 profile 的 cordis.patch.yml。 */
export function findConfigFiles(derived) {
  if (!derived) return [];
  const files = [];
  const globalMcp = path.join(derived.dshHome, 'mcp.json');
  if (fs.existsSync(globalMcp)) files.push(globalMcp);
  const profilesDir = path.join(derived.dshHome, 'profiles');
  let profiles = [];
  try {
    profiles = fs.readdirSync(profilesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(profilesDir, entry.name, 'cordis.patch.yml')))
      .map((entry) => entry.name);
  } catch { /* 无 profiles */ }
  for (const name of profiles) files.push(path.join(profilesDir, name, 'cordis.patch.yml'));
  return files;
}

function main() {
  const derived = derivePaths();
  if (!derived) {
    console.error('无法从 process.execPath 推导 DSH 版本（不是 DSH 的 node 环境？）');
    process.exit(1);
  }
  console.log(`DSH 版本: ${derived.version}`);
  console.log(`数据根  : ${derived.dataRoot}`);
  console.log(`wrapper : ${derived.wrapper ?? '(未找到)'}\n`);

  let total = 0;
  for (const file of findConfigFiles(derived)) {
    const original = fs.readFileSync(file, 'utf8');
    const { text, count } = rewriteVersionPaths(original, derived);
    const label = path.relative(derived.dshHome, file);
    if (count === 0) {
      console.log(`✓ ${label}: 无需改`);
      continue;
    }
    total += count;
    console.log(`${APPLY ? '已修' : '待修'} ${label}: ${count} 处`);
    if (APPLY) {
      const backup = `${file}.bak-${Date.now()}`;
      fs.writeFileSync(backup, original);
      fs.writeFileSync(file, text);
      console.log(`  备份: ${path.basename(backup)}`);
    }
  }
  console.log(`\n${APPLY ? '已修' : '待修'} ${total} 处${APPLY ? '' : '（加 --apply 真改）'}`);
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) main();
