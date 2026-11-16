/**
 * 规格：MCP 协议层（本项目新增）
 *
 * 这里写的是「MCP 壳必须满足什么」。此前的形态只做宿主插件，
 * 所以下面这些条目没有历史断言可抄，是按 MCP 协议与我们的取舍新写的。
 *
 * 判定口径：L2（契约层）——用假 service 驱动协议面，不碰真浏览器。
 * 需要真守护进程/真浏览器的条目保持 test.todo，等 core 落地后转真断言。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { buildToolTable } from '../../lib/index.js';
import { createClientSession } from '../../lib/mcp/client-session.mjs';
import { createDispatcher, encodeFrame, serveStdio } from '../../lib/mcp/server.mjs';

const SERVER_INFO = { name: 'mcp-browser', version: '0.0.1' };
const BIN = fileURLToPath(new URL('../../bin/mcp-browser.mjs', import.meta.url));
const BROWSERSVC = fileURLToPath(new URL('../../bin/browsersvc.mjs', import.meta.url));

/**
 * 真实临时目录充当 fixture 里的「本机路径」。
 * 为什么不用写死的假路径（如 /srv/...）：那样「不泄漏绝对路径」的断言只对那一个假路径生效，
 * 换个人换个假路径就漏测；用真临时目录，泄漏检测才真的在测服务行为。
 */
const sandboxRoot = mkdtempSync(join(tmpdir(), 'mcpb-mcp-spec-'));
after(() => rmSync(sandboxRoot, { recursive: true, force: true }));

/**
 * 测试期间创建的所有运行 root（每个壳一个 / 共享给多壳一个），跑完统一删。
 * 为什么不一建一删：壳是子进程，root 里的 profile 目录在它退出前不能动；统一在 after 里收最省事，
 * 也避免「跑十次留下十个 root」这种静默堆积（本机 /var/packages/.../tmp 上实测会堆）。
 */
const createdRoots = [];
function makeRoot(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  createdRoots.push(root);
  return root;
}
after(() => {
  for (const root of createdRoots) rmSync(root, { recursive: true, force: true });
});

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

test('tools/list 返回 7 个工具（裸名），与工具表一致', async () => {
  const response = await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = response.result.tools.map((item) => item.name).sort();

  // 目录按历史保留 browser_xxx 命名，但工具名是裸名——所以比的是工具表里的 name，不是目录名。
  assert.equal(names.length, 7, `工具数应为 7，实际 ${names.length}：${names.join(',')}`);
  assert.deepEqual(names, ['a11y', 'auth', 'conductor', 'observe', 'read', 'snapshot', 'status']);
  assert.deepEqual(names, tools.map((tool) => tool.name).sort(), 'tools/list 必须与 buildToolTable 给的表一致');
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

test('工具名是裸名（前缀由各协议面自己加，避免重复成 mcp__x__browser_open）', async () => {
  const response = await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  for (const item of response.result.tools) {
    assert.ok(!item.name.startsWith('browser_'), `${item.name} 还带旧前缀`);
    assert.match(item.name, /^[a-z][a-z0-9_]*$/, `${item.name} 不是合法的裸名`);
  }
});

// ── tools/call ──

test('tools/call 成功时返回 content 数组，首项为 text 且内容是 JSON 字符串', async () => {
  const response = await callTool('status');
  assert.ok(Array.isArray(response.result.content), 'content 应是数组');
  assert.equal(response.result.content[0].type, 'text');
  const parsed = JSON.parse(response.result.content[0].text);
  assert.equal(parsed.ok, true, 'text 里应是工具返回的那个对象');
});

test('tools/call 失败时返回 isError=true，且文本里带 code 与 hint', async () => {
  // conductor 里跑一个「既没 target 也没坐标」的 click 步骤 → 该步失败 → 整个流程 ok:false（工具语义失败，不是协议错）
  const response = await callTool('conductor', { steps: { action: 'click' } });
  assert.equal(response.result.isError, true, JSON.stringify(response.result));
  const parsed = JSON.parse(response.result.content[0].text);
  assert.equal(parsed.code, 'BROWSER_TARGET_INVALID');
  assert.ok(typeof parsed.hint === 'string' && parsed.hint.length > 0, 'hint 缺失');
  // 部分成功可见：失败的步骤同样在 steps 里，且 stopped 指位
  assert.equal(parsed.stopped, 0);
  assert.equal(parsed.steps.length, 1);
  assert.equal(parsed.steps[0].ok, false);
});

test('未知工具名返回协议错误，而不是抛异常终止连接', async () => {
  const response = await dispatcher.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'browser_not_a_tool', arguments: {} } });
  assert.equal(response.error?.code, -32602, '未知工具应回 JSON-RPC -32602');
  assert.equal(response.result, undefined, '不应同时给 result');
  assert.equal(response.id, 7, 'id 必须原样带回，否则客户端配不上号');
});

test('参数不符合 inputSchema 时返回 isError=true，并指出哪个字段不合法', async () => {
  const response = await callTool('snapshot', { maxElements: 'many' });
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

test('conductor 单步 screenshot 未给 savePath 时返回 image content（data + mimeType）', async () => {
  const response = await callTool('conductor', { steps: { action: 'screenshot', format: 'png' } });
  const content = response.result.content[0];
  assert.equal(content.type, 'image', JSON.stringify(response.result).slice(0, 200));
  assert.ok(typeof content.data === 'string' && content.data.length > 0, 'data 应是 base64');
  assert.equal(content.mimeType, 'image/png');
  assert.equal(response.result.isError, undefined, '成功不应带 isError');
});

test('conductor（含 wait 步骤）在支持 progress 的客户端上推送通知，不支持时静默降级', async () => {
  /** 跑一次 stdio 会话，收集所有帧（响应帧 + 通知帧）。 */
  const runSession = async (messages) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const frames = [];
    let buffer = '';
    output.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (line) frames.push(JSON.parse(line));
      }
    });
    const done = serveStdio({ tools, serverInfo: SERVER_INFO, input, output, log: () => {} });
    for (const message of messages) input.write(encodeFrame(message));
    input.end();
    await done;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return frames;
  };

  // 半 1：客户端声明支持（带 _meta.progressToken）→ 必须收到 notifications/progress
  const supported = await runSession([
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'conductor', arguments: { steps: { action: 'wait', loaded: true } }, _meta: { progressToken: 'spec-progress-1' } } },
  ]);
  const progressFrames = supported.filter((frame) => frame.method === 'notifications/progress');
  assert.ok(progressFrames.length >= 1, `声明支持却没收到 progress：${JSON.stringify(supported)}`);
  assert.ok(progressFrames.every((frame) => frame.params.progressToken === 'spec-progress-1'), 'progressToken 必须原样回给客户端');
  // 当前实现只报两个里程碑（0=开始 / 1=完成）；细粒度百分比要动契约 §1.1 的工具签名，本阶段不做。
  assert.deepEqual(progressFrames.map((frame) => frame.params.progress), [0, 1], 'progress 应报开始与完成两个里程碑');
  const supportedResult = supported.find((frame) => frame.id === 1);
  assert.equal(JSON.parse(supportedResult.result.content[0].text).ok, true, '发过通知后结果必须照常返回');

  // 半 2：客户端不声明 → 一条通知都不许有（静默降级），结果照常
  const silent = await runSession([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'conductor', arguments: { steps: { action: 'wait', loaded: true } } } }]);
  assert.equal(silent.filter((frame) => frame.method === 'notifications/progress').length, 0, '不支持进度的客户端不该收到通知');
  assert.equal(JSON.parse(silent.find((frame) => frame.id === 1).result.content[0].text).ok, true, '降级时结果必须正常');

  // 半 3：快工具（status）即使带 token 也不发（白名单只含 conductor）
  const fastTool = await runSession([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'status', arguments: {}, _meta: { progressToken: 'spec-progress-2' } } }]);
  assert.equal(fastTool.filter((frame) => frame.method === 'notifications/progress').length, 0, '快工具不该发进度通知');
});

