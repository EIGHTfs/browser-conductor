/**
 * 规格：DSH 命令壳（`browser_conductor__*` 直接注册进 DSH 工具面）
 *
 * 两种协议面、同一套能力：
 *   MCP 面   mcp__browser_conductor__<裸名>   ← 走 mcp-client（stdio）
 *   DSH 面   browser_conductor__<裸名>         ← 本 spec 覆盖：直接注册进 DSH 的 tools 服务
 *
 * 判据里的两条最容易做错：
 *   · `parameters` 必须与 MCP 面**同源**（两处各写一份 schema 就会漂移）；
 *   · `apply` 返回的 disposer 必须把 7 个工具**全部**注销（否则热重载后同名重注册被拒）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildToolTable } from '../../lib/index.js';
import { apply, TOOL_PREFIX } from '../../lib/dsh/index.mjs';

const BARE_NAMES = ['conductor', 'status', 'snapshot', 'a11y', 'read', 'observe', 'auth'];

/**
 * 假能力层用的沙箱目录：**从 mkdtempSync 派生**，不写死任何绝对路径
 * （写死的路径换机就失效，而且审计按文本形态判定会一直报）。用完在 after 里删掉。
 */
const SANDBOX = mkdtempSync(join(tmpdir(), 'mcpb-dsh-'));
after(() => rmSync(SANDBOX, { recursive: true, force: true }));

/**
 * 假 ctx：只实现 `tools.register`（记录定义、返回注销函数）与 logger。
 * 这样不需要真宿主就能验「注册了什么、注销得干不干净」。
 */
function fakeCtx() {
  const registered = new Map();
  const logs = [];
  return {
    logger: { info: (message) => logs.push(String(message)), warn: (message) => logs.push(String(message)) },
    tools: {
      register(definition) {
        assert.ok(!registered.has(definition.name), `同名重复注册：${definition.name}`);
        registered.set(definition.name, definition);
        return () => registered.delete(definition.name);
      },
    },
    registered,
    logs,
  };
}

/**
 * 假能力层：只实现被断言真正会碰到的几个方法。
 * 用于证明「注册进来的 execute 真的把 args 传到了 service」，而不是只注册了个空壳。
 */
function fakeService() {
  const calls = [];
  return {
    calls,
    daemon: { async status() { return { running: true, pid: 1, token: 't', idleMs: 1000, maxTabs: 5, connections: 0, restartCount: 0, lastRestartAt: null, lastRestartReason: null }; } },
    sessions: {
      async open() { calls.push(['sessions.open']); return { ctx: 'c1' }; },
      async close() { calls.push(['sessions.close']); return { ctx: 'c1', closed: true }; },
      async list() { return [{ ctx: 'c1', tabs: 1, active: 't1' }]; },
      async get() { return { ctx: 'c1', tabs: [], active: null }; },
      async setViewport() { calls.push(['sessions.setViewport']); return { viewport: { width: 800, height: 600 }, requested: { width: 800, height: 600 }, clamped: false, dpr: 1, screen: { width: 800, height: 600 } }; },
    },
    tabs: { async list() { return [{ tab: 't1', url: 'about:blank', title: '', active: true }]; }, async open() { return { ctx: 'c1', tab: 't2' }; }, async switch() { return { ctx: 'c1', tab: 't1' }; }, async close() { return { ctx: 'c1', closed: true }; }, async reset() { return { ctx: 'c1', tabs: 1 }; } },
    page: {
      async navigate(_ref, params) { calls.push(['page.navigate', params.url]); return { action: 'goto', url: params.url ?? '', title: 'T' }; },
      async snapshot() { calls.push(['page.snapshot']); return { url: 'https://a.test/', title: 'A', elements: [], truncated: false }; },
      async a11y() { return { count: 0, nodes: [], truncated: false }; },
      async read() { return { content: 'x', truncated: false }; },
      async click() { return { clicked: true }; },
      async type() { return { typed: 1 }; },
      async setValue() { return { method: 'input', value: 'v' }; },
      async evaluate() { return { value: 1 }; },
      async wait() { return { ready: true }; },
      async challenge() { return { blocked: false }; },
      async input() { return { dispatched: 'move' }; },
      async screenshot() { return { format: 'png', mimeType: 'image/png', width: 1, height: 1, data: 'x' }; },
      async download() { return { path: join(SANDBOX, 'download.bin'), bytes: 1 }; },
      async setViewport() { return { viewport: { width: 800, height: 600 }, requested: { width: 800, height: 600 }, clamped: false, dpr: 1, screen: { width: 800, height: 600 } }; },
    },
    observe: { append() {}, read() { return { total: 0, entries: [] }; }, entry() { return null; }, clear() { return { cleared: 0, kept: 0 }; }, step() {} },
    auth: { async exportCookies() { return { count: 0 }; }, async importCookies() { return { count: 0 }; } },
    history: { async list() { return []; } },
    conductor: { async run(steps) { calls.push(['conductor.run', steps]); return { ok: true, steps: [], stopped: null, summary: { total: 0, ok: 0, failed: 0 }, ctx: 'c1' }; } },
    config: { snapshot() { return { root: SANDBOX, port: 1, idleMs: 1000, maxTabs: 5, downloadDir: join(SANDBOX, 'downloads'), captureConsole: true, captureNetwork: true, viewport: { width: 800, height: 600 } }; } },
    async close() { calls.push(['service.close']); },
  };
}

