/**
 * 升级后配置路径自动修复的断言（纯逻辑 + 临时目录，不起浏览器）。
 *
 * 这一组存在的理由：DSH 每次升级都新建 <版本>/.dsh，profile 配置里写死的旧版本路径
 * 不会自动更新 —— 表现是「每次升级都要重新配置」。测试要钉死两件事：
 * 1. 只改浏览器相关行，不碰其它插件（如 sub2api）的旧路径
 * 2. 幂等：修过一次再跑不该重复计数
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { derivePaths, rewriteVersionPaths, findConfigFiles } from '../../scripts/fix-profile-paths.mjs';

/** 造一个假的 DSH 安装根：<tmp>/bin/node + package.json(version)。 */
function makeInstallRoot(version, appName = 'DeepSeekHarness-NAS') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fixpaths-'));
  // 真实布局：<volume>/@appstore/<app>/bin/node + <volume>/@appdata/<app>/<version>/.dsh
  const volume = path.join(tmp, 'volume1');
  const installRoot = path.join(volume, '@appstore', appName);
  fs.mkdirSync(path.join(installRoot, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(installRoot, 'bin', 'node'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(installRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-root', version }));
  const dataRoot = path.join(volume, '@appdata', appName, version);
  const dshHome = path.join(dataRoot, '.dsh');
  fs.mkdirSync(path.join(dshHome, 'profiles', 'web'), { recursive: true });
  fs.writeFileSync(path.join(dshHome, 'mcp.json'), '{}');
  fs.writeFileSync(path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), '[]');
  return { installRoot, dshHome, dataRoot, appName };
}

const fake = makeInstallRoot('9.9.9');
const derived = derivePaths(path.join(fake.installRoot, 'bin', 'node'));
const oldDir = derived.appdataPrefix + '/0.2.2-rc.4';

test('derivePaths：从 node 路径推出版本与数据根', () => {
  assert.equal(derived.version, '9.9.9');
  assert.equal(derived.dataRoot, fake.dataRoot);
  assert.equal(derived.dshHome, fake.dshHome);
});

test('derivePaths：非 DSH 环境返回 null', () => {
  assert.equal(derivePaths('/usr/bin/node'), null);
});

test('只改浏览器行：MCP_BROWSER_ROOT 指向当前版本', () => {
  const text = `  "MCP_BROWSER_ROOT": "${oldDir}/.dsh/mcp-browser-service",`;
  const { text: out, count } = rewriteVersionPaths(text, derived);
  assert.equal(count, 1);
  assert.ok(out.includes(`${derived.dataRoot}/.dsh/mcp-browser-service`));
});

test('不碰其它插件：sub2api 的旧路径保持原样', () => {
  const text = `  "args": ["${oldDir}/.dsh/profiles/web/node_modules/sub2api-mcp/src/cli.js"],`;
  const { text: out, count } = rewriteVersionPaths(text, derived);
  assert.equal(count, 0, 'sub2api 行不该被改');
  assert.equal(out, text);
});

test('wrapper 路径：旧版版本根 → 当前版本实际位置', () => {
  const text = `    wrapper: ${oldDir}/browser-conductor-wrapper.sh`;
  const { text: out, count } = rewriteVersionPaths(text, derived);
  assert.equal(count, 1);
  assert.ok(out.includes('browser-conductor-wrapper.sh'));
  assert.ok(!out.includes('0.2.2-rc.4'));
});

test('cordis.patch.yml 的 root / downloadDir 都改', () => {
  const text = [
    `      root: ${oldDir}/.dsh/mcp-browser-service`,
    `      downloadDir: ${oldDir}/.dsh/mcp-browser-service/Downloads`,
  ].join('\n');
  const { text: out, count } = rewriteVersionPaths(text, derived);
  assert.equal(count, 2);
  assert.ok(out.includes(`${derived.dataRoot}/.dsh/mcp-browser-service/Downloads`));
});

test('幂等：已改过的文本再跑一次 count=0', () => {
  const text = `  "MCP_BROWSER_ROOT": "${derived.dataRoot}/.dsh/mcp-browser-service",`;
  const { text: out, count } = rewriteVersionPaths(text, derived);
  assert.equal(count, 0);
  assert.equal(out, text);
});

test('findConfigFiles：找到 mcp.json 与每个 profile 的 cordis.patch.yml', () => {
  const files = findConfigFiles(derived).map((f) => path.basename(f));
  assert.ok(files.includes('mcp.json'));
  assert.ok(files.includes('cordis.patch.yml'));
});

test('无 derived 时不改任何东西', () => {
  const text = `MCP_BROWSER_ROOT=${oldDir}/.dsh/mcp-browser-service`;
  const { text: out, count } = rewriteVersionPaths(text, null);
  assert.equal(count, 0);
  assert.equal(out, text);
});