// ── conductor 的 open 步骤：可选 brief（页面概要） ──

/**
 * brief 专用的假能力层：一页 3 个标题 + 3 个可交互元素 + 正文里塞了本机临时路径。
 * 为什么单独造一份：共享 fakeService 的 snapshot/a11y 是"最小可用"值，用来断言概要真值会失真。
 */
function fakeBriefService({ failA11y = false, snapshotTruncated = false } = {}) {
  const calls = [];
  const headings = ['标题一', '标题二', '标题三', '标题四'];
  const body = `本页正文开始 ${sandboxRoot}/downloads/x.png 后面还有很多字`;
  const service = {
    daemon: { async status() { return { running: true, pid: 1, token: 'tok', idleMs: 1000, maxTabs: 5, connections: 0 }; }, async ensure() { return {}; }, async stop() { return true; } },
    sessions: { async open() { return { ctx: 'c1' }; }, async list() { return []; }, async close() { return { ctx: 'c1', closed: true }; }, async get() { return null; } },
    tabs: { async open() { return { ctx: 'c1', tab: 't1' }; }, async list() { return [{ tab: 't1', url: 'about:blank', title: '', active: true }]; } },
    page: {
      async navigate(ctxRef, params) { return { url: params.url ?? 'about:blank', title: 'T' }; },
      async snapshot() {
        calls.push(['snapshot']);
        return { url: 'https://a.test/', title: 'T', elements: [{ ref: 'e1' }, { ref: 'e2' }, { ref: 'e3' }], truncated: snapshotTruncated };
      },
      async read(ctxRef, params) {
        calls.push(['read', params]);
        return { content: body, truncated: false };
      },
      async a11y(ctxRef, params) {
        calls.push(['a11y', params]);
        if (failA11y) throw Object.assign(new Error('a11y 挂了'), { code: 'BROWSER_TIMEOUT' });
        return { count: 12, nodes: headings.map((name, index) => ({ role: 'heading', name, depth: 1, ref: `n${index}` })), truncated: false };
      },
    },
    config: { snapshot() { return { root: sandboxRoot, port: 0, idleMs: 1000, maxTabs: 5, downloadDir: `${sandboxRoot}/downloads`, captureConsole: true, captureNetwork: true, viewport: { width: 800, height: 600 } }; } },
    async close() {},
  };
  return { service, calls };
}

/** conductor 单步 open → 那一步的产物（result 在 steps[0].result 里，不在顶层）。 */
async function openStep(service, args) {
  const tools = await buildToolTable(service);
  const result = await tools.find((tool) => tool.name === 'conductor').run({ steps: { action: 'open', ...args } });
  return { result, step: result.steps?.[0] };
}

test('conductor 单步 open 省略 brief 时产物形状与旧版逐字节一致（向后兼容）', async () => {
  const { service } = fakeBriefService();
  const withoutBrief = await openStep(service, { url: 'https://a.test/' });
  const explicitFalse = await openStep(service, { url: 'https://a.test/', brief: false });

  const payload = withoutBrief.step.result;
  // brief 关闭时那一步的产物就是旧版 open 的返回值：{ ok? } 之外的 ctx/tab/url/title，不多一个字段
  assert.deepEqual(Object.keys(payload).sort(), ['ctx', 'tab', 'title', 'url']);
  assert.equal(JSON.stringify(payload), JSON.stringify(explicitFalse.step.result), 'brief 省略与 brief:false 必须完全一致');
  assert.deepEqual(payload, { ctx: 'c1', tab: 't1', url: 'https://a.test/', title: 'T' });
  assert.equal(withoutBrief.result.ok, true);
});

test('conductor 单步 open + brief:true 返回 interactiveCount/headings/textPreview 三项概要', async () => {
  const { service } = fakeBriefService();
  const { step } = await openStep(service, { url: 'https://a.test/', brief: true });

  assert.equal(typeof step.result.brief, 'object');
  assert.equal(typeof step.result.brief.interactiveCount, 'number');
  assert.ok(step.result.brief.interactiveCount > 0, 'interactiveCount 应大于 0');
  assert.ok(Array.isArray(step.result.brief.headings), 'headings 必须是数组');
  assert.ok(step.result.brief.headings.length <= 3, `headings 最多 3 条：${step.result.brief.headings.length}`);
  assert.equal(step.result.brief.headings[0], '标题一');
  assert.ok(Array.from(step.result.brief.textPreview).length <= 200, 'textPreview 不得超过 200 字');
  assert.equal(typeof step.result.brief.truncated, 'boolean');
});

test('conductor open 步骤的 brief.truncated 覆盖「元素数到 200 上限」的情况', async () => {
  const { service } = fakeBriefService({ snapshotTruncated: true });
  const { step } = await openStep(service, { url: 'https://a.test/', brief: true });

  assert.equal(step.result.brief.truncated, true, '元素数触顶时 brief.truncated 必须为 true');
  assert.equal(step.result.brief.interactiveCount, 3);
  assert.equal(JSON.stringify(step.result.brief).includes('200+'), false, '不允许出现 200+ 这种半数字类型');
});

test('conductor open 步骤的 brief 不得带本机绝对路径', async () => {
  const { service } = fakeBriefService();
  const { step } = await openStep(service, { url: 'https://a.test/', brief: true });

  const serialized = JSON.stringify(step.result.brief);
  assert.ok(!serialized.includes(sandboxRoot), `概要泄漏了本机路径：${serialized}`);
  assert.ok(serialized.includes('<path>'), '命中的路径应被替换成 <path> 占位符');
});

test('conductor open 步骤的 brief 用 compact 读正文（成本口径：只读一次 txt）', async () => {
  const { service, calls } = fakeBriefService();
  await openStep(service, { url: 'https://a.test/', brief: true });

  const readCalls = calls.filter(([name]) => name === 'read');
  assert.equal(readCalls.length, 1, `brief 只该读一次正文，实际 ${readCalls.length} 次`);
  assert.equal(readCalls[0][1].format, 'txt');
  assert.equal(readCalls[0][1].compact, true, '必须要求 compact');
  assert.equal(calls.filter(([name]) => name === 'snapshot').length, 1);
  assert.equal(calls.filter(([name]) => name === 'a11y').length, 1);
});

test('conductor open 步骤的 brief 失败时降级但整步仍成功', async () => {
  const { service } = fakeBriefService({ failA11y: true });
  const { result, step } = await openStep(service, { url: 'https://a.test/', brief: true });

  assert.equal(result.ok, true, '概要失败不该把 open 这一步判失败（页面其实已经开好了）');
  assert.equal(step.ok, true);
  assert.equal(step.result.ctx, 'c1');
  assert.equal(step.result.brief.degraded, true, '降级要显式标记');
  assert.deepEqual(step.result.brief.headings, []);
  assert.equal(step.result.brief.textPreview, '');
});

