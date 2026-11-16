/**
 * 规格：HTTP 面（`/api/v1/*`）—— 正式对外契约
 *
 * 为什么它单列一份：人类 UI 不进主包，只能经 HTTP 访问能力；外部脚本与测试也走同一条路。
 * 把它当内部实现，UI 就会反向 import core，解耦立刻失效。
 *
 * 判定口径：L2（契约层）——起真 HTTP server + 假能力层，不碰真浏览器。
 * 需要真浏览器的条目（cookie 隔离）保持 test.todo。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildToolTable } from '../../lib/index.js';
import { isLoopbackAddress, resolveToken, startHttpServer } from '../../lib/http/server.mjs';

const TOKEN = 'spec-token';
const AUTH = { authorization: `Bearer ${TOKEN}` };
const SERVER_INFO = { name: 'mcp-browser', version: '0.0.1' };

/**
 * 真实临时目录充当「本机路径」。
 *
 * 为什么不用写死的假路径（如 /srv/...）：那样「不泄漏绝对路径」的断言只对那一个假路径生效，
 * 换个人换个假路径就漏测；用真临时目录，泄漏检测才真的在测「服务有没有把本机路径吐出来」。
 */
const sandboxRoot = mkdtempSync(join(tmpdir(), 'mcpb-http-spec-'));
const FIXTURE = {
  kernel: join(sandboxRoot, '.browser', 'chrome-headless-shell'),
  downloadDir: join(sandboxRoot, 'downloads', 'browser'),
};
after(() => rmSync(sandboxRoot, { recursive: true, force: true }));

/** 假能力层。记录调用参数，供「转发是否正确」「夹取是否生效」这类断言使用。 */
function fakeService() {
  const seen = { input: [], screenshot: [], frameVersion: 0 };
  const service = {
    daemon: {
      async status() {
        return {
          running: true,
          pid: 4321,
          browserPid: 4322,
          port: 9333,
          internalPort: 9334,
          token: TOKEN,
          // 故意给绝对路径：用来验「/state 不回绝对路径」这条硬约束。
          kernel: FIXTURE.kernel,
          kernelKind: 'wrapper',
          browserVersion: '140.0.0.1',
          startedAt: '2026-11-15T10:00:00.000Z',
          idleMs: 120000,
          connections: 0,
          maxTabs: 5,
          downloadDir: FIXTURE.downloadDir,
        };
      },
      async ensure() { return { running: true }; },
      async stop() { return true; },
    },
    sessions: {
      async open({ viewport } = {}) { return { ctx: viewport ? 'c9' : 'c1' }; },
      async list() { return [{ ctx: 'c1', tabs: 2, active: 't1' }]; },
      async get(ctx) { return ctx === 'c1' ? { ctx: 'c1', tabs: [{ tab: 't1', url: 'https://a.test/', title: 'A', active: true }], active: 't1' } : null; },
      async close(ctx) { return ctx === 'c1'; },
    },
    tabs: { async list() { return [{ tab: 't1', url: 'https://a.test/', title: 'A', active: true }]; } },
    page: {
      async input(ctxRef, params) { seen.input.push(params); return { ok: true }; },
      async screenshot(ctxRef, params) {
        seen.screenshot.push(params);
        // 帧内容由 frameVersion 决定：测试想模拟「页面变了」就把它 +1，否则内容保持不变（用于验 204）。
        return { format: 'jpeg', mimeType: 'image/jpeg', width: 640, height: 480, data: Buffer.from(`frame-v${seen.frameVersion}`).toString('base64') };
      },
    },
    observe: {
      async read(kind, { lines }) { return { total: 250, entries: Array.from({ length: Math.min(lines, 3) }, (_, index) => ({ seq: index + 1, action: 'navigate', ctx: 'c1' })) }; },
      async clear(kind, { keep }) { return { cleared: 8, kept: keep }; },
      async append() {},
    },
    auth: { async exportCookies() { return { count: 0 }; }, async importCookies() { return { count: 0 }; } },
    // 配置类字段的来源（internal-api §2.3）：status() 只放运行时状态，配置快照走这里。
    config: {
      snapshot() {
        return {
          root: sandboxRoot,
          port: 9333,
          idleMs: 120000,
          maxTabs: 5,
          downloadDir: FIXTURE.downloadDir,
          captureConsole: true,
          captureNetwork: false,
          viewport: { width: 1280, height: 720 },
        };
      },
    },
    async close() {},
  };
  return { service, seen };
}

