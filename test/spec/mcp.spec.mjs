/**
 * 规格：MCP 协议层（本项目新增，参考实现里没有对应断言）
 *
 * 这里写的是「MCP 壳必须满足什么」。上一份参考实现只做 DSH 插件，
 * 所以下面这些条目没有历史断言可抄，是按 MCP 协议与我们的取舍新写的。
 *
 * 判定口径：L2（契约层）——用假 service 驱动协议面，不碰真浏览器。
 * 需要真守护进程/真浏览器的条目保持 test.todo，等 core 落地后转真断言。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { buildToolTable } from '../../lib/index.js';
import { createDispatcher, encodeFrame, serveStdio } from '../../lib/mcp/server.mjs';

const SERVER_INFO = { name: 'mcp-browser', version: '0.0.1' };
const BIN = fileURLToPath(new URL('../../bin/mcp-browser.mjs', import.meta.url));

/**
 * 真实临时目录充当 fixture 里的「本机路径」。
 * 为什么不用写死的假路径（如 /srv/...）：那样「不泄漏绝对路径」的断言只对那一个假路径生效，
 * 换个人换个假路径就漏测；用真临时目录，泄漏检测才真的在测服务行为。
 */
const sandboxRoot = mkdtempSync(join(tmpdir(), 'mcpb-mcp-spec-'));
after(() => rmSync(sandboxRoot, { recursive: true, force: true }));

/** 假能力层：只实现协议面用得到的方法，返回形状照 internal-api §2.3。 */
function fakeService() {
  return {
    daemon: { async status() { return { running: true, pid: 11, token: 'tok', idleMs: 1000, maxTabs: 5, connections: 0 }; } },
    sessions: { async open() { return { ctx: 'c1' }; }, async list() { return []; }, async close() { return true; }, async get() { return null; } },
    tabs: { async open() { return { ctx: 'c1', tab: 't1' }; }, async list() { return []; }, async switch() { return { tab: 't1' }; }, async close() { return true; }, async reset() { return { ctx: 'c1', tab: 't1', tabs: [] }; } },
    page: {
      async navigate(ctxRef, params) { return { url: params.url ?? '', title: 'T' }; },
      async snapshot() { return { url: 'https://a.test/', title: 'A', elements: [{ ref: 'e1', kind: 'button', label: 'Go', selector: '#go', x: 1, y: 2 }], truncated: false }; },
      async a11y() { return { count: 0, nodes: [], truncated: false }; },
      async read() { return { content: 'x' }; },
      async click() { return {}; },
      async type() { return {}; },
      async setValue() { return {}; },
      async evaluate() { return { value: 1 }; },
      async wait() { return { ready: true, reason: 'loaded' }; },
      async challenge() { return { blocked: false, kind: null, markers: [] }; },
      async input(ctxRef, params) { return { kind: params.kind }; },
      // 契约 §2.3：未给 savePath 时回 data（base64），给了才回 path。
      async screenshot(ctxRef, params) {
        if (params.savePath) return { format: 'png', mimeType: 'image/png', width: 10, height: 10, path: params.savePath, bytes: 4 };
        return { format: 'png', mimeType: 'image/png', width: 10, height: 10, data: Buffer.from('png').toString('base64') };
      },
      async download() { return { path: join(sandboxRoot, 'a.zip'), bytes: 1, contentType: 'application/zip' }; },
    },
    observe: { async append() {}, async read() { return { total: 0, entries: [] }; }, async clear() { return { cleared: 0, kept: 0 }; } },
    auth: { async exportCookies() { return { count: 1 }; }, async importCookies() { return { count: 1 }; } },
    // 真实临时目录当 fixture：断言「不泄漏本机路径」时才有意义（写死的假路径换一个就漏测）。
    config: {
      snapshot() {
        return {
          root: sandboxRoot,
          port: 9333,
          idleMs: 1000,
          maxTabs: 5,
          downloadDir: join(sandboxRoot, 'downloads', 'browser'),
          captureConsole: true,
          captureNetwork: true,
          viewport: { width: 800, height: 600 },
        };
      },
    },
    async close() {},
  };
}

const tools = await buildToolTable(fakeService());
const dispatcher = createDispatcher({ tools, serverInfo: SERVER_INFO });

/** 调一次 tools/call，返回 JSON-RPC 响应。 */
const callTool = (name, args = {}) => dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

// ── tools/list ──