test('status 的 daemon 透传重启三字段（restartCount / lastRestartAt / lastRestartReason）', async () => {
  // 调用方要能「当场判断是不是守护重启过」，不必自己存 startedAt 去比较；
  // 这三个字段由能力层维护，工具层只做白名单透传 —— 白名单漏一个就等于能力层白做。
  const neverRestarted = await buildToolTable({
    daemon: { async status() { return { running: true, pid: 1, token: 'tok', idleMs: 1000, maxTabs: 5, connections: 0 }; }, async ensure() {}, async stop() {} },
    sessions: { async list() { return []; }, async open() { return { ctx: 'c1' }; }, async close() {}, async get() { return null; } },
    config: { snapshot() { return { root: sandboxRoot, idleMs: 1000, maxTabs: 5, downloadDir: `${sandboxRoot}/d`, captureConsole: true, captureNetwork: true, viewport: { width: 1, height: 1 } }; } },
    async close() {},
  });
  const fresh = await neverRestarted.find((tool) => tool.name === 'status').run({ action: 'state' });
  assert.deepEqual(Object.keys(fresh.daemon).filter((key) => key.startsWith('restart') || key.startsWith('lastRestart')).sort(), ['lastRestartAt', 'lastRestartReason', 'restartCount']);
  assert.equal(fresh.daemon.restartCount, 0, '没重启过时 restartCount 必须是 0（不是 undefined/null）');
  assert.equal(fresh.daemon.lastRestartAt, null);
  assert.equal(fresh.daemon.lastRestartReason, null);

  const restarted = await buildToolTable({
    daemon: { async status() { return { running: true, pid: 1, token: 'tok', connections: 0, restartCount: 2, lastRestartAt: '2026-11-16T00:00:00.000Z', lastRestartReason: 'crash-restart#2' }; }, async ensure() {}, async stop() {} },
    sessions: { async list() { return []; }, async open() { return { ctx: 'c1' }; }, async close() {}, async get() { return null; } },
    config: { snapshot() { return { root: sandboxRoot, idleMs: 1000, maxTabs: 5, downloadDir: `${sandboxRoot}/d`, captureConsole: true, captureNetwork: true, viewport: { width: 1, height: 1 } }; } },
    async close() {},
  });
  const survived = await restarted.find((tool) => tool.name === 'status').run({ action: 'state' });
  assert.equal(survived.daemon.restartCount, 2, '重启计数必须原样透传（不能被白名单吃掉）');
  assert.equal(survived.daemon.lastRestartAt, '2026-11-16T00:00:00.000Z');
  assert.equal(survived.daemon.lastRestartReason, 'crash-restart#2');
});

test('status 不泄漏本机路径（下载目录只回名字）', async () => {
  const response = await callTool('status');
  const text = response.result.content[0].text;
  // 判据用真实临时目录前缀：服务只要把本机路径吐出来就会命中。
  assert.ok(!text.includes(sandboxRoot), `status 泄漏了绝对路径：${text}`);
  assert.equal(JSON.parse(text).downloadDir, 'browser', '下载目录应只回末段名字');
});

// ── observe：entry / beforeSeq / replay evaluate（契约 §2.15） ──

/**
 * 观测专用的假能力层：完整条目（full）与列表条目（truncated）刻意不同，
 * 用来证明 action=entry 取的是**全文**而不是列表里那份被截断的。
 */
function fakeObserveService() {
  const calls = { read: [], entry: [], pageEvaluate: [], history: [] };
  const fullScript = 'const a = 1; '.repeat(40) + 'return a;';
  const full = { seq: 7, at: '2026-11-16T00:00:00.000Z', action: 'evaluate', ms: 3, ok: true, ctx: 'c1', tab: 't1', client: 'cli#x', input: { script: fullScript, scriptLength: fullScript.length } };
  const service = {
    observe: {
      async append() {},
      async read(kind, options) {
        calls.read.push([kind, options]);
        return { total: 42, entries: [{ seq: 3, action: 'click' }, { seq: 4, action: 'evaluate' }] };
      },
      async entry(kind, seq) {
        calls.entry.push([kind, seq]);
        return seq === 7 ? full : null;
      },
      async clear(kind, options) { return { cleared: 1, kept: options?.keep ?? 0 }; },
    },
    history: { async list(ctxId, options) { calls.history.push([ctxId, options]); return [{ seq: 1, action: 'navigate' }]; } },
    page: {
      async evaluate(ctxRef, params) { calls.pageEvaluate.push([ctxRef, params]); return { value: params.script === '1+1' ? 2 : 0 }; },
      async navigate(ctxRef, params) { calls.pageEvaluate.push([ctxRef, params]); return { url: params.url ?? '', title: 'T' }; },
    },
    async close() {},
  };
  return { service, calls, full };
}

test('observe action=entry：按 seq 取单条全文（不受列表截断影响）', async () => {
  const { service, calls, full } = fakeObserveService();
  const tools = await buildToolTable(service);
  const result = await tools.find((tool) => tool.name === 'observe').run({ action: 'entry', kind: 'ops', seq: 7 });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.entry, full, 'entry 应原样返回那一条完整内容');
  assert.equal(result.entry.input.script.length, full.input.script.length, '取到的必须是全文，不是列表里的截断版');
  assert.deepEqual(calls.entry, [['ops', 7]], '应按 kind+seq 直接问能力层');
  assert.equal(calls.read.length, 0, 'entry 不需要读列表（不该多读一次文件）');

  const missing = await tools.find((tool) => tool.name === 'observe').run({ action: 'entry', kind: 'ops', seq: 999 });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'BROWSER_TARGET_NOT_FOUND', JSON.stringify(missing.error));
});

test('observe action=logs：beforeSeq 与 ctx/client 过滤透传给能力层（翻页）', async () => {
  const { service, calls } = fakeObserveService();
  const tools = await buildToolTable(service);
  const result = await tools.find((tool) => tool.name === 'observe').run({
    action: 'logs', kind: 'ops', lines: 3, beforeSeq: 5, ctx: 'c1', client: 'cli#x',
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.total, 42, 'total 是全量计数，不是返回条数');
  assert.equal(result.entries.length, 2);
  assert.deepEqual(calls.read, [['ops', { lines: 3, beforeSeq: 5, ctx: 'c1', client: 'cli#x' }]], '翻页与过滤参数必须原样透传（工具层不自己过滤，避免两套口径）');
});

test('observe action=replay：能重放 evaluate 条目（白名单键名与 ops action 一致）', async () => {
  // ops 的 action 枚举是 navigate|click|setValue|evaluate|screenshot|type|daemon（契约 §2.15 L345）——
  // 白名单必须认 evaluate；早先映射表里写成 eval，会把 evaluate 条目误判成「非白名单」。
  const { service, calls } = fakeObserveService();
  const tools = await buildToolTable(service);
  const result = await tools.find((tool) => tool.name === 'observe').run({ action: 'replay', kind: 'ops', seq: 7 });

  assert.equal(result.ok, true, `evaluate 条目应可重放：${JSON.stringify(result)}`);
  assert.equal(result.replayed, true);
  assert.equal(result.action, 'evaluate');
  assert.equal(calls.pageEvaluate.length, 1, '应真的调了一次 page.evaluate');
  assert.equal(calls.pageEvaluate[0][1].script, 'const a = 1; '.repeat(40) + 'return a;', '重放要复原记账时的入参');
});

test('observe action=replay：拒绝白名单外动作时把可重放清单写进 hint', async () => {
  const { service } = fakeObserveService();
  const tools = await buildToolTable(service);
  // 用 screenshot 条目验证拒绝路径：改成让 entry 返回 screenshot
  service.observe.entry = async () => ({ seq: 8, action: 'screenshot', input: { format: 'png' }, ctx: 'c1' });
  const refused = await tools.find((tool) => tool.name === 'observe').run({ action: 'replay', kind: 'ops', seq: 8 });

  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'BROWSER_TARGET_INVALID');
  assert.match(String(refused.error.hint ?? ''), /navigate/, `白名单应写进 hint，实际 hint=${JSON.stringify(refused.error.hint)}`);
  assert.match(String(refused.error.hint ?? ''), /evaluate/, 'hint 里要列出 evaluate（契约的 allowlist 用这个名字）');
});

// ── conductor：流程语义六条（契约 conductor 一节） ──

/**
 * conductor 专用假能力层：记录每个动作打到的 ctx/tab，并可让指定动作失败。
 * 为什么不用真浏览器：这 6 条验的是**流程语义**（串行/停止/继续/单对象/账本/ctx 覆盖），
 * 与页面实现无关；用假层才能精确制造「第 2 步失败但第 1 步成功」这类形状。
 */
