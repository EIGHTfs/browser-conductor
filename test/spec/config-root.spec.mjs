/**
 * 运行根目录推导的断言（纯逻辑 + 临时目录，不起浏览器）。
 *
 * 这组存在的理由：`defaultRoot` 决定守护进程的状态文件、内核 profile、观测日志放在哪。
 * 推错地方的表现很隐蔽 —— `browsersvc status` 报「未运行」，而实际上守护进程好好跑在
 * 另一个目录下，用户只能去手动 kill。
 *
 * 特别是「从 DSH 的 mcp.json 反查 root」这条：宿主按那份 env 拉起服务，CLI 在普通 shell
 * 里拿不到同样的 env，必须读同一份配置才能指向同一个目录。这条不测就会在下次升级时静默错位。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNumber, resolveConfig } from '../../lib/core/config.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defaultRoot } from '../../lib/core/config.mjs';

/** 造一个临时的 DSH_HOME，可选写入 mcp.json。 */
function makeDshHome({ mcpJson, withServiceDir = false } = {}) {
  const dshHome = mkdtempSync(join(tmpdir(), 'dsh-root-probe-'));
  if (mcpJson !== undefined) {
    writeFileSync(join(dshHome, 'mcp.json'), typeof mcpJson === 'string' ? mcpJson : JSON.stringify(mcpJson));
  }
  if (withServiceDir) mkdirSync(join(dshHome, 'mcp-browser-service'), { recursive: true });
  return dshHome;
}

/** 造一份「宿主会写」的 mcp.json。 */
function mcpJsonWithRoot(root, { name = 'mcp-browser' } = {}) {
  return { mcpServers: { [name]: { command: 'node', args: ['x.mjs'], env: { MCP_BROWSER_ROOT: root } } } };
}

test('显式 MCP_BROWSER_ROOT 优先级最高（不再去读 mcp.json）', () => {
  const dshHome = makeDshHome({ mcpJson: mcpJsonWithRoot('/from/mcp/json') });
  try {
    assert.equal(defaultRoot({ MCP_BROWSER_ROOT: '/explicit', DSH_HOME: dshHome }), '/explicit');
    assert.equal(defaultRoot({ MCP_BROWSER_ROOT: '  /padded  ', DSH_HOME: dshHome }), '/padded');
  } finally {
    rmSync(dshHome, { recursive: true, force: true });
  }
});

test('从 DSH 的 mcp.json 反查 MCP_BROWSER_ROOT（CLI 与宿主指向同一个 root）', () => {
  const dshHome = makeDshHome({ mcpJson: mcpJsonWithRoot('/volume1/.../0.2.2-rc.4/.dsh/mcp-browser-service') });
  try {
    assert.equal(defaultRoot({ DSH_HOME: dshHome }), '/volume1/.../0.2.2-rc.4/.dsh/mcp-browser-service');
  } finally {
    rmSync(dshHome, { recursive: true, force: true });
  }
});

test('mcp.json 里有多个 server 时，取带 MCP_BROWSER_ROOT 的那个', () => {
  const dshHome = makeDshHome({
    mcpJson: {
      mcpServers: {
        sub2api: { command: 'node', env: { SUB2API_URL: 'http://x' } },
        'mcp-browser': { command: 'node', env: { MCP_BROWSER_ROOT: '/the/browser/root' } },
      },
    },
  });
  try {
    assert.equal(defaultRoot({ DSH_HOME: dshHome }), '/the/browser/root');
  } finally {
    rmSync(dshHome, { recursive: true, force: true });
  }
});

test('mcp.json 不存在时兜底到 <DSH_HOME>/mcp-browser-service（存在才算）', () => {
  const withDir = makeDshHome({ withServiceDir: true });
  try {
    assert.equal(defaultRoot({ DSH_HOME: withDir }), join(withDir, 'mcp-browser-service'));
  } finally {
    rmSync(withDir, { recursive: true, force: true });
  }
});