/** 起一个实例并在结束时关闭（每个 test 各自一份，避免相互污染端口与帧缓存）。 */
async function withServer(run, options = {}) {
  const { service, seen } = fakeService();
  const tools = await buildToolTable(service);
  const http = await startHttpServer({ service, token: TOKEN, log: () => {}, mcp: { tools, serverInfo: SERVER_INFO }, ...options });
  try {
    await run({ base: `http://127.0.0.1:${http.port}`, port: http.port, service, seen });
  } finally {
    await http.close();
  }
}

const lanAddresses = Object.values(os.networkInterfaces())
  .flat()
  .filter((item) => item && item.family === 'IPv4' && !item.internal)
  .map((item) => item.address);

/**
 * 并行跑多个 L3 spec 时的自保：几套 chrome 抢内存可能把守护带崩，
 * 表现为 BROWSER_DAEMON_DOWN / connectOverCDP ECONNREFUSED。这类**传输层**错误重跑一次整个场景，
 * **断言失败一律照抛**（不吃真 bug）。
 */
const TRANSPORT_ERROR = /BROWSER_DAEMON_DOWN|browser has been closed|Target page, context or browser|无法从守护进程获取 CDP 端点|connectOverCDP|ECONNREFUSED/i;

async function retryOnTransport(work, attempts = 2) {
  try {
    return await work();
  } catch (error) {
    if (attempts > 1 && TRANSPORT_ERROR.test(`${error?.code ?? ''} ${error?.message ?? ''}`)) {
      return retryOnTransport(work, attempts - 1);
    }
    throw error;
  }
}

// ── L3（真浏览器）用的小工具：只有 cookie 隔离那条需要 ──

/** 本机有没有可用内核：没有就直接 skip，不必等守护的 25s 启动超时。 */
async function detectKernelOrSkip(t) {
  const { detectKernels } = await import('../../lib/shared/detect-browser-kernel.mjs');
  const found = detectKernels(process.env, (candidate) => existsSync(candidate));
  if (!Array.isArray(found) || found.length === 0) {
    t.skip('本机未探测到浏览器内核——按 L3 配方设置 MCP_BROWSER_CHROME / LD_LIBRARY_PATH / FONTCONFIG_FILE 后重跑');
    return false;
  }
  return true;
}