function fakeConductorService({ failOn = null } = {}) {
  const calls = [];
  /**
   * 假能力层要模拟"page 层记账"这条契约：真实 core 的 instrumentPage 见到 `__index` 会写一条
   * `action:'conductor'`；假实现不模拟这一层，就只剩工具层为非 page 动作（open/tabs）记的那条，
   * 测试会误以为"漏记一步"。
   */
  const withLedger = (name, fn) => async (ctxRef = {}, params = {}) => {
    const result = await fn(ctxRef, params);
    if (Number.isInteger(params?.__index)) {
      calls.push(['append', 'ops', { action: 'conductor', step: params.__step ?? name, index: params.__index, ok: true, result: result ?? null }]);
    }
    return result;
  };
  const page = {
    navigate: withLedger('navigate', async (ctxRef, params) => { calls.push(['navigate', ctxRef, params]); return { action: params.action ?? 'goto', url: params.url ?? '' }; }),
    wait: withLedger('wait', async (ctxRef, params) => { calls.push(['wait', ctxRef, params]); return { ready: true, reason: 'loaded' }; }),
    click: withLedger('click', async (ctxRef, params) => {
      calls.push(['click', ctxRef, params]);
      if (failOn === 'click') { const error = new Error('定位不到元素'); error.code = 'BROWSER_TARGET_NOT_FOUND'; throw error; }
      return { clicked: true };
    }),
    snapshot: withLedger('snapshot', async () => { calls.push(['snapshot']); return { url: 'about:blank', title: 'T', elements: [], truncated: false }; }),
    read: withLedger('read', async () => { calls.push(['read']); return { content: 'x', truncated: false }; }),
    a11y: withLedger('a11y', async () => { calls.push(['a11y']); return { count: 0, nodes: [], truncated: false }; }),
  };
  const service = {
    sessions: { async open({ viewport } = {}) { calls.push(['open', viewport ?? null]); return { ctx: 'c9' }; }, async close() { return { ctx: 'c9', closed: true }; }, async list() { return [{ ctx: 'c9', tabs: 1, active: 't1' }]; }, async get() { return { ctx: 'c9', tabs: [], active: null }; } },
    tabs: { async list() { return [{ tab: 't9', url: 'about:blank', title: '', active: true }]; }, async open() { return { ctx: 'c9', tab: 't9' }; }, async switch() { return { tab: 't9' }; }, async close() { return true; }, async reset() { return { ctx: 'c9', tab: 't9', tabs: [] }; } },
    page,
    observe: {
      append(kind, entry) { calls.push(['append', kind, entry]); },
      // 编排层唯一记账入口（task-12）：真实 core 会补上 action:'conductor' 与 at/client，
      // 假实现至少要把 action 补上（否则断言会误判成"动作名不对"）
      step(entry) { calls.push(['append', 'ops', { action: 'conductor', ...entry }]); },
      async read() { return { total: 0, entries: [] }; },
      async entry() { return null; },
      async clear() { return { cleared: 0, kept: 0 }; },
    },
    config: { snapshot() { return { root: sandboxRoot, idleMs: 1000, maxTabs: 5, downloadDir: `${sandboxRoot}/d`, captureConsole: true, captureNetwork: true, viewport: { width: 800, height: 600 } }; } },
    async close() {},
  };
  return { service, calls };
}

test('conductor 多步串联：三步全成功，steps/summary/stopped 都对', async () => {
  const { service } = fakeConductorService();
  const tools = await buildToolTable(service);
  const result = await tools.find((tool) => tool.name === 'conductor').run({
    steps: [
      { action: 'open', url: 'https://a.test/' },
      { action: 'wait', selector: '#form' },
      { action: 'click', target: { by: 'css', value: '#submit' } },
    ],
  });

  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300));
  assert.equal(result.steps.length, 3);
  assert.equal(result.stopped, null, '全成功时 stopped 必须是 null');
  assert.deepEqual(result.summary, { total: 3, ok: 3, failed: 0 });
  // 取值路径变了：每步产物在 steps[i].result 里，不在顶层（这条是防「只改工具名不改路径」的）
  assert.equal(result.steps[0].result.ctx, 'c9');
  assert.equal(result.steps[1].result.ready, true);
  assert.equal(result.steps[2].result.clicked, true);
  assert.equal(result.ctx, 'c9', '最终活动上下文要带回来');
});

test('conductor 中途失败默认停下，且**已成功的步骤结果保留**', async () => {
  const { service, calls } = fakeConductorService({ failOn: 'click' });
  const tools = await buildToolTable(service);
  const result = await tools.find((tool) => tool.name === 'conductor').run({
    steps: [
      { action: 'open', url: 'https://a.test/' },
      { action: 'click', target: { by: 'css', value: '#nope' } },
      { action: 'wait', selector: '#never' },
    ],
  });

  assert.equal(result.ok, false);
  assert.equal(result.stopped, 1, '停在第 2 步（0-based）');
  assert.equal(result.steps.length, 2, '第 3 步不该执行，所以 steps 只有 2 条');
  assert.equal(result.steps[0].ok, true, '第 1 步成功的结果必须保留（部分成功可见）');
  assert.equal(result.steps[0].result.ctx, 'c9');
  assert.equal(result.steps[1].ok, false);
  assert.equal(result.steps[1].error.code, 'BROWSER_TARGET_NOT_FOUND');
  assert.equal(result.summary.failed, 1);
  assert.equal(calls.some(([name]) => name === 'wait'), false, '停止后第 3 步不应被执行');
});

test('conductor onError=continue：失败步跳过，后续步骤继续执行', async () => {
  const { service, calls } = fakeConductorService({ failOn: 'click' });
  const tools = await buildToolTable(service);
  const result = await tools.find((tool) => tool.name === 'conductor').run({
    onError: 'continue',
    steps: [
      { action: 'open', url: 'https://a.test/' },
      { action: 'click', target: { by: 'css', value: '#nope' } },
      { action: 'wait', selector: '#form' },
    ],
  });

  assert.equal(result.ok, false, '有失败步就不是全成功');
  assert.equal(result.steps.length, 3, 'continue 时三步都要有记录');
  assert.equal(result.steps[2].ok, true, '第 3 步必须仍执行且有结果');
  assert.equal(result.steps[2].result.ready, true);
  assert.equal(result.summary.failed, 1);
  assert.equal(result.summary.ok, 2);
  assert.equal(calls.some(([name]) => name === 'wait'), true, 'continue 时第 3 步要真的跑');
});

test('conductor 的 steps 接受单个对象（等价长度 1 的数组）', async () => {
  const { service } = fakeConductorService();
  const tools = await buildToolTable(service);
  const conductor = tools.find((tool) => tool.name === 'conductor');

  const single = await conductor.run({ steps: { action: 'open', url: 'https://a.test/' } });
  const arrayForm = await conductor.run({ steps: [{ action: 'open', url: 'https://a.test/' }] });

  assert.equal(single.ok, true, JSON.stringify(single).slice(0, 200));
  assert.equal(single.steps.length, 1, '单个对象应被当作长度 1 的数组');
  assert.equal(single.steps[0].action, 'open');
  // ms 是耗时，两次调用不可能相同 —— 比对时把它摘掉，只比结构（否则这条会因为计时抖动而随机红）
  const shape = (steps) => steps.map(({ ms: _ms, ...rest }) => rest);
  assert.deepEqual(shape(single.steps), shape(arrayForm.steps), '两种写法的结果结构必须一致');
  assert.deepEqual(single.summary, arrayForm.summary);
});