test('tools/list 返回 16 个工具，名字与 lib/tools/ 目录一一对应', async () => {
  const response = await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = response.result.tools.map((item) => item.name).sort();

  const { readdir } = await import('node:fs/promises');
  const dirs = (await readdir(new URL('../../lib/tools/', import.meta.url), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('browser_'))
    .map((entry) => entry.name)
    .sort();

  assert.equal(names.length, 16, `工具数应为 16，实际 ${names.length}`);
  assert.deepEqual(names, dirs, 'tools/list 的工具名必须与 lib/tools/ 目录一一对应');
});

test('每个工具都有 name / description / inputSchema 三项且均非空', async () => {
  const response = await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  for (const item of response.result.tools) {
    assert.ok(typeof item.name === 'string' && item.name.length > 0, `${item.name} 缺 name`);
    assert.ok(typeof item.description === 'string' && item.description.length > 0, `${item.name} 缺 description`);
    assert.ok(item.inputSchema && typeof item.inputSchema === 'object', `${item.name} 缺 inputSchema`);
    assert.ok(item.inputSchema.properties && typeof item.inputSchema.properties === 'object', `${item.name} 的 inputSchema 缺 properties`);
  }
});

test('inputSchema 与 DSH 形态复用同一份（不维护第二份参数定义）', async () => {
  const response = await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  for (const item of response.result.tools) {
    const tableEntry = tools.find((tool) => tool.name === item.name);
    // 用同一性（===）而不是深比较：深比较只能证明「内容一样」，同一性能证明「没有第二份定义」。
    assert.equal(item.inputSchema, tableEntry.parameters, `${item.name} 的 inputSchema 不是工具表里那一份`);
  }
});

test('工具名统一带 browser_ 前缀，避免多 server 并存时撞名', async () => {
  const response = await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  for (const item of response.result.tools) assert.ok(item.name.startsWith('browser_'), `${item.name} 少了 browser_ 前缀`);
});

// ── tools/call ──

test('tools/call 成功时返回 content 数组，首项为 text 且内容是 JSON 字符串', async () => {
  const response = await callTool('browser_status');
  assert.ok(Array.isArray(response.result.content), 'content 应是数组');
  assert.equal(response.result.content[0].type, 'text');
  const parsed = JSON.parse(response.result.content[0].text);
  assert.equal(parsed.ok, true, 'text 里应是工具返回的那个对象');
});

test('tools/call 失败时返回 isError=true，且文本里带 code 与 hint', async () => {
  // 空参数的 click 一定失败：既没有 target 也没有坐标（这是工具语义，不是协议错）。
  const response = await callTool('browser_click');
  assert.equal(response.result.isError, true);
  const parsed = JSON.parse(response.result.content[0].text);
  assert.equal(parsed.code, 'BROWSER_TARGET_INVALID');
  assert.ok(typeof parsed.hint === 'string' && parsed.hint.length > 0, 'hint 缺失');
});

test('未知工具名返回协议错误，而不是抛异常终止连接', async () => {
  const response = await dispatcher.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'browser_not_a_tool', arguments: {} } });
  assert.equal(response.error?.code, -32602, '未知工具应回 JSON-RPC -32602');
  assert.equal(response.result, undefined, '不应同时给 result');
  assert.equal(response.id, 7, 'id 必须原样带回，否则客户端配不上号');
});

test('参数不符合 inputSchema 时返回 isError=true，并指出哪个字段不合法', async () => {
  const response = await callTool('browser_snapshot', { maxElements: 'many' });
  assert.equal(response.result.isError, true);
  const text = response.result.content[0].text;
  assert.ok(text.includes('maxElements'), `应指出字段名，实际：${text}`);
  assert.equal(JSON.parse(text).code, 'BROWSER_TARGET_INVALID');
});

test('空参数对象可以调用（所有参数都有默认值或可省略）', async () => {
  for (const tool of tools) {
    // 判据：不许抛异常、必须回对象、失败必须是「工具语义失败」而不是 schema 拒绝。
    const result = await tool.run({});
    assert.equal(typeof result, 'object', `${tool.name} 没回对象`);
    assert.equal(typeof result.ok, 'boolean', `${tool.name} 缺 ok 字段`);
    if (result.ok === false) {
      assert.ok(typeof result.error?.code === 'string', `${tool.name} 的失败缺 code`);
      assert.notEqual(result.error.code, 'BROWSER_INTERNAL', `${tool.name} 空参数不该走兜底错误码（说明有必填项没给默认值）`);
    }
  }
});

test('browser_screenshot 未给 savePath 时返回 image content（data + mimeType）', async () => {
  const response = await callTool('browser_screenshot');
  const content = response.result.content[0];
  assert.equal(content.type, 'image');
  assert.ok(typeof content.data === 'string' && content.data.length > 0, 'data 应是 base64');
  assert.equal(content.mimeType, 'image/png');
  assert.equal(response.result.isError, undefined, '成功不应带 isError');
});

test.todo('耗时工具（browser_wait）在支持 progress 的客户端上推送通知，不支持时静默降级');

test('browser_status 不泄漏本机路径（下载目录只回名字）', async () => {
  const response = await callTool('browser_status');
  const text = response.result.content[0].text;
  // 判据用真实临时目录前缀：服务只要把本机路径吐出来就会命中。
  assert.ok(!text.includes(sandboxRoot), `browser_status 泄漏了绝对路径：${text}`);
  assert.equal(JSON.parse(text).downloadDir, 'browser', '下载目录应只回末段名字');
});

// ── 传输 ──

/**
 * 起一个真子进程并收集协议帧。
 * 为什么用真子进程：stdio 形态的坑（stdout 混日志、stdin 关了不退出、握手顺序）只有跨进程才暴露，
 * 进程内注入流测不出「bin 把日志打到 stdout」这类问题。
 */