test('apply 注册出恰好 7 个工具，名字都带 browser_conductor__ 前缀', async () => {
  const ctx = fakeCtx();
  const dispose = await apply(ctx, { service: fakeService() });
  try {
    assert.equal(ctx.registered.size, 7, `应注册 7 个，实际 ${ctx.registered.size}：${[...ctx.registered.keys()].join(', ')}`);
    assert.equal(TOOL_PREFIX, 'browser_conductor__');
    for (const name of ctx.registered.keys()) {
      assert.match(name, /^browser_conductor__(conductor|status|snapshot|a11y|read|observe|auth)$/, `名字不合规：${name}`);
    }
    assert.deepEqual([...ctx.registered.keys()].sort(), BARE_NAMES.map((bare) => `${TOOL_PREFIX}${bare}`).sort());
  } finally {
    if (typeof dispose === 'function') await dispose();
  }
});

test('parameters 与 MCP 面同源（deepEqual 比对，防两处各写一份）', async () => {
  const mcpTable = await buildToolTable(fakeService(), {});
  const ctx = fakeCtx();
  const dispose = await apply(ctx, { service: fakeService() });
  try {
    for (const tool of mcpTable) {
      const registered = ctx.registered.get(`${TOOL_PREFIX}${tool.name}`);
      assert.ok(registered, `DSH 面缺工具：${tool.name}`);
      assert.deepEqual(registered.parameters, tool.parameters, `${tool.name} 的 parameters 与 MCP 面不一致`);
      assert.equal(registered.description, tool.description, `${tool.name} 的 description 与 MCP 面不一致`);
    }
  } finally {
    if (typeof dispose === 'function') await dispose();
  }
});

test('注册的 execute 能真调通（args → service 方法）', async () => {
  const service = fakeService();
  const ctx = fakeCtx();
  const dispose = await apply(ctx, { service });
  try {
    const conductor = ctx.registered.get(`${TOOL_PREFIX}conductor`);
    assert.equal(typeof conductor.execute, 'function', 'ToolDefinition 必须有 execute');
    assert.ok(conductor.output && typeof conductor.output.render === 'function', 'ToolDefinition 必须带 output.render');

    const result = await conductor.execute({
      steps: [{ action: 'open' }, { action: 'navigate', url: 'https://a.test/x' }],
    }, {});
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300));
    // 编排层的实现是逐 step 调能力层（不是调 service.conductor.run），所以断言"args 真到达了 service"：
    // 第一步 open → sessions.open；第二步 navigate → page.navigate(url 原样传下去)
    assert.ok(service.calls.some(([method]) => method === 'sessions.open'), `open 步应调到 sessions.open：${JSON.stringify(service.calls)}`);
    const navigated = service.calls.find(([method]) => method === 'page.navigate');
    assert.ok(navigated, `navigate 步应调到 page.navigate：${JSON.stringify(service.calls)}`);
    assert.equal(navigated[1], 'https://a.test/x', `args.url 应原样传到能力层，实际 ${navigated[1]}`);

    // output.render 要把结果变成 content blocks（DSH 侧靠它渲染工具行）
    const blocks = conductor.output.render({}, result);
    assert.ok(Array.isArray(blocks) && blocks.length > 0, 'render 应返回 ContentBlock 数组');
    assert.equal(blocks[0].type, 'text');
    assert.ok(String(blocks[0].text).includes('"ok"'), `文本里应是 JSON 结果：${String(blocks[0].text).slice(0, 80)}`);
  } finally {
    if (typeof dispose === 'function') await dispose();
  }
});

test('disposer 调用后 7 个工具全部注销', async () => {
  const ctx = fakeCtx();
  const dispose = await apply(ctx, { service: fakeService() });
  assert.equal(ctx.registered.size, 7);
  assert.equal(typeof dispose, 'function', 'apply 必须返回 disposer');
  await dispose();
  assert.equal(ctx.registered.size, 0, `disposer 后应全部注销，仍剩：${[...ctx.registered.keys()].join(', ')}`);
});

test('tools 服务不可用时如实报错（不静默假装注册成功）', async () => {
  const broken = { logger: { info() {}, warn() {} } };
  await assert.rejects(() => apply(broken, { service: fakeService() }), /tools/);
});

test('同一份参数定义只存在一处（包内不存在第二份 schema 常量）', async () => {
  // 从入口导出的表与 DSH 壳注册的 parameters 逐个 deepEqual 已经覆盖；这里再钉住"数量一致"，
  // 避免将来 DSH 壳自己维护一个子集把工具漏掉。
  const mcpTable = await buildToolTable(fakeService(), {});
  const ctx = fakeCtx();
  const dispose = await apply(ctx, { service: fakeService() });
  try {
    assert.equal(ctx.registered.size, mcpTable.length, `DSH 面工具数应与 MCP 面一致：${ctx.registered.size} vs ${mcpTable.length}`);
  } finally {
    if (typeof dispose === 'function') await dispose();
  }
});