test('conductor 每一步都进 ops 账本且带 index', async () => {
  const { service, calls } = fakeConductorService();
  const tools = await buildToolTable(service);
  await tools.find((tool) => tool.name === 'conductor').run({
    steps: [{ action: 'open', url: 'https://a.test/' }, { action: 'wait', selector: '#form' }],
  });

  const ledger = calls.filter(([name]) => name === 'append').map(([, kind, entry]) => ({ kind, ...entry }));
  assert.equal(ledger.length, 2, `两步应各记一条，实际 ${ledger.length}`);
  assert.deepEqual(ledger.map((entry) => entry.index), [0, 1], '每条都要带 index（否则看不出是第几步出的问题）');
  assert.deepEqual(ledger.map((entry) => entry.step), ['open', 'wait']);
  assert.ok(ledger.every((entry) => entry.action === 'conductor'), '账本动作名应为 conductor');
  assert.ok(ledger.every((entry) => entry.kind === 'ops'));
});

test('conductor 顶层 ctx 是默认值，step 级 ctx/tab 可覆盖', async () => {
  const { service, calls } = fakeConductorService();
  const tools = await buildToolTable(service);
  await tools.find((tool) => tool.name === 'conductor').run({
    ctx: 'c-default',
    steps: [
      { action: 'wait', selector: '#a' },
      { action: 'wait', selector: '#b', ctx: 'c-override', tab: 't-override' },
    ],
  });

  const waits = calls.filter(([name]) => name === 'wait').map(([, ctxRef]) => ctxRef);
  assert.deepEqual(waits[0], { ctx: 'c-default' }, '第一步应吃顶层默认 ctx');
  assert.deepEqual(waits[1], { ctx: 'c-override', tab: 't-override' }, '第二步应覆盖成自己的 ctx/tab');
});

// ── 每个 MCP 客户端一个隐式默认 ctx（task-14） ──

/**
 * 同进程两个「客户端」：这是**真正会串上下文**的场景（一个进程 = 一份会话表，
 * 省略 ctx 会回落到「最近活跃上下文」，于是 B 一 open 就顶掉 A 的落脚点）。
 * 用真 service + 两个 client session + 两个 dispatcher 精确复现这个面。
 */
test('同进程两个客户端各有默认 ctx：漏传 ctx 不会串到对方上下文', { timeout: 180_000 }, async (t) => {
  if (!(await detectKernelOrSkip(t))) return;
  await retryOnTransport(async () => {
    const { createService } = await import('../../lib/core/index.js');
    const { resolveConfig } = await import('../../lib/core/config.mjs');
    const { detectKernels } = await import('../../lib/shared/detect-browser-kernel.mjs');
    const kernel = detectKernels(process.env, existsSync)[0];
    const root = makeRoot('mcp-browser-two-clients-');
    const service = await createService({
      config: resolveConfig({ root, kernel: kernel.path, port: 0, idleMs: 120_000, startTimeoutMs: 30_000 }, process.env),
    });
    const tools = await buildToolTable(service);
    const sessionA = createClientSession({ service, clientId: 'A' });
    const sessionB = createClientSession({ service, clientId: 'B' });
    const dispatcherA = createDispatcher({ tools, serverInfo: SERVER_INFO, session: sessionA });
    const dispatcherB = createDispatcher({ tools, serverInfo: SERVER_INFO, session: sessionB });
    const callToolOn = async (dispatcher, name, args = {}) => {
      const frame = await dispatcher.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      if (frame.error) throw new Error(JSON.stringify(frame.error));
      return JSON.parse(frame.result.content[0].text);
    };

    try {
      await service.daemon.ensure();

      // ① 两个客户端各调一次**不带 ctx** 的 open → 两个不同的 ctx（同一进程内 id 才有可比性）
      const openA = await callToolOn(dispatcherA, 'conductor', { steps: { action: 'open' } });
      const openB = await callToolOn(dispatcherB, 'conductor', { steps: { action: 'open' } });
      assert.equal(openA.ok, true, JSON.stringify(openA).slice(0, 200));
      assert.equal(openB.ok, true, JSON.stringify(openB).slice(0, 200));
      assert.ok(openA.ctx && openB.ctx);
      assert.notEqual(openA.ctx, openB.ctx, `两个客户端不该共用同一个默认 ctx（A=${openA.ctx}, B=${openB.ctx}）`);

      // ④ status 能查到「我的默认 ctx」
      const statusA = await callToolOn(dispatcherA, 'status', { action: 'state' });
      assert.equal(statusA.defaultCtx, openA.ctx, `A 的 status.defaultCtx 应为 ${openA.ctx}，实际 ${JSON.stringify(statusA.defaultCtx)}`);
      const statusB = await callToolOn(dispatcherB, 'status', { action: 'state' });
      assert.equal(statusB.defaultCtx, openB.ctx);

      // ② 不带 ctx 的 snapshot 落在自己的 ctx 上（B 后开的上下文不能把 A 顶掉）
      const snapA = await callToolOn(dispatcherA, 'snapshot', {});
      assert.equal(snapA.ok, true, JSON.stringify(snapA).slice(0, 200));
      assert.equal(snapA.ctx, openA.ctx, `漏传 ctx 必须落在自己的默认 ctx，实际 ${JSON.stringify(snapA.ctx)}`);
      const snapB = await callToolOn(dispatcherB, 'snapshot', {});
      assert.equal(snapB.ctx, openB.ctx);

      // ③ 显式 ctx 仍生效，且可跨客户端操作（既有能力，不能因为隐式默认而禁止）
      const crossSnap = await callToolOn(dispatcherA, 'snapshot', { ctx: openB.ctx });
      assert.equal(crossSnap.ok, true, JSON.stringify(crossSnap).slice(0, 200));
      assert.equal(crossSnap.ctx, openB.ctx, '显式 ctx 优先，返回值要回填实际生效的那个');

      // ⑤ 一个客户端会话释放（=壳退出）→ 另一个不受影响
      await sessionA.release();
      assert.equal(sessionA.defaultCtx, null, '释放后自己的默认 ctx 应清空');
      const snapB2 = await callToolOn(dispatcherB, 'snapshot', {});
      assert.equal(snapB2.ok, true);
      assert.equal(snapB2.ctx, openB.ctx, 'A 释放不该动 B 的默认 ctx');
      const statusB2 = await callToolOn(dispatcherB, 'status', { action: 'state' });
      assert.equal(statusB2.defaultCtx, openB.ctx);
    } finally {
      await sessionA.release().catch(() => {});
      await sessionB.release().catch(() => {});
      await service.daemon.stop().catch(() => {});
      await service.close().catch(() => {});
    }
  });
});

test('跨进程两个 stdio 壳：各自钉住自己的默认 ctx，互不影响', { timeout: 240_000 }, async (t) => {
  // 注：ctx id 是**进程内**标签（internal-api §2.1），两个壳可能都叫 c1——它们本来就是不同的底层上下文，
  // 所以这里比的是「各自 status.defaultCtx 与自己实际落到的一致」，不是比较两个壳的 id 字符串。
  if (!(await detectKernelOrSkip(t))) return;
  await retryOnTransport(async () => {
    const root = makeRoot('mcp-browser-default-ctx-');
    const shellA = spawnShell({ root, tag: 'A' });
    const shellB = spawnShell({ root, tag: 'B' });

    try {
      const openA = await shellStep(shellA, 'open', {});
      const openB = await shellStep(shellB, 'open', {});
      assert.equal(openA.payload.ok, true, JSON.stringify(openA.payload).slice(0, 200));
      assert.equal(openB.payload.ok, true, JSON.stringify(openB.payload).slice(0, 200));

      const statusA = await toolCall(shellA, 'status', { action: 'state' });
      const statusB = await toolCall(shellB, 'status', { action: 'state' });
      assert.equal(statusA.defaultCtx, openA.result.ctx, 'A 的默认 ctx 就是它 open 出来的那个');
      assert.equal(statusB.defaultCtx, openB.result.ctx);

      // 漏传 ctx 的调用落在自己的默认 ctx（返回值回填实际生效的 ctx）
      const snapA = await toolCall(shellA, 'snapshot', {});
      assert.equal(snapA.ctx, statusA.defaultCtx);
      const snapB = await toolCall(shellB, 'snapshot', {});
      assert.equal(snapB.ctx, statusB.defaultCtx);

      // A 退出后 B 的默认 ctx 不受影响
      const exitA = await endShell(shellA);
      assert.equal(exitA.code, 0);
      const statusB2 = await toolCall(shellB, 'status', { action: 'state' });
      assert.equal(statusB2.defaultCtx, statusB.defaultCtx, 'A 退出不该动 B 的默认 ctx');
      const snapB2 = await toolCall(shellB, 'snapshot', {});
      assert.equal(snapB2.ok, true);
      assert.equal(snapB2.ctx, statusB.defaultCtx);
    } finally {
      await endShell(shellA).catch(() => {});
      await endShell(shellB).catch(() => {});
      await stopDaemonFor(root);
    }
  });
});