function spawnBin() {
  // 独立 root + port=0：默认配置会落到 9333 与共享状态目录，并行跑 spec 时
  // 会和别的用例（或本机残留 daemon）抢同一个端口，表现为与实现无关的假失败
  const root = mkdtempSync(join(tmpdir(), 'mcp-browser-mcp-'));
  const child = spawn(process.execPath, [BIN], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, MCP_BROWSER_ROOT: root, MCP_BROWSER_PORT: '0' },
  });
  const state = { frames: [], stderr: '' };
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      // 非 JSON 行直接抛：这一条就是「stdout 混进日志」的判据。
      if (line) state.frames.push(JSON.parse(line));
      index = buffer.indexOf('\n');
    }
  });
  child.stderr.on('data', (chunk) => { state.stderr += chunk.toString('utf8'); });
  return { child, state };
}

/** 等到条件满足或超时（超时抛错，避免测试静默挂死）。 */
async function waitFor(predicate, timeoutMs = 15000, label = '条件') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${label} 在 ${timeoutMs}ms 内未满足`);
}

test('stdio 传输：子进程启动后能完成 initialize 握手并响应 tools/list', async () => {
  const { child, state } = spawnBin();
  try {
    child.stdin.write(encodeFrame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'spec', version: '0' } } }));
    child.stdin.write(encodeFrame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    child.stdin.write(encodeFrame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));

    await waitFor(() => state.frames.length >= 2, 20000, '两帧响应');
    const initialize = state.frames.find((frame) => frame.id === 1);
    const list = state.frames.find((frame) => frame.id === 2);

    assert.equal(initialize.result.serverInfo.name, 'mcp-browser', '握手回 serverInfo');
    assert.equal(initialize.result.protocolVersion, '2024-11-05', '握手回协议版本');
    assert.equal(list.result.tools.length, 16, 'tools/list 应回 16 个工具');
  } finally {
    child.stdin.end();
    child.kill();
  }
});

test('stdio 传输：客户端关闭 stdin 后子进程自行退出，不留孤儿', async () => {
  const { child } = spawnBin();
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.stdin.end();

  // 兜底超时必须自己清掉：成功分支留着它会把事件循环钉住整整一个超时时间（实测让整个 spec 多跑 20s）。
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ code: 'timeout', signal: null }), 20000);
  });
  const result = await Promise.race([exited, timeout]);
  if (timer) clearTimeout(timer);
  if (result.code === 'timeout') child.kill();

  assert.notEqual(result.code, 'timeout', 'stdin 关闭后子进程未退出（会留孤儿）');
  assert.equal(result.code, 0, `正常退出码应为 0，实际 ${JSON.stringify(result)}`);
  assert.equal(child.killed && result.signal === 'SIGKILL', false, '不应靠 kill 才退出');
});

test('stdio 传输：stderr 不混入协议帧（只用于日志）', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const logs = [];
  const chunks = [];
  output.on('data', (chunk) => chunks.push(chunk.toString('utf8')));

  const done = serveStdio({ tools, serverInfo: SERVER_INFO, input, output, log: (message) => logs.push(message) });
  input.write(encodeFrame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  input.write(encodeFrame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
  input.end();
  await done;
  await new Promise((resolve) => setTimeout(resolve, 20));

  const lines = chunks.join('').split('\n').filter((line) => line.trim());
  assert.equal(lines.length, 2, `stdout 只应有 2 个协议帧，实际 ${lines.length}：${lines.join('|')}`);
  for (const line of lines) JSON.parse(line); // 每一行都必须是合法 JSON，混进日志就会抛
});

test('--http 传输：默认只绑 127.0.0.1，非回环地址拒绝', async () => {
  const { isLoopbackAddress } = await import('../../lib/http/server.mjs');
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true, 'Node 常把回环连接报成 IPv4-mapped 形式');
  assert.equal(isLoopbackAddress('192.168.1.10'), false, '局域网地址必须被拒');
  assert.equal(isLoopbackAddress('10.0.0.5'), false);
  assert.equal(isLoopbackAddress(''), false, '拿不到来源地址时要按「非回环」处理（拒绝）');
});

test('--http 传输：缺少或错误 Bearer token 时返回 401', async () => {
  const { startHttpServer } = await import('../../lib/http/server.mjs');
  const http = await startHttpServer({ service: fakeService(), token: 'secret', log: () => {}, mcp: { tools, serverInfo: SERVER_INFO } });
  try {
    const base = `http://127.0.0.1:${http.port}`;
    const missing = await fetch(`${base}/api/v1/state`);
    assert.equal(missing.status, 401);
    const wrong = await fetch(`${base}/api/v1/state`, { headers: { authorization: 'Bearer nope' } });
    assert.equal(wrong.status, 401);
    const body = await wrong.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'BROWSER_UNAUTHORIZED');
  } finally {
    await http.close();
  }
});

// ── 与守护进程的关系 ──

test.todo('MCP 壳与 DSH 插件壳同时连着同一守护进程时，各自会话互不干扰');
test.todo('browser_status 的 connections 计数能反映两个壳各自的连接数');
test.todo('MCP 壳退出后守护进程的连接计数回落（不残留计数导致永不空闲回收）');
