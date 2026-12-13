/**
 * MCP 客户端版本同步的断言（纯逻辑 + 临时目录，不起浏览器、不跑 pnpm）。
 *
 * 这组存在的理由：这个功能会在宿主启动时**自动改 profile 的依赖**，改错了会让
 * 插件装不上。所以要把「探测」和「什么时候该动手」钉死，而真正的 pnpm 安装只在
 * 版本确实不一致时才发生 —— 测试里只覆盖「不该动手」和「探测」这两条安全路径。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  detectHostVersion,
  shouldSyncMcpClient,
  detectInstallRoot,
  listProfiles,
  readInstalledVersion,
  syncMcpClientOnStart,
} from '../../lib/dsh/sync-mcp-client.mjs';

const TRACKED = '@deepseek-ai/dsh-mcp-client';
const PROBE = '@deepseek-ai/dsh-llm';

/** 造一个假的 DSH 安装根（只有判定版本要用的那个核心包）。 */
function makeInstallRoot(version) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-root-'));
  const probeDir = path.join(root, 'node_modules', '@deepseek-ai', 'dsh-llm');
  fs.mkdirSync(probeDir, { recursive: true });
  fs.writeFileSync(path.join(probeDir, 'package.json'), JSON.stringify({ name: PROBE, version }));
  fs.mkdirSync(path.join(root, 'apps', 'cli', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(root, 'apps', 'cli', 'lib', 'bin.js'), '');
  return root;
}

/** 造一个 profile：可选是否声明依赖、是否已装 mcp-client。 */
function makeProfile(dshHome, name, { declares = true, installedVersion = null } = {}) {
  const dir = path.join(dshHome, 'profiles', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: `profile-${name}`, dependencies: declares ? { [TRACKED]: '^0.0.0' } : {} }),
  );
  if (installedVersion) {
    const pkgDir = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-mcp-client');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: TRACKED, version: installedVersion }));
  }
  return dir;
}

/** 静默 logger，记录 warn 以便断言「失败时有没有说清楚」。 */
function makeLog() {
  const warns = [];
  return { warns, log: { info: () => {}, warn: (message) => warns.push(message) } };
}

test('detectInstallRoot：从 argv 里的 bin.js 上溯出安装根', () => {
  const root = makeInstallRoot('9.9.9');
  const entry = path.join(root, 'apps', 'cli', 'lib', 'bin.js');
  assert.equal(detectInstallRoot(['/usr/bin/node', entry], {}, '/nonexistent/node'), root);
});

test('detectInstallRoot：argv 里没有时用 DSH_REPAIR_ENTRY 兜底', () => {
  const root = makeInstallRoot('9.9.9');
  const entry = path.join(root, 'apps', 'cli', 'lib', 'bin.js');
  assert.equal(detectInstallRoot([], { DSH_REPAIR_ENTRY: entry }, '/nonexistent/node'), root);
});

test('detectInstallRoot：前两条都拿不到时用 execPath 上溯兜底', () => {
  const root = makeInstallRoot('9.9.9');
  // 模拟「插件被别的进程加载」：argv 里没有 bin.js、也没有 DSH_REPAIR_ENTRY
  const execPath = path.join(root, 'bin', 'node');
  assert.equal(detectInstallRoot(['/usr/bin/node'], {}, execPath), root);
});

test('detectInstallRoot：三条路都不通时返回 null（不猜路径）', () => {
  assert.equal(detectInstallRoot(['/usr/bin/node'], {}, '/nonexistent/bin/node'), null);
});

test('detectHostVersion：读核心包的实际版本，而不是猜目录名', () => {
  const root = makeInstallRoot('1.2.3-rc.7');
  assert.equal(detectHostVersion(root), '1.2.3-rc.7');
  assert.equal(detectHostVersion(null), null);
});

test('listProfiles：只列有 package.json 的 profile 目录', () => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-'));
  makeProfile(dshHome, 'web');
  makeProfile(dshHome, 'cli');
  fs.mkdirSync(path.join(dshHome, 'profiles', 'not-a-profile'), { recursive: true }); // 没有 package.json
  const found = listProfiles({ DSH_HOME: dshHome }).map((dir) => path.basename(dir)).sort();
  assert.deepEqual(found, ['cli', 'web']);
});