// ── 传输 ──

/**
 * 起一个真子进程（MCP stdio 壳）并建立 request/response 通道。
 *
 * 为什么用真子进程：stdio 形态的坑（stdout 混日志、stdin 关了不退出、握手顺序）只有跨进程才暴露，
 * 进程内注入流测不出「bin 把日志打到 stdout」这类问题。
 *
 * root 可共享：**多个壳要连同一个守护进程时必须传同一个 root**（守护靠 root 下的状态文件被发现）。
 * idleMs 调小是为了测试结束后守护自我回收，不留 chrome 进程。
 */
function spawnShell({ root, tag = 'shell', port = '0', idleMs = '8000' } = {}) {
  const shellRoot = root ?? makeRoot('mcp-browser-shell-');
  const child = spawn(process.execPath, [BIN], {
    stdio: ['pipe', 'pipe', 'pipe'],
    // 独立 root + port=0：默认配置会落到 9333 与共享状态目录，并行跑 spec 时会跟别的用例（或本机残留 daemon）抢端口，
    // 表现为与实现无关的假失败。
    env: { ...process.env, MCP_BROWSER_ROOT: shellRoot, MCP_BROWSER_PORT: port, MCP_BROWSER_IDLE_MS: idleMs },
  });
  const state = { tag, root: shellRoot, frames: [], stderr: '', buffer: '', nextId: 1, waiters: new Map() };

  child.stdout.on('data', (chunk) => {
    state.buffer += chunk.toString('utf8');
    let index = state.buffer.indexOf('\n');
    while (index !== -1) {
      const line = state.buffer.slice(0, index).trim();
      state.buffer = state.buffer.slice(index + 1);
      index = state.buffer.indexOf('\n');
      // 非 JSON 行直接抛：这一条就是「stdout 混进日志」的判据。
      if (!line) continue;
      const frame = JSON.parse(line);
      const waiter = frame.id === undefined ? undefined : state.waiters.get(frame.id);
      if (waiter) {
        state.waiters.delete(frame.id);
        waiter(frame);
      } else {
        state.frames.push(frame);
      }
    }
  });
  child.stderr.on('data', (chunk) => { state.stderr += chunk.toString('utf8'); });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, state, exited };
}

/** 发一条 JSON-RPC 请求并按 id 等回应（超时抛错，避免测试静默挂死）。 */
function request(shell, method, params = {}, timeoutMs = 90000) {
  const id = shell.state.nextId;
  shell.state.nextId += 1;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      shell.state.waiters.delete(id);
      reject(new Error(`${shell.state.tag} 调用 ${method} 超时（${timeoutMs}ms）`));
    }, timeoutMs);
    shell.state.waiters.set(id, (frame) => {
      clearTimeout(timer);
      resolve(frame);
    });
    shell.child.stdin.write(encodeFrame({ jsonrpc: '2.0', id, method, params }));
  });
}

/** 调工具并解开 text/JSON 包装；失败帧整理成与工具返回体一致的形状，测试里可统一断言。 */
async function toolCall(shell, name, args = {}) {
  const frame = await request(shell, 'tools/call', { name, arguments: args });
  if (frame.error) throw new Error(`${shell.state.tag} 协议错误：${JSON.stringify(frame.error)}`);
  const text = frame.result.content[0].text;
  if (frame.result.isError) {
    // MCP 失败帧的正文是 { code, message, hint }（契约 §4.2），不是 { ok:false, error }。
    const failure = JSON.parse(text);
    return { ok: false, error: { code: failure.code, message: failure.message, hint: failure.hint } };
  }
  return JSON.parse(text);
}

/** 关掉壳并等它真的退出（用退出事件而不是 sleep）。 */
async function endShell(shell) {
  shell.child.stdin.end();
  return shell.exited;
}

/**
 * 用项目自带的 `browsersvc stop` 停掉这个 root 的守护进程。
 * 为什么不用 kill：stop 会走优雅关闭（写状态、收 chrome 子进程）；直接 kill 会留下 chrome 孤儿与脏状态文件。
 * 为什么测试要主动停：守护按 idleMs（8s）自回收，测试不等它——否则每次跑测试都在机器上挂几秒 chrome。
 */
function stopDaemonFor(root) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BROWSERSVC, 'stop', `--root=${root}`], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { output += chunk.toString('utf8'); });
    child.once('exit', () => resolve(output));
  });
}

/**
 * 等 connections 收敛到期望值。
 * 为什么必须轮询：连接数由守护进程的空闲定时器同步进状态文件（间隔约 0.5–1s），
 * 刚操作完读到的往往是上一拍的值——固定 sleep 是撞运气，轮询到收敛才是稳定判据。
 */
async function waitForConnections(shell, expected, timeoutMs = 20000) {
  const seen = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await toolCall(shell, 'status', { action: 'state' });
    const current = status?.daemon?.connections ?? null;
    seen.push(current);
    if (current === expected) return current;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`connections 未在 ${timeoutMs}ms 内收敛到 ${expected}，采样：${seen.join(',')}`);
}

/** 在壳里跑**单个** conductor 步骤，取出那一步的产物（返回路径是 steps[0].result，不是顶层）。 */
async function shellStep(shell, action, args = {}) {
  const payload = await toolCall(shell, 'conductor', { steps: { action, ...args } });
  const step = payload?.steps?.[0] ?? null;
  return { payload, step, result: step?.result ?? null };
}

/**
 * 内核缺失 ⇒ 应 skip 并写明原因；**其它失败一律照抛**。
 * 特别注意：`BROWSER_DAEMON_DOWN` 不算 skip 理由——守护起不来可能是真 bug（例如刚连上就被空闲自杀、
 * 或 CDP 端点不可达），把它 skip 掉等于把真问题藏起来。只有「本机根本没有内核」才是环境问题。
 */
function kernelUnavailableReason(payload) {
  if (!payload || payload.ok !== false) return null;
  const code = payload.error?.code ?? '';
  const message = payload.error?.message ?? '';
  if (/KERNEL_MISSING|未找到浏览器内核/.test(`${code} ${message}`)) {
    return `无可用浏览器内核（${message}）——按 L3 配方设置 MCP_BROWSER_CHROME / LD_LIBRARY_PATH / FONTCONFIG_FILE 后重跑`;
  }
  return null;
}

/**
 * 先做一次廉价的内核探测：探测不到就直接 skip，不必等守护进程的 25s 启动超时。
 * 探测到但起不来（例如缺系统库）走真正的失败路径——那是环境问题，不该被 skip 掩盖成"通过"。
 */
async function detectKernelOrSkip(t) {
  const { detectKernels } = await import('../../lib/shared/detect-browser-kernel.mjs');
  const found = detectKernels(process.env, (candidate) => existsSync(candidate));
  if (!Array.isArray(found) || found.length === 0) {
    t.skip('本机未探测到浏览器内核（设 MCP_BROWSER_CHROME 或按 L3 配方配置后重跑）');
    return false;
  }
  return true;
}