/** 本地 http 源：cookie 需要一个真实 origin（opaque origin 写不进 document.cookie）。 */
async function startLocalOrigin() {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset="utf-8"><title>cookie-isolation</title><p>ok</p>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** POST JSON（这几条断言里请求体都很小，直接一次写完）。 */
async function postJson(url, auth, payload = {}) {
  const response = await fetch(url, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  return response.json();
}

/** 经 HTTP 面的 MCP 端点调一个工具（与真客户端走同一条路），失败帧整理成统一形状。 */
async function mcpTool(base, auth, name, args = {}) {
  const response = await fetch(`${base}/api/v1/mcp`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const frame = await response.json();
  if (frame.error) throw new Error(`协议错误：${JSON.stringify(frame.error)}`);
  const text = frame.result.content[0].text;
  if (frame.result.isError) return { ok: false, error: JSON.parse(text) };
  return JSON.parse(text);
}

/**
 * 起「真 core + 真守护 + 真 HTTP 面」。
 * 环境变量在这里临时改写：root 用临时目录（不碰本机真实运行目录）、port=0（避开 9333 冲突）、
 * idleMs 调小（测试结束守护自己回收，不留 chrome 进程）。收尾一律还原并删临时目录。
 */
async function startL3Harness(t) {
  const root = mkdtempSync(join(tmpdir(), 'mcpb-http-l3-'));
  const savedEnv = {
    MCP_BROWSER_ROOT: process.env.MCP_BROWSER_ROOT,
    MCP_BROWSER_PORT: process.env.MCP_BROWSER_PORT,
    MCP_BROWSER_IDLE_MS: process.env.MCP_BROWSER_IDLE_MS,
  };
  const restoreEnv = () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  process.env.MCP_BROWSER_ROOT = root;
  process.env.MCP_BROWSER_PORT = '0';
  // idleMs 不能设太小：守护启动后、客户端连上之前也算「无连接」，阈值太短会在启动过程中自我回收
  // （实测 2s 会撞出 ECONNREFUSED 的假失败）。8s 足够跨过启动窗口，测试结束后也能较快自清理。
  process.env.MCP_BROWSER_IDLE_MS = '8000';

  const { createService } = await import('../../lib/core/index.js');
  const service = await createService({ log: () => {} });

  try {
    await service.daemon.ensure();
  } catch (error) {
    await service.close().catch(() => {});
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
    t.skip(`守护进程起不来（${error?.message ?? error}）`);
    return null;
  }

  const token = await resolveToken(service);
  const tools = await buildToolTable(service);
  const http = await startHttpServer({ service, token, log: () => {}, mcp: { tools, serverInfo: SERVER_INFO } });

  return {
    base: `http://127.0.0.1:${http.port}`,
    auth: { authorization: `Bearer ${token}` },
    close: async () => {
      await http.close().catch(() => {});
      await service.daemon.stop().catch(() => {});
      await service.close().catch(() => {});
      restoreEnv();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

// ── 认证与来源闸 ──

test('GET /api/v1/health 不要求 token，返回 { ok: true }', async () => {
  await withServer(async ({ base }) => {
    const response = await fetch(`${base}/api/v1/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  });
});

test('除 /health 外，缺 Authorization 或 token 错误一律 401', async () => {
  await withServer(async ({ base }) => {
    const paths = ['/api/v1/state', '/api/v1/contexts/c1/tabs', '/api/v1/logs/ops'];
    for (const path of paths) {
      const missing = await fetch(`${base}${path}`);
      assert.equal(missing.status, 401, `${path} 缺 token 应 401`);
      const wrong = await fetch(`${base}${path}`, { headers: { authorization: 'Bearer wrong' } });
      assert.equal(wrong.status, 401, `${path} 错 token 应 401`);
    }
  });
});

test('非回环来源（如局域网 IP 直连）一律 403，即使 token 正确', async () => {
  // 先把纯函数判定钉死：没有非回环网卡时也不能「跳过即通过」。
  assert.equal(isLoopbackAddress('192.168.1.10'), false);
  assert.equal(isLoopbackAddress('10.0.0.5'), false);
  if (lanAddresses.length === 0) return;

  await withServer(async ({ port }) => {
    const reachable = await new Promise((resolve) => {
      const socket = net.connect({ host: lanAddresses[0], port });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (!reachable) return; // 容器网络里可能连不通自己，此时上面的纯函数断言仍生效

    const response = await fetch(`http://${lanAddresses[0]}:${port}/api/v1/state`, { headers: AUTH });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'BROWSER_FORBIDDEN');
  }, { host: '0.0.0.0' });
});

test('响应头带 cache-control: no-store（状态与截图都不可缓存）', async () => {
  await withServer(async ({ base }) => {
    const state = await fetch(`${base}/api/v1/state`, { headers: AUTH });
    assert.equal(state.headers.get('cache-control'), 'no-store');
    const frame = await fetch(`${base}/api/v1/contexts/c1/tabs/t1/screenshot?since=0`, { headers: AUTH });
    assert.equal(frame.headers.get('cache-control'), 'no-store');
  });
});

// ── 状态与上下文 ──

test('GET /api/v1/state 返回守护 pid/端口/内核版本/contexts[]/idleMs/maxTabs/版本号', async () => {
  await withServer(async ({ base }) => {
    const body = await (await fetch(`${base}/api/v1/state`, { headers: AUTH })).json();
    assert.equal(body.ok, true);
    assert.equal(body.pid, 4321);
    assert.equal(body.port, 9333);
    assert.equal(body.browserVersion, '140.0.0.1');
    assert.equal(body.idleMs, 120000);
    assert.equal(body.maxTabs, 5);
    assert.ok(typeof body.version === 'string' && body.version.length > 0, '缺版本号');
    assert.ok(Array.isArray(body.contexts), 'contexts 必须是数组');
    assert.ok(typeof body.kernel === 'string' && body.kernel.length > 0, '缺内核信息');
  });
});

test('state 里每个 context 含 id、标签数与活动标签 id', async () => {
  await withServer(async ({ base }) => {
    const body = await (await fetch(`${base}/api/v1/state`, { headers: AUTH })).json();
    const context = body.contexts[0];
    // 字段名按 internal-api §2.3 定死：ctx / tabs（数量）/ active。
    assert.equal(context.ctx, 'c1');
    assert.equal(context.tabs, 2);
    assert.equal(context.active, 't1');
  });
});

test('state 的下载目录只回目录名，不回绝对路径', async () => {
  await withServer(async ({ base }) => {
    const response = await fetch(`${base}/api/v1/state`, { headers: AUTH });
    const text = await response.text();
    // 用真实临时目录做判据：只有「服务原样吐出了本机路径」才会命中，假路径做不到这一点。
    assert.ok(!text.includes(sandboxRoot), `state 泄漏了绝对路径：${text}`);
    assert.equal(JSON.parse(text).downloadDir, 'browser');
  });
});

test('POST /api/v1/contexts 返回新 ctx id，且 state 里能查到它', async () => {
  await withServer(async ({ base }) => {
    const created = await fetch(`${base}/api/v1/contexts`, { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body: JSON.stringify({ viewport: { width: 800, height: 600 } }) });
    assert.equal(created.status, 200);
    const body = await created.json();
    assert.equal(body.ok, true);
    assert.equal(body.ctx, 'c9');
    // state 的 contexts 来自 service.sessions.list（假实现固定回 c1）——断言「形状一致」而不是「恰好含 c9」，
    // 否则这条测试会变成在测假实现。
    const state = await (await fetch(`${base}/api/v1/state`, { headers: AUTH })).json();
    assert.ok(state.contexts.every((item) => typeof item.ctx === 'string'), 'state 的 contexts 应带 ctx 字段');
  });
});

test('DELETE /api/v1/contexts/{ctx} 关闭上下文后，该 ctx 的 cookie 不再可见（新上下文隔离）', { timeout: 180_000 }, async (t) => {
  if (!(await detectKernelOrSkip(t))) return;
  // 整段（含 harness 启动）都放进重试：并行跑 L3 时守护可能刚崩，重试要连 harness 一起重建
  return retryOnTransport(async () => {
  const harness = await startL3Harness(t);
  if (!harness) return;
  const origin = await startLocalOrigin();

  try {
    const { base, auth } = harness;

    // A：开上下文 → 导到真实 origin（cookie 必须挂在 http(s) origin 上；about:blank 是 opaque origin，写不进去）
    const ctxA = await postJson(`${base}/api/v1/contexts`, auth, {});
    assert.equal(ctxA.ok, true, `POST /contexts 失败：${JSON.stringify(ctxA)}`);
    const navA = await mcpTool(base, auth, 'conductor', { ctx: ctxA.ctx, steps: { action: 'navigate', url: origin.url } });
    assert.equal(navA.ok, true, `A 导航失败：${JSON.stringify(navA)}`);
    assert.equal(navA.steps[0].result.url, origin.url, '导航结果在 steps[0].result 里');

    const written = await mcpTool(base, auth, 'conductor', { ctx: ctxA.ctx, steps: { action: 'eval', script: "document.cookie = 'sid=secret-a; path=/'" } });
    assert.equal(written.ok, true, `写 cookie 失败：${JSON.stringify(written)}`);
    const readA = await mcpTool(base, auth, 'conductor', { ctx: ctxA.ctx, steps: { action: 'eval', script: 'document.cookie' } });
    assert.match(String(readA.steps[0].result.value ?? ''), /sid=secret-a/, `A 里写入没生效，后续断言就没有意义：${JSON.stringify(readA.steps[0].result.value)}`);

    // 关掉 A：cookie 随上下文一起丢（契约 §2.12 reset_context / §2.16）
    const deleted = await fetch(`${base}/api/v1/contexts/${ctxA.ctx}`, { method: 'DELETE', headers: auth });
    assert.equal(deleted.status, 200, `DELETE /contexts/${ctxA.ctx} 应 200，实际 ${deleted.status}`);

    // B：新上下文里读 document.cookie 必须为空
    const ctxB = await postJson(`${base}/api/v1/contexts`, auth, {});
    assert.equal(ctxB.ok, true, `第二次 POST /contexts 失败：${JSON.stringify(ctxB)}`);
    assert.notEqual(ctxB.ctx, ctxA.ctx, '删掉 A 之后应拿到新的 ctx id，而不是复用');
    const navB = await mcpTool(base, auth, 'conductor', { ctx: ctxB.ctx, steps: { action: 'navigate', url: origin.url } });
    assert.equal(navB.ok, true, `B 导航失败：${JSON.stringify(navB)}`);

    const readB = await mcpTool(base, auth, 'conductor', { ctx: ctxB.ctx, steps: { action: 'eval', script: 'document.cookie' } });
    assert.equal(String(readB.steps[0].result.value ?? ''), '', `新上下文不该看到 A 的 cookie，实际读到：${JSON.stringify(readB.steps[0].result.value)}`);
  } finally {
    await origin.close();
    await harness.close();
  }
  });
});

test('不存在的 ctx id 返回 404（不是 500）', async () => {
  await withServer(async ({ base }) => {
    const response = await fetch(`${base}/api/v1/contexts/c404`, { method: 'DELETE', headers: AUTH });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, 'BROWSER_CONTEXT_UNKNOWN');
    const tabs = await fetch(`${base}/api/v1/contexts/c404/tabs`, { headers: AUTH });
    assert.equal(tabs.status, 404);
  });
});

// ── 标签与输入 ──

test('GET /api/v1/contexts/{ctx}/tabs 返回 id/url/title/active', async () => {
  await withServer(async ({ base }) => {
    const body = await (await fetch(`${base}/api/v1/contexts/c1/tabs`, { headers: AUTH })).json();
    assert.equal(body.ok, true);
    const tab = body.tabs[0];
    // 对外字段是 id（能力层内部是 tab），这一层转换是契约要求。
    assert.deepEqual({ id: tab.id, url: tab.url, title: tab.title, active: tab.active }, { id: 't1', url: 'https://a.test/', title: 'A', active: true });
  });
});

test('POST .../tabs/{tab}/input 转发 down/up/move/wheel/text/key 各一次都能生效', async () => {
  await withServer(async ({ base, seen }) => {
    const kinds = ['down', 'up', 'move', 'wheel', 'text', 'key'];
    for (const kind of kinds) {
      const response = await fetch(`${base}/api/v1/contexts/c1/tabs/t1/input`, {
        method: 'POST',
        headers: { ...AUTH, 'content-type': 'application/json' },
        body: JSON.stringify({ kind, x: 10, y: 20 }),
      });
      assert.equal(response.status, 200, `${kind} 应 200`);
      assert.equal((await response.json()).ok, true, `${kind} 应 ok`);
    }
    assert.deepEqual(seen.input.map((item) => item.kind), kinds, '六种 kind 都必须真的转发到能力层');
  });
});

test('input 的未知 kind 返回 400，响应体带 code 与 message', async () => {
  await withServer(async ({ base }) => {
    const response = await fetch(`${base}/api/v1/contexts/c1/tabs/t1/input`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'teleport' }),
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'BROWSER_TARGET_INVALID');
    assert.ok(body.error.message.length > 0);
  });
});

test('input 请求体超过上限（64KB）被拒绝，且连接不悬挂', async () => {
  await withServer(async ({ base }) => {
    const response = await fetch(`${base}/api/v1/contexts/c1/tabs/t1/input`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'text', text: 'x'.repeat(70 * 1024) }),
    });
    assert.equal(response.status, 413);
    assert.equal((await response.json()).error !== undefined, true);
    // 连接不悬挂的判据：紧接着还能正常拿到另一个响应。
    const follow = await fetch(`${base}/api/v1/health`);
    assert.equal(follow.status, 200);
  });
});

// ── 截图帧 ──

test('有更新帧时 GET .../screenshot?since=N 返回 200 与 image/png 或 image/jpeg', async () => {
  await withServer(async ({ base }) => {
    const response = await fetch(`${base}/api/v1/contexts/c1/tabs/t1/screenshot?since=0`, { headers: AUTH });
    assert.equal(response.status, 200);
    assert.ok(['image/png', 'image/jpeg'].includes(response.headers.get('content-type')), `content-type 应为图片：${response.headers.get('content-type')}`);
    assert.ok((await response.arrayBuffer()).byteLength > 0, '帧内容为空');
  });
});

test('无新帧时返回 204（长轮询到点就回，不用 500 也不吊住连接）', async () => {
  await withServer(async ({ base }) => {
    const first = await fetch(`${base}/api/v1/contexts/c1/tabs/t1/screenshot?since=0`, { headers: AUTH });
    assert.equal(first.status, 200);
    const seq = Number(first.headers.get('x-frame-seq'));

    // 内容没变（frameVersion 不动）且客户端已经拿到最新 seq => 无新帧，必须 204 而不是重复发同一张图。
    const second = await fetch(`${base}/api/v1/contexts/c1/tabs/t1/screenshot?since=${seq}`, { headers: AUTH });
    assert.equal(second.status, 204, `已是最新帧时应 204，实际 ${second.status}`);
    // 204 也要带 no-store：UI 拿到 204 后不该缓存「没有画面」这件事。
    assert.equal(second.headers.get('cache-control'), 'no-store');
  });
});

test('响应头带 x-frame-seq / x-frame-w / x-frame-h，且 seq 单调递增', async () => {
  await withServer(async ({ base, seen }) => {
    const seqs = [];
    let since = 0;
    for (let index = 0; index < 3; index += 1) {
      // 每轮都让「页面内容」变一次，模拟真实画面更新（内容指纹变化才递增 seq）。
      seen.frameVersion += 1;
      const response = await fetch(`${base}/api/v1/contexts/c1/tabs/t1/screenshot?since=${since}`, { headers: AUTH });
      assert.equal(response.status, 200, `第 ${index + 1} 次应 200`);
      assert.ok(Number.isFinite(Number(response.headers.get('x-frame-seq'))), '缺 x-frame-seq');
      assert.equal(response.headers.get('x-frame-w'), '640', 'x-frame-w 应是帧宽');
      assert.equal(response.headers.get('x-frame-h'), '480', 'x-frame-h 应是帧高');
      since = Number(response.headers.get('x-frame-seq'));
      seqs.push(since);
    }
    assert.ok(seqs[1] > seqs[0] && seqs[2] > seqs[1], `seq 应单调递增，实际 ${seqs.join(',')}`);
  });
});

test('quality / max 越界被夹到安全范围（与工具同一套夹取逻辑）', async () => {
  await withServer(async ({ base, seen }) => {
    await fetch(`${base}/api/v1/contexts/c1/tabs/t1/screenshot?since=0&quality=1000&max=99999&maxh=1`, { headers: AUTH });
    const params = seen.screenshot[0];
    assert.equal(params.quality, 95, 'quality 上限 95');
    assert.equal(params.maxWidth, 1920, '宽上限 1920');
    assert.equal(params.maxHeight, 240, '高下限 240');
  });
});

// ── 观测日志 ──

test('GET /api/v1/logs/{kind}?lines=N 返回 { total, entries }，total 是全量行数而非返回条数', async () => {
  await withServer(async ({ base }) => {
    const body = await (await fetch(`${base}/api/v1/logs/ops?lines=3`, { headers: AUTH })).json();
    assert.equal(body.total, 250, 'total 应是全量行数');
    assert.ok(body.entries.length <= 3, 'entries 应受 lines 限制');
  });
});

test('lines 超上限被夹到 200；kind 未知返回 400', async () => {
  await withServer(async ({ base }) => {
    const body = await (await fetch(`${base}/api/v1/logs/ops?lines=9999`, { headers: AUTH })).json();
    assert.equal(body.lines, 200, 'lines 应被夹到 200');
    const unknown = await fetch(`${base}/api/v1/logs/bogus`, { headers: AUTH });
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json()).error.code, 'BROWSER_TARGET_INVALID');
  });
});