test('listProfiles：没有 DSH_HOME 时返回空（不扫全盘）', () => {
  assert.deepEqual(listProfiles({}), []);
});

test('readInstalledVersion：没装返回 null', () => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-'));
  const profileDir = makeProfile(dshHome, 'web');
  assert.equal(readInstalledVersion(profileDir), null);
});

test('syncMcpClientOnStart：版本已一致时不动手（零副作用）', async () => {
  const root = makeInstallRoot('2.0.0');
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-'));
  const profileDir = makeProfile(dshHome, 'web', { installedVersion: '2.0.0' });
  const { log, warns } = makeLog();

  const results = await syncMcpClientOnStart({
    log,
    env: { DSH_HOME: dshHome },
    argv: ['/usr/bin/node', path.join(root, 'apps', 'cli', 'lib', 'bin.js')],
  });

  assert.equal(results.length, 1);
  assert.equal(results[0].action, 'skipped');
  assert.equal(warns.length, 0, '一致时不该有 warn');
  // 关键：不该写锁文件（说明根本没进入安装流程）
  assert.equal(fs.existsSync(path.join(profileDir, '.dsh-mcp-client-sync.lock')), false);
});

test('syncMcpClientOnStart：profile 没声明该依赖时不去添加', async () => {
  const root = makeInstallRoot('2.0.0');
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-'));
  makeProfile(dshHome, 'web', { declares: false });
  const { log, warns } = makeLog();

  const results = await syncMcpClientOnStart({
    log,
    env: { DSH_HOME: dshHome },
    argv: ['/usr/bin/node', path.join(root, 'apps', 'cli', 'lib', 'bin.js')],
  });

  assert.equal(results[0].action, 'skipped');
  assert.match(results[0].message, /未声明/);
  assert.equal(warns.length, 0);
});

test('syncMcpClientOnStart：探测不到安装根时安静退出（不报错、不刷日志）', async () => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-'));
  makeProfile(dshHome, 'web', { installedVersion: '1.0.0' });
  const { log, warns } = makeLog();

  // execPath 显式给一个不存在的路径：否则会命中真实安装根，可能真的去跑 pnpm
  const results = await syncMcpClientOnStart({
    log,
    env: { DSH_HOME: dshHome },
    argv: ['/usr/bin/node'],
    execPath: '/nonexistent/bin/node',
  });

  assert.deepEqual(results, [], '探测不到宿主版本时应返回空');
  assert.equal(warns.length, 0, '这是增强功能，探测失败不该制造噪音');
});

test('syncMcpClientOnStart：内部异常也被吞掉（绝不让插件加载失败）', async () => {
  const { log } = makeLog();
  // 传入会抛错的 env（listProfiles 内部对 DSH_HOME 做 readdirSync，给个不存在的深层路径）
  const results = await syncMcpClientOnStart({
    log,
    env: { DSH_HOME: '/nonexistent/\u0000/bad' },
    argv: ['/usr/bin/node'],
    execPath: '/nonexistent/bin/node',
  });
  assert.deepEqual(results, []);
});

test('shouldSyncMcpClient：node --test 环境下不跑（防测试改生产 profile）', () => {
  assert.equal(shouldSyncMcpClient({}, { NODE_TEST_CONTEXT: 'child-v8' }), false);
  assert.equal(shouldSyncMcpClient({}, {}), true, '非测试环境默认要跑');
});

test('shouldSyncMcpClient：配置显式关闭时不跑', () => {
  assert.equal(shouldSyncMcpClient({ syncMcpClient: false }, {}), false);
  assert.equal(shouldSyncMcpClient({ syncMcpClient: true }, {}), true);
  // 显式 true 也挡不住测试环境（测试里永远不跑）
  assert.equal(shouldSyncMcpClient({ syncMcpClient: true }, { NODE_TEST_CONTEXT: 'child-v8' }), false);
});

test('shouldSyncMcpClient：缺省入参不抛错', () => {
  // 只断言「不抛」与显式入参的行为：默认 env 是 process.env，
  // 而测试进程本身带 NODE_TEST_CONTEXT，写死期望值会让这条断言随环境漂移。
  assert.doesNotThrow(() => shouldSyncMcpClient());
  assert.equal(shouldSyncMcpClient(undefined, {}), true);
  assert.equal(shouldSyncMcpClient({}, {}), true);
});