/**
 * 并行跑多个 L3 spec 时的自保：几套 chrome 抢内存可能把守护带崩，
 * 表现为 BROWSER_DAEMON_DOWN / browser has been closed。这类**传输层**错误重跑一次整个场景
 * （每次重跑都用新的壳，等价于"环境恢复后重试"），**断言失败一律照抛**，不吃真 bug。
 */
const SHELL_TRANSPORT_ERROR = /BROWSER_DAEMON_DOWN|browser has been closed|Target page, context or browser|无法从守护进程获取 CDP 端点|守护进程未就绪/i;

async function retryOnTransport(work, attempts = 2) {
  try {
    return await work();
  } catch (error) {
    if (attempts > 1 && SHELL_TRANSPORT_ERROR.test(`${error?.code ?? ''} ${error?.message ?? ''}`)) {
      return retryOnTransport(work, attempts - 1);
    }
    throw error;
  }
}


/**
 * 本地 http origin：cookie 必须挂在真实 http origin 上才写得进（about:blank 是 opaque origin，写不进）。
 * 回环 + 随机端口，不碰外网。
 */
async function startLocalOrigin() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset="utf-8"><title>shell-isolation</title><p>ok</p>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/`, close: () => new Promise((resolve) => server.close(() => resolve())) };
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
  const { child, state } = spawnShell();
  try {
    child.stdin.write(encodeFrame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'spec', version: '0' } } }));
    child.stdin.write(encodeFrame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    child.stdin.write(encodeFrame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));

    await waitFor(() => state.frames.length >= 2, 20000, '两帧响应');
    const initialize = state.frames.find((frame) => frame.id === 1);
    const list = state.frames.find((frame) => frame.id === 2);

    assert.equal(initialize.result.serverInfo.name, 'browser-conductor', '握手回 serverInfo（产品名）');
    assert.equal(initialize.result.protocolVersion, '2024-11-05', '握手回协议版本');
    assert.equal(list.result.tools.length, 7, 'tools/list 应回 7 个工具');
  } finally {
    child.stdin.end();
    child.kill();
  }
});

test('stdio 传输：客户端关闭 stdin 后子进程自行退出，不留孤儿', async () => {
  const { child } = spawnShell();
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

test('两个 MCP 壳同时连着同一守护进程时，各自上下文与 cookie 互不干扰', { timeout: 180_000 }, async (t) => {
  // 跨进程断言：起两个独立的 stdio 壳，共享同一个 MCP_BROWSER_ROOT ⇒ 连同一个守护进程。
  // 为什么必须两个进程：同一个壳内开两个 ctx 只能证明「上下文隔离」，证明不了「壳间隔离」——
  // 后者要验的是「两个客户端各自连同一个守护时，不会共用 cookie 罐」。
  if (!(await detectKernelOrSkip(t))) return;
  await retryOnTransport(async () => {
    const root = makeRoot('mcp-browser-two-shells-');
    const shellA = spawnShell({ root, tag: 'A' });
    const shellB = spawnShell({ root, tag: 'B' });
    const origin = await startLocalOrigin();

    try {
      // ── 壳 A：开自己的上下文并写 cookie ──
      const openedA = await shellStep(shellA, 'open', { url: origin.url });
      assert.equal(openedA.payload.ok, true, `壳 A 开页面失败：${JSON.stringify(openedA.payload)}`);
      const writtenA = await shellStep(shellA, 'eval', { script: "document.cookie = 'sid=a-secret; path=/'" });
      assert.equal(writtenA.payload.ok, true, `壳 A 写 cookie 失败：${JSON.stringify(writtenA.payload)}`);
      const readA = await shellStep(shellA, 'eval', { script: 'document.cookie' });
      assert.match(String(readA.result?.value ?? ''), /sid=a-secret/, `壳 A 自己应能读到：${JSON.stringify(readA.result?.value)}`);

      // ── 壳 B：开自己的上下文，读不到 A 的 cookie ──
      const openedB = await shellStep(shellB, 'open', { url: origin.url });
      assert.equal(openedB.payload.ok, true, `壳 B 开页面失败：${JSON.stringify(openedB.payload)}`);
      const readB = await shellStep(shellB, 'eval', { script: 'document.cookie' });
      assert.equal(String(readB.result?.value ?? ''), '', `壳 B 不该看到壳 A 的 cookie，实际：${JSON.stringify(readB.result?.value)}`);

      // ── 反向：B 写自己的，A 仍只见自己的 ──
      const writtenB = await shellStep(shellB, 'eval', { script: "document.cookie = 'sid=b-secret; path=/'" });
      assert.equal(writtenB.payload.ok, true, `壳 B 写 cookie 失败：${JSON.stringify(writtenB.payload)}`);
      const readB2 = await shellStep(shellB, 'eval', { script: 'document.cookie' });
      assert.match(String(readB2.result?.value ?? ''), /sid=b-secret/, '壳 B 应读到自己的 cookie');
      const readA2 = await shellStep(shellA, 'eval', { script: 'document.cookie' });
      assert.match(String(readA2.result?.value ?? ''), /sid=a-secret/, `壳 A 仍应看到自己的 cookie：${JSON.stringify(readA2.result?.value)}`);
      assert.ok(!String(readA2.result?.value ?? '').includes('b-secret'), `壳 A 不该看到壳 B 的 cookie：${JSON.stringify(readA2.result?.value)}`);

      // ── 连接计数：两个壳各占一条 = 2（最终一致，必须轮询）──
      await waitForConnections(shellA, 2, 40_000);
      await waitForConnections(shellB, 2, 40_000);
      const both = await toolCall(shellB, 'status', { action: 'state' });
      assert.equal(both.daemon.connections, 2, '两个壳各持一条 CDP 连接，应为 2');

      // ── 关掉 A，B 看到的计数回落到 1 ──
      const exitA = await endShell(shellA);
      assert.equal(exitA.code, 0, `壳 A 应正常退出，实际 ${JSON.stringify(exitA)}`);
      const after = await waitForConnections(shellB, 1, 40_000);
      assert.equal(after, 1, '关掉一个壳后连接计数必须回落到 1（不残留）');
    } finally {
      await endShell(shellA).catch(() => {});
      await endShell(shellB).catch(() => {});
      await stopDaemonFor(root);
      await origin.close();
    }
  });
});
test('status 的 connections 计数能反映两个壳各自的连接数', async (t) => {
  if (!(await detectKernelOrSkip(t))) return;
  await retryOnTransport(async () => {
  // 两个壳必须共用同一个 root 才会连到同一个守护进程（守护靠 root 下的状态文件被发现）。
  const root = makeRoot('mcp-browser-conn2-');
  const shellA = spawnShell({ root, tag: 'A' });
  const shellB = spawnShell({ root, tag: 'B' });

  try {
    const openedA = await shellStep(shellA, 'open', {});
    const unavailable = kernelUnavailableReason(openedA.payload);
    if (unavailable) {
      t.skip(unavailable);
      return;
    }
    assert.equal(openedA.payload.ok, true, `A 开上下文失败：${JSON.stringify(openedA.payload)}`);
    // 只开会话未必建立 CDP 连接；真驱动一次（refresh）才会连上代理。
    await shellStep(shellA, 'navigate', { action: 'refresh' });

    const openedB = await shellStep(shellB, 'open', {});
    assert.equal(openedB.payload.ok, true, `B 开上下文失败：${JSON.stringify(openedB.payload)}`);
    await shellStep(shellB, 'navigate', { action: 'refresh' });

    const connections = await waitForConnections(shellA, 2, 40_000);
    assert.equal(connections, 2, '两个壳各持有一个 CDP 连接，计数应为 2');
  } finally {
    await endShell(shellA);
    await endShell(shellB);
    await stopDaemonFor(root);
  }
  });
});

test('MCP 壳退出后守护进程的 connections 计数回落（不残留计数导致永不空闲回收）', async (t) => {
  if (!(await detectKernelOrSkip(t))) return;
  await retryOnTransport(async () => {
  const root = makeRoot('mcp-browser-conn0-');
  const solo = spawnShell({ root, tag: 'solo' });

  try {
    const opened = await shellStep(solo, 'open', {});
    const unavailable = kernelUnavailableReason(opened.payload);
    if (unavailable) {
      t.skip(unavailable);
      return;
    }
    assert.equal(opened.payload.ok, true, `开上下文失败：${JSON.stringify(opened.payload)}`);
    await shellStep(solo, 'navigate', { action: 'refresh' });
    // 先确认一个壳时确实有 1 个连接，否则「回落到 0」这条就没意义。
    assert.equal(await waitForConnections(solo, 1), 1, '单壳时应为 1 个连接');
  } finally {
    await endShell(solo);
    await stopDaemonFor(root);
  }

  // 壳已真退出：用一个新壳读状态（status 只读状态文件，不建立 CDP 连接，所以不会把自己算进去）。
  const probe = spawnShell({ root, tag: 'probe' });
  try {
    const after = await waitForConnections(probe, 0, 40_000);
    assert.equal(after, 0, '壳退出后连接计数必须回落（否则守护永远不空闲回收）');
  } finally {
    await endShell(probe);
  }
  });
});

// ── 省往返 / 省 token 的三条改进（task-13） ────────────────────────────────
//
// 判据不是"能跑通"，而是「真的只多调一次」与「省略参数时逐字节不变」。

/** 带计数的假能力层：用来证明 open{elements:true} 没有额外多抓 snapshot。 */
function countingService({ nodes = 3 } = {}) {
  const service = fakeService();
  const calls = { snapshot: 0, a11y: 0, read: 0 };
  service.page.snapshot = async () => {
    calls.snapshot += 1;
    return {
      url: 'https://a.test/',
      title: 'A',
      elements: Array.from({ length: nodes }, (_unused, index) => ({
        ref: index + 1,
        kind: index === 0 ? 'button' : 'link',
        label: `项目${index + 1}`,
        selector: `#item-${index + 1}`,
        x: 10 * index,
        y: 20 + index,
      })),
      truncated: false,
    };
  };
  service.page.a11y = async () => {
    calls.a11y += 1;
    return {
      count: nodes,
      nodes: Array.from({ length: nodes }, (_unused, index) => ({
        ref: index + 1,
        role: index === 0 ? 'button' : 'link',
        name: `项目${index + 1}`,
        value: null,
        states: index === 0 ? ['expanded'] : [],
        depth: 1,
        x: 100 + index,
        y: 200 + index,
      })),
      truncated: false,
    };
  };
  service.page.read = async () => {
    calls.read += 1;
    return { content: '正文内容', truncated: false };
  };
  return { service, calls };
}

