/**
 * 规格：按需下载 headless-shell（lib/shared/fetch-browser.mjs）
 *
 * 分层：纯逻辑 + 文件系统，**不联网、不下载 190MB**——API 响应、下载、解压、7z 探测全部注入假实现，
 * 真下载留给用户手动跑一次验证（`node lib/shared/fetch-browser.mjs --dry-run` 也足够验证元数据链路）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  CHANNELS,
  KNOWN_GOOD_VERSIONS_URL,
  LAST_KNOWN_GOOD_URL,
  createInstaller,
  defaultDir,
  detect7z,
  findDownload,
  parseArgs,
  pickPlatform,
} from '../../lib/shared/fetch-browser.mjs';

const VERSION = '157.0.8103.78';
const FAKE_URL = 'https://example.test/chrome-headless-shell-linux64.zip';

/** 构造与 CFT API 同形的元数据。 */
function metadata({ version = VERSION, platform = 'linux64' } = {}) {
  const downloads = { 'chrome-headless-shell': [{ platform, url: FAKE_URL }] };
  return {
    channels: { Stable: { version, downloads }, Beta: { version: `${version}-beta`, downloads } },
    versions: [{ version, downloads }],
  };
}

function withRoot(label, run) {
  const root = mkdtempSync(join(tmpdir(), `mcpb-fetch-${label}-`));
  return Promise.resolve()
    .then(() => run(root))
    .finally(() => rmSync(root, { recursive: true, force: true }));
}

/** 假安装器：记录调用次数，2 号参数可覆盖行为。 */
function fakeInstaller(root, overrides = {}) {
  const calls = { fetchJson: [], download: [], extract: [], logs: [] };
  const installer = createInstaller({
    fetchJson: async (url) => {
      calls.fetchJson.push(url);
      return metadata(overrides.metadataOptions ?? {});
    },
    download: async (url, targetPath) => {
      calls.download.push({ url, targetPath });
      if (overrides.downloadFails) throw new Error('模拟网络中断');
      writeFileSync(targetPath, 'PK-fake-zip');
      return 13;
    },
    extract: (zipPath, outDir) => {
      calls.extract.push({ zipPath, outDir });
      if (overrides.extractFails) throw new Error('7z 解压失败（退出码 2）：模拟损坏包');
      const installDir = join(outDir, 'chrome-headless-shell-linux64');
      mkdirSync(installDir, { recursive: true, mode: 0o755 });
      writeFileSync(join(installDir, 'chrome-headless-shell'), '#!/bin/sh\n');
    },
    has7z: () => (overrides.no7z ? null : 'fake-7z-binary'),
    log: (message) => calls.logs.push(message),
    ...overrides.deps,
  });
  void root;
  return { installer, calls };
}

// ── 参数与平台映射 ────────────────────────────────────────────────────────

test('pickPlatform 覆盖四个平台', () => {
  assert.equal(pickPlatform('linux', 'x64'), 'linux64');
  assert.equal(pickPlatform('darwin', 'arm64'), 'mac-arm64');
  assert.equal(pickPlatform('darwin', 'x64'), 'mac-x64');
  assert.equal(pickPlatform('win32', 'x64'), 'win64');
  assert.throws(() => pickPlatform('freebsd', 'x64'), /不支持的平台/);
});

test('parseArgs 校验版本格式与通道取值', () => {
  assert.deepEqual(parseArgs([]), { version: null, channel: 'stable', dir: null, dryRun: false, help: false });
  assert.equal(parseArgs(['--version', VERSION]).version, VERSION);
  assert.equal(parseArgs([`--version=${VERSION}`]).version, VERSION);
  assert.equal(parseArgs(['--channel', 'beta']).channel, 'beta');
  assert.equal(parseArgs(['--dry-run']).dryRun, true);
  assert.throws(() => parseArgs(['--version', '157.0']), /--version 格式不合法/);
  assert.throws(() => parseArgs(['--version', 'latest']), /--version 格式不合法/);
  assert.throws(() => parseArgs(['--channel', 'nightly']), /--channel 不合法/);
  assert.throws(() => parseArgs(['--unknown']), /未知参数/);
  assert.throws(() => parseArgs(['--dir']), /需要一个值/);
  assert.deepEqual([...CHANNELS], ['stable', 'beta', 'dev', 'canary']);
});

test('findDownload 按平台挑 URL，缺平台时列出可用项', () => {
  const found = findDownload(metadata(), { channel: 'stable', platform: 'linux64' });
  assert.equal(found.url, FAKE_URL);
  assert.equal(found.version, VERSION);
  const byVersion = findDownload(metadata(), { version: VERSION, platform: 'linux64' });
  assert.equal(byVersion.url, FAKE_URL);
  assert.throws(() => findDownload(metadata(), { platform: 'win64' }), /没有 win64/);
  assert.throws(() => findDownload(metadata(), { version: '1.2.3.4', platform: 'linux64' }), /找不到版本/);
  assert.throws(() => findDownload({}, { channel: 'canary', platform: 'linux64' }), /找不到通道/);
});