test('mcp.json 不存在且服务目录也不存在时，退回 XDG 推导', () => {
  const dshHome = makeDshHome();
  try {
    assert.equal(
      defaultRoot({ DSH_HOME: dshHome, XDG_RUNTIME_DIR: '/run/user/1000' }),
      join('/run/user/1000', 'mcp-browser'),
    );
  } finally {
    rmSync(dshHome, { recursive: true, force: true });
  }
});

test('mcp.json 损坏时静默退回（不让 CLI 崩）', () => {
  const dshHome = makeDshHome({ mcpJson: '{ 这不是合法 JSON' });
  try {
    assert.equal(
      defaultRoot({ DSH_HOME: dshHome, XDG_RUNTIME_DIR: '/run/user/1000' }),
      join('/run/user/1000', 'mcp-browser'),
      '损坏配置应退回后面的推导',
    );
  } finally {
    rmSync(dshHome, { recursive: true, force: true });
  }
});

test('mcp.json 里没有 MCP_BROWSER_ROOT 时退回', () => {
  const dshHome = makeDshHome({ mcpJson: { mcpServers: { other: { env: { SOMETHING: 'x' } } } } });
  try {
    assert.equal(
      defaultRoot({ DSH_HOME: dshHome, XDG_RUNTIME_DIR: '/run/user/1000' }),
      join('/run/user/1000', 'mcp-browser'),
    );
  } finally {
    rmSync(dshHome, { recursive: true, force: true });
  }
});

test('MCP_BROWSER_ROOT 是空白时不算命中', () => {
  const dshHome = makeDshHome({ mcpJson: mcpJsonWithRoot('   ') });
  try {
    assert.equal(
      defaultRoot({ DSH_HOME: dshHome, XDG_RUNTIME_DIR: '/run/user/1000' }),
      join('/run/user/1000', 'mcp-browser'),
    );
  } finally {
    rmSync(dshHome, { recursive: true, force: true });
  }
});

test('没有 DSH_HOME 时退回 XDG', () => {
  assert.equal(defaultRoot({ XDG_RUNTIME_DIR: '/run/user/1000' }), join('/run/user/1000', 'mcp-browser'));
});

test('什么都没有时落到系统临时目录（不写死任何用户目录）', () => {
  const result = defaultRoot({});
  assert.ok(result.startsWith(tmpdir()), `应落在系统临时目录下，实际：${result}`);
  assert.match(result, /mcp-browser-/);
});

test('`found` 可注入：模拟 mcp.json 不存在但服务目录存在', () => {
  const fakeFound = (candidate) => String(candidate).endsWith(join('dsh-fake', 'mcp-browser-service'));
  assert.equal(defaultRoot({ DSH_HOME: '/dsh-fake' }, fakeFound), join('/dsh-fake', 'mcp-browser-service'));
});

test('回归：显式 root 与 mcp.json 冲突时以显式为准', () => {
  const dshHome = makeDshHome({ mcpJson: mcpJsonWithRoot('/stale/root') });
  try {
    // 典型情形：升级后 mcp.json 还指着旧版本目录，显式 env 必须能盖过它
    assert.equal(defaultRoot({ MCP_BROWSER_ROOT: '/fresh/root', DSH_HOME: dshHome }), '/fresh/root');
  } finally {
    rmSync(dshHome, { recursive: true, force: true });
  }
});


test("启动参数：viewport 越界自愈夹取，绝不拒绝启动", () => {
  assert.equal(resolveConfig({ viewport: "390x844" }).viewportWidth, 390);
  const small = resolveConfig({ viewport: "100x100" });
  assert.equal(small.viewportWidth, 320);
  assert.equal(small.viewportHeight, 240);
  const huge = resolveConfig({ viewport: "99999x1" });
  assert.equal(huge.viewportWidth, 7680);
  assert.equal(huge.viewportHeight, 240);
});