// ── bundle 形态（可 `dsh plugin add`）：补丁声明、文件清单、patch 方言 ──────────

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const packageJson = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'));

test('package.json 声明了 bundle patch，且 files 里带上了那个文件', () => {
  assert.equal(packageJson.dsh?.bundle?.patch, './cordis.patch.yml', 'dsh.bundle.patch 应指向 ./cordis.patch.yml');
  assert.ok(Array.isArray(packageJson.files), 'files 必须是数组');
  assert.ok(packageJson.files.includes('cordis.patch.yml'), `files 必须包含 cordis.patch.yml（否则装上了但 patch 缺失），实际：${JSON.stringify(packageJson.files)}`);
  // docs 不进包（仓库文档不随包分发）——别在补 files 时把它加回来
  assert.ok(!packageJson.files.includes('docs'), `docs 不该进包，实际：${JSON.stringify(packageJson.files)}`);
});

test('dsh.bundle.patch 指向的文件真实存在', () => {
  const patchPath = join(PACKAGE_ROOT, packageJson.dsh.bundle.patch.replace(/^\.\//, ''));
  assert.ok(existsSync(patchPath), `patch 文件不存在：${patchPath}`);
});

test("patch 采用顶层 `- insert:` 新建 loader 行（不是覆盖已有行）", () => {
  const patchPath = join(PACKAGE_ROOT, 'cordis.patch.yml');
  const text = readFileSync(patchPath, 'utf8');
  const meaningful = text.split('\n').filter((line) => line.trim().length > 0 && !line.trim().startsWith('#'));
  assert.ok(meaningful[0].startsWith('- insert:'), `patch 顶层必须以 - insert: 开头（否则市场会报 patch target not found），实际首行：${meaningful[0]}`);
  assert.match(text, /name:\s*browser-conductor\/dsh/, 'name 必须指向本包的 DSH 入口（main 是库入口，不是 cordis 插件）');
  // id 必须与"把本包接到 MCP 客户端"的那条 loader 行区分开（那条历史上占用 browser-conductor）
  assert.match(text, /id:\s*browser-conductor-dsh/, 'patch 行的 id 必须是 browser-conductor-dsh（不能与 MCP 客户端那条重名）');
  assert.doesNotMatch(text, /id:\s*browser-conductor\s*$/m, 'id 不能是裸 browser-conductor（会与 MCP 客户端行重名）');
  // 反例：顶层裸 `- id:` 属于"覆盖已有行"，基座没有该 id 时会失败
  assert.doesNotMatch(meaningful[0], /^- id:/, '顶层不能是裸 - id:（那是覆盖已有行）');
});

// ── 日志：装上了必须留痕（否则"装了没生效"与"没装"在日志上一样） ──────────────

test('apply 注册成功后日志里能看出「几个、哪几个」', async () => {
  const ctx = fakeCtx();
  const dispose = await apply(ctx, { service: fakeService() });
  try {
    const joined = ctx.logs.join('\n');
    assert.match(joined, /\[browser-conductor\]/, `日志应带插件前缀，实际：${joined}`);
    assert.match(joined, /7 个工具/, `日志必须写明注册了几个，实际：${joined}`);
    for (const bare of BARE_NAMES) {
      assert.ok(joined.includes(bare), `日志必须列出工具名（缺 ${bare}），实际：${joined}`);
    }
    // 至少出现一个「前缀+裸名」的全名（清单里首个给全名，其余用 __<裸名> 简写；顺序不固定）
    assert.match(joined, new RegExp(`${TOOL_PREFIX}[a-z]+`), `清单里应有至少一个全名，实际：${joined}`);
    assert.ok(ctx.logs.every((line) => !line.startsWith('[object')), '日志内容必须是可读字符串');
  } finally {
    await dispose();
  }
});

test('注册失败时日志说明原因（不是静默无输出）', async () => {
  const ctx = { logger: { info: (m) => ctx.logs.push(String(m)), warn: (m) => ctx.logs.push(String(m)) }, logs: [] };
  await assert.rejects(() => apply(ctx, { service: fakeService() }), /tools/);
  const joined = ctx.logs.join('\n');
  assert.match(joined, /注册失败/, `失败必须留一行日志，实际：${joined}`);
  assert.match(joined, /ctx\.tools/, `要写清为什么没注册，实际：${joined}`);
});

test('disposer 调用后日志里有卸载痕迹', async () => {
  const ctx = fakeCtx();
  const dispose = await apply(ctx, { service: fakeService() });
  await dispose();
  const joined = ctx.logs.join('\n');
  assert.match(joined, /卸载/, `卸载必须留痕（验证清理时靠它），实际：${joined}`);
  assert.match(joined, /7 个工具/, `卸载日志应带数量，实际：${joined}`);
});