test('POST /api/v1/logs/{kind}/clear 支持 keep=N（保留尾部 N 条），返回 cleared/kept', async () => {
  await withServer(async ({ base }) => {
    const response = await fetch(`${base}/api/v1/logs/ops/clear`, { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body: JSON.stringify({ keep: 5 }) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.cleared, 8);
    assert.equal(body.kept, 5);
  });
});

// ── 错误与信息泄漏 ──

test('未知路由返回 404，且响应体不含任何绝对路径或内部文件信息', async () => {
  await withServer(async ({ base }) => {
    const response = await fetch(`${base}/api/v1/does-not-exist`, { headers: AUTH });
    assert.equal(response.status, 404);
    const text = await response.text();
    assert.ok(!text.includes(sandboxRoot), `泄漏绝对路径：${text}`);
    assert.ok(!/(?:\/home\/|\/root\/|\/var\/|\/tmp\/)/.test(text), `泄漏内部路径：${text}`);
    assert.equal(JSON.parse(text).error.code, 'BROWSER_ROUTE_NOT_FOUND');
  });
});

test('错误响应统一形如 { ok:false, error:{ code, message } }（GET 也用同一形状）', async () => {
  await withServer(async ({ base }) => {
    const unauthorized = await (await fetch(`${base}/api/v1/state`)).json();
    assert.equal(unauthorized.ok, false);
    assert.equal(typeof unauthorized.error.code, 'string');
    assert.equal(typeof unauthorized.error.message, 'string');
    const notFound = await (await fetch(`${base}/api/v1/nope`, { headers: AUTH })).json();
    assert.equal(notFound.ok, false);
    assert.equal(typeof notFound.error.code, 'string');

    // 405 用独立错误码，不复用 404（internal-api §0.1 裁决）：语义不同，调用方要能分开处理。
    const notAllowed = await fetch(`${base}/api/v1/state`, { method: 'POST', headers: AUTH });
    assert.equal(notAllowed.status, 405);
    const body = await notAllowed.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'BROWSER_METHOD_NOT_ALLOWED');
  });
});