test('defaultDir 跟随 MCP_BROWSER_ROOT，否则落到当前目录', () => {
  // 断言用"真实临时目录"派生期望值，不写死任何绝对路径（否则换机器/换挂载就失效）
  const sandbox = mkdtempSync(join(tmpdir(), 'mcpb-fetch-browser-'));
  try {
    assert.equal(defaultDir({ MCP_BROWSER_ROOT: sandbox }), join(sandbox, 'browsers'));
    assert.equal(defaultDir({}, sandbox), join(sandbox, 'browsers'));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

// ── dry-run：只读 ─────────────────────────────────────────────────────────

test('--dry-run 不写任何文件，也不发起下载', async () => {
  await withRoot('dryrun', async (root) => {
    const { installer, calls } = fakeInstaller(root);
    const result = await installer.ensureBrowser({ dir: root, dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.version, VERSION);
    assert.equal(result.url, FAKE_URL);
    assert.deepEqual(readdirSync(root), [], `dry-run 不应产生任何文件，实际：${JSON.stringify(readdirSync(root))}`);
    assert.deepEqual(calls.download, [], 'dry-run 不得调用下载');
    assert.deepEqual(calls.extract, [], 'dry-run 不得解压');
    assert.ok(calls.fetchJson.includes(LAST_KNOWN_GOOD_URL), 'dry-run 应只查元数据');
  });
});

test('--version 走"全部已知版本"的元数据入口', async () => {
  await withRoot('versioned', async (root) => {
    const { installer, calls } = fakeInstaller(root);
    await installer.ensureBrowser({ dir: root, version: VERSION, dryRun: true });
    assert.deepEqual(calls.fetchJson, [KNOWN_GOOD_VERSIONS_URL], `指定版本时应查 known-good-versions，实际：${JSON.stringify(calls.fetchJson)}`);
  });
});

// ── 幂等 ──────────────────────────────────────────────────────────────────

test('幂等：第二次调用跳过下载且不重复解压', async () => {
  await withRoot('idempotent', async (root) => {
    const { installer, calls } = fakeInstaller(root);
    const first = await installer.ensureBrowser({ dir: root });
    assert.equal(first.skipped, false);
    assert.ok(existsSync(first.path), '首次安装后应存在可执行文件');
    assert.equal(calls.download.length, 1);
    assert.equal(calls.extract.length, 1);

    const second = await installer.ensureBrowser({ dir: root });
    assert.equal(second.skipped, true, '第二次必须跳过');
    assert.equal(calls.download.length, 1, '第二次不得再下载');
    assert.equal(calls.extract.length, 1, '第二次不得再解压');
    assert.ok(calls.logs.some((line) => line.includes('跳过')), `日志应说明跳过，实际：${JSON.stringify(calls.logs)}`);
    // 压缩包是中间产物：装好即删，别在目录里留 100MB+
    const leftovers = readdirSync(root).filter((name) => name.endsWith('.zip') || name.endsWith('.part'));
    assert.deepEqual(leftovers, [], `不该留下压缩包/半成品，实际：${JSON.stringify(leftovers)}`);
  });
});

test('目标目录存在但结构不对：报错且不覆盖', async () => {
  await withRoot('occupied', async (root) => {
    const installDir = join(root, 'chrome-headless-shell-linux64');
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(installDir, 'user-file.txt'), 'keep me');
    const { installer, calls } = fakeInstaller(root);
    await assert.rejects(() => installer.ensureBrowser({ dir: root }), /拒绝覆盖已有目录/);
    assert.equal(calls.download.length, 0, '拒绝覆盖时不该开始下载');
    assert.equal(readFileSync(join(installDir, 'user-file.txt'), 'utf8'), 'keep me', '已有目录里的文件必须原样保留');
  });
});

// ── 失败路径：不留半截 ────────────────────────────────────────────────────

test('缺 7z 时报错清晰，且不留任何下载产物', async () => {
  await withRoot('no7z', async (root) => {
    const { installer, calls } = fakeInstaller(root, { no7z: true });
    await assert.rejects(() => installer.ensureBrowser({ dir: root }), /找不到 7z/);
    assert.equal(calls.download.length, 0, '缺解压工具时不该先下载');
    assert.deepEqual(readdirSync(root), [], `不该留下任何文件，实际：${JSON.stringify(readdirSync(root))}`);
  });
});

test('解压失败时报错并清掉半成品（zip / .part / 半截目录）', async () => {
  await withRoot('extract-fail', async (root) => {
    const { installer } = fakeInstaller(root, { extractFails: true });
    await assert.rejects(() => installer.ensureBrowser({ dir: root }), /解压失败/);
    assert.deepEqual(readdirSync(root), [], `失败后不该留残留，实际：${JSON.stringify(readdirSync(root))}`);
  });
});

test('下载中断时报错且不留 .part 与目录', async () => {
  await withRoot('download-fail', async (root) => {
    const { installer } = fakeInstaller(root, { downloadFails: true });
    await assert.rejects(() => installer.ensureBrowser({ dir: root }), /模拟网络中断/);
    assert.deepEqual(readdirSync(root), [], `失败后不该留残留，实际：${JSON.stringify(readdirSync(root))}`);
  });
});

// ── 7z 探测（真实实现，只读） ─────────────────────────────────────────────

test('detect7z 在本机返回可执行路径或 null，且不写死绝对路径', () => {
  const found = detect7z();
  if (found === null) return; // 本机没有 7z 也算合法结果（安装器会报错提示）
  assert.ok(found.endsWith('/7z'), `应找到名为 7z 的可执行文件，实际 ${found}`);
  assert.ok(existsSync(found));
});
