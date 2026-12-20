/**
 * 配置自愈断言（纯逻辑 + 临时目录 + 假 logger，不起浏览器）。
 *
 * 这一组存在的理由：自愈会在 apply() 里**自动写 profile 配置**，写错会污染生产配置。
 * 所以要钉死：默认开关 / 测试环境永不跑 / 版本一致零写盘 / 版本不一致只改浏览器行。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { shouldSelfHealConfig, selfHealConfigOnStart } from '../../lib/dsh/self-heal-config.mjs';

function makeLog() {
  const warns = [];
  return { warns, log: { info: () => {}, warn: (m) => warns.push(m) } };
}

/** 造与 fix-profile-paths.spec 同样的假 DSH 环境，并写入一份指向旧版本的 mcp.json。 */
function makeEnv(version = '9.9.9', oldVersion = '0.2.2-rc.4') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'selfheal-'));
  const appName = 'DeepSeekHarness-NAS';
  const volume = path.join(tmp, 'volume1');
  const installRoot = path.join(volume, '@appstore', appName);
  fs.mkdirSync(path.join(installRoot, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(installRoot, 'bin', 'node'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(installRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-root', version }));
  const dataRoot = path.join(volume, '@appdata', appName, version);
  const dshHome = path.join(dataRoot, '.dsh');
  fs.mkdirSync(path.join(dshHome, 'profiles', 'web'), { recursive: true });
  const appdataPrefix = path.join(volume, '@appdata', appName);
  const mcpJson = path.join(dshHome, 'mcp.json');
  fs.writeFileSync(mcpJson, JSON.stringify({
    mcpServers: {
      'mcp-browser': {
        command: 'node',
        args: ['browser-conductor/bin/mcp-browser.mjs'],
        env: {
          MCP_BROWSER_ROOT: `${appdataPrefix}/${oldVersion}/.dsh/mcp-browser-service`,
          MCP_BROWSER_DOWNLOAD_DIR: `${appdataPrefix}/${oldVersion}/.dsh/mcp-browser-service/Downloads`,
        },
      },
      sub2api: { command: 'node', args: [`${appdataPrefix}/${oldVersion}/.dsh/profiles/web/node_modules/sub2api-mcp/src/cli.js`] },
    },
  }, null, 2));
  fs.writeFileSync(path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), '[]');
  return { dshHome, mcpJson, appdataPrefix, oldVersion, dataRoot, execPath: path.join(installRoot, 'bin', 'node') };
}

test('shouldSelfHealConfig：默认开、配置显式关、测试环境永远关', () => {
  assert.equal(shouldSelfHealConfig({}, {}), true);
  assert.equal(shouldSelfHealConfig({ selfHealConfig: false }, {}), false);
  assert.equal(shouldSelfHealConfig({}, { NODE_TEST_CONTEXT: 'child-v8' }), false);
  assert.equal(shouldSelfHealConfig({ selfHealConfig: true }, { NODE_TEST_CONTEXT: 'child-v8' }), false);
});

test('探测不到 DSH 环境时静默跳过，不写盘、不刷日志', async () => {
  const { log, warns } = makeLog();
  const result = await selfHealConfigOnStart({ log, execPath: '/nonexistent/bin/node' });
  assert.equal(result.changed, 0);
  assert.equal(warns.length, 0);
});

test('版本不一致时修 mcp.json 的浏览器行，并留备份', async () => {
  const env = makeEnv();
  const { log, warns } = makeLog();
  const result = await selfHealConfigOnStart({ log, env: { DSH_HOME: env.dshHome }, execPath: env.execPath });

  assert.ok(result.changed >= 2, `应至少改 2 处，实际 ${result.changed}`);
  assert.ok(warns.some((w) => w.includes('自愈配置')), '改动应记日志');
  const after = fs.readFileSync(env.mcpJson, 'utf8');
  assert.ok(after.includes(env.dataRoot), '浏览器路径应指向当前版本');
  // 浏览器字段不该残留旧版本（sub2api 行的旧路径是故意保留的，见下一条断言）
  assert.ok(!after.includes(`MCP_BROWSER_ROOT: ${env.appdataPrefix}/${env.oldVersion}`), '浏览器字段不该残留旧版本');
  assert.ok(!after.includes(`MCP_BROWSER_ROOT: "${env.appdataPrefix}/${env.oldVersion}`), '浏览器字段不该残留旧版本（JSON 形态）');
  // 关键：sub2api 的旧路径不该被改
  assert.ok(after.includes(`${env.appdataPrefix}/${env.oldVersion}/.dsh/profiles/web/node_modules/sub2api-mcp`),
    'sub2api 的路径不该被自愈改动');
  assert.ok(fs.readdirSync(path.dirname(env.mcpJson)).some((f) => f.startsWith('mcp.json.bak-selfheal-')), '应留备份');
});

test('版本一致时不写盘（零开销）', async () => {
  const env = makeEnv('9.9.9', '9.9.9'); // 旧版本 = 当前版本，无需改
  const { log, warns } = makeLog();
  const result = await selfHealConfigOnStart({ log, env: { DSH_HOME: env.dshHome }, execPath: env.execPath });

  assert.equal(result.changed, 0);
  assert.equal(warns.length, 0);
  assert.equal(fs.readdirSync(path.dirname(env.mcpJson)).some((f) => f.startsWith('mcp.json.bak-selfheal-')), false);
});