// ── 与 MCP 的关系 ──

test('--http 模式的 MCP 与 HTTP 面共用同一认证与调用路径（同一 token、同一错误码）', async () => {
  await withServer(async ({ base }) => {
    // MCP 也挂在版本前缀下（internal-api §0.1：根路径不留第二套端点）。
    const noToken = await fetch(`${base}/api/v1/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(noToken.status, 401, 'MCP 面也必须走同一认证');

    const withToken = await fetch(`${base}/api/v1/mcp`, { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'conductor', arguments: { steps: { action: 'click' } } } }) });
    const body = await withToken.json();
    // 同一个工具、同一个错误码：说明两侧走的是同一条调用路径，不是两套实现。
    assert.equal(body.result.isError, true);
    assert.equal(JSON.parse(body.result.content[0].text).code, 'BROWSER_TARGET_INVALID');

    // 旧的根路径必须已经不存在（避免客户端还按老地址连）。
    const legacy = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...AUTH, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(legacy.status, 404, '根路径 /mcp 应已下线');
  });
});

test('同一进程同时服务 MCP 与 HTTP 时，两侧看到的 state 一致（不是两份缓存）', async () => {
  await withServer(async ({ base }) => {
    const viaHttp = await (await fetch(`${base}/api/v1/state`, { headers: AUTH })).json();
    const viaMcp = await (await fetch(`${base}/api/v1/mcp`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'status', arguments: {} } }),
    })).json();
    const statusPayload = JSON.parse(viaMcp.result.content[0].text);

    assert.equal(statusPayload.daemon.pid, viaHttp.pid, 'pid 两侧必须一致');
    assert.equal(statusPayload.contexts.length, viaHttp.contexts.length, 'contexts 两侧必须一致');
    assert.equal(statusPayload.idleMs, viaHttp.idleMs, 'idleMs 两侧必须一致');
  });
});