test('read 的工具描述把 extract 说清楚（抓列表别写 eval）', async () => {
  const table = await buildToolTable(fakeService());
  const readTool = table.find((tool) => tool.name === 'read');
  assert.ok(readTool, '应有 read 工具');
  const description = String(readTool.description ?? '');
  assert.match(description, /extract/, '描述里必须出现 extract');
  assert.match(description, /抓列表|列表/, `描述应写明"抓列表用它"，实际：${description.slice(0, 200)}`);
  assert.match(description, /eval/, `描述应提醒"别写 eval"，实际：${description.slice(0, 200)}`);
  assert.match(description, /container|容器/, '描述要保留"selector 是容器"的提醒');
  assert.match(description, /@href|@attr|@属性/, '描述要说明 @属性 取属性');
});

test('open{elements:true} 内联可交互元素，且只调用一次 snapshot', async () => {
  const { service, calls } = countingService({ nodes: 3 });
  const table = await buildToolTable(service);
  const openTool = table.find((tool) => tool.name === 'conductor');
  // open 现在是 conductor 的步骤动作：走 steps=open 调用
  const response = await openTool.run({ steps: [{ action: 'open', url: 'https://a.test/', elements: true }] });
  assert.equal(response.ok, true, JSON.stringify(response).slice(0, 300));

  const stepResult = response.steps[0].result;
  assert.ok(Array.isArray(stepResult.brief?.elements), `brief.elements 应是数组：${JSON.stringify(stepResult).slice(0, 300)}`);
  assert.ok(stepResult.brief.elements.length > 0, 'elements 不应为空');
  const first = stepResult.brief.elements[0];
  for (const key of ['ref', 'label', 'x', 'y']) {
    assert.ok(key in first, `首项缺 ${key}：${JSON.stringify(first)}`);
  }
  assert.equal(calls.snapshot, 1, `elements:true 只能抓一次 snapshot，实际 ${calls.snapshot} 次`);
});

test('open 省略 elements 时返回值不含 elements（向后兼容）', async () => {
  const { service } = countingService();
  const table = await buildToolTable(service);
  const openTool = table.find((tool) => tool.name === 'conductor');

  const withoutBrief = await openTool.run({ steps: [{ action: 'open', url: 'https://a.test/' }] });
  assert.equal(withoutBrief.ok, true);
  const plain = withoutBrief.steps[0].result;
  assert.equal(plain.brief, undefined, `省略 brief/elements 时不该有 brief：${JSON.stringify(plain)}`);

  const withBrief = await openTool.run({ steps: [{ action: 'open', url: 'https://a.test/', brief: true }] });
  const brief = withBrief.steps[0].result.brief;
  assert.ok(brief, 'brief:true 应有 brief');
  assert.equal(brief.elements, undefined, `brief 里不该出现 elements（未要求时）：${JSON.stringify(brief)}`);
  assert.deepEqual(Object.keys(brief).sort(), ['headings', 'interactiveCount', 'textPreview', 'truncated'], `brief 字段集应不变：${JSON.stringify(Object.keys(brief))}`);
});

test("a11y{format:'line'} 返回紧凑行式，每行格式固定", async () => {
  const { service } = countingService({ nodes: 3 });
  const table = await buildToolTable(service);
  const a11yTool = table.find((tool) => tool.name === 'a11y');
  const response = await a11yTool.run({ format: 'line' });
  assert.equal(response.ok, true, JSON.stringify(response).slice(0, 300));
  assert.ok(Array.isArray(response.lines), `lines 应是数组：${JSON.stringify(response).slice(0, 200)}`);
  assert.equal(response.lines.length, 3);
  for (const line of response.lines) {
    assert.match(line, /^\[\d+\] \w+: .+ \(\d+,\d+\)( \[.*\])?$/, `行格式不符：${line}`);
  }
  assert.ok(response.lines[0].includes('[expanded]'), `有 states 时应追加：${response.lines[0]}`);
});

test("a11y 省略 format 时仍返回 nodes（逐字节兼容）", async () => {
  const { service } = countingService({ nodes: 2 });
  const table = await buildToolTable(service);
  const a11yTool = table.find((tool) => tool.name === 'a11y');
  const implicit = await a11yTool.run({});
  const explicit = await a11yTool.run({ format: 'json' });
  assert.ok(Array.isArray(implicit.nodes), '默认应返回 nodes');
  assert.equal(implicit.nodes.length, 2);
  assert.equal(JSON.stringify(implicit), JSON.stringify(explicit), '省略 format 与 format:json 必须逐字节一致');
  assert.equal(implicit.lines, undefined, '默认格式不该出现 lines');
});

test('同一页面 line 行数 === json 的 nodes.length', async () => {
  const { service } = countingService({ nodes: 5 });
  const table = await buildToolTable(service);
  const a11yTool = table.find((tool) => tool.name === 'a11y');
  const line = await a11yTool.run({ format: 'line' });
  const json = await a11yTool.run({ format: 'json' });
  assert.equal(line.lines.length, json.nodes.length, `行数与节点数必须一致：${line.lines.length} vs ${json.nodes.length}`);
  assert.equal(line.count, json.count);
});
