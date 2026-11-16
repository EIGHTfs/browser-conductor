/**
 * 规格：conductor.run() —— 多步编排（core 侧，工具层 `conductor` 的实现基础）
 *
 * 为什么单独成一个 spec：编排层不是"又一个能力"，它的正确性在于
 * 「按顺序执行、每步独立计时与记账、失败按策略停机或继续、已完成步骤必须一起返回」。
 * 这些判据与单步能力无关，混在 page.spec 里会看不清。
 *
 * L3：编排的对象是真实页面能力，必须有内核才真跑；无内核时 skip 并写明原因。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { detectKernels } from '../../lib/shared/detect-browser-kernel.mjs';

const L3_KERNEL = detectKernels(process.env, existsSync)[0] ?? null;
const L3_PLAYWRIGHT = await (async () => {
  for (const name of ['playwright-core', 'playwright']) {
    try {
      await import(name);
      return true;
    } catch {
      /* 试下一个 */
    }
  }
  return false;
})();
const L3_SKIP = !L3_KERNEL
  ? '本机没有可用内核：设 MCP_BROWSER_CHROME（或 MCP_BROWSER_WRAPPER）指向 chrome-headless-shell'
  : (!L3_PLAYWRIGHT ? 'driver 不可加载：未安装 playwright-core/playwright' : false);

/** 本地静态页：一个按钮 + 一个输入框，够编排用例用（不依赖外网）。 */
function startOrigin() {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>conductor${request.url}</title><h1>标题</h1><button id="b">按钮</button><input id="i" placeholder="input">`);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }));
  });
}

const SHARED = { service: null, origin: null, root: null, server: null, starting: null };

/** 懒启动共享实例：第一条用例触发时才拉内核（避免无谓地占资源）。 */
async function ensureService() {
  if (SHARED.service) return SHARED;
  if (SHARED.starting) return SHARED.starting;
  SHARED.starting = (async () => {
    const { createService } = await import('../../lib/core/index.js');
    const { resolveConfig } = await import('../../lib/core/config.mjs');
    const started = await startOrigin();
    SHARED.server = started.server;
    SHARED.origin = started.origin;
    SHARED.root = mkdtempSync(join(tmpdir(), 'mcpb-conductor-'));
    SHARED.service = await createService({
      config: resolveConfig({ root: SHARED.root, kernel: L3_KERNEL.path, port: 0, idleMs: 60_000, startTimeoutMs: 30_000 }, process.env),
    });
    await SHARED.service.daemon.ensure();
    return SHARED;
  })();
  return SHARED.starting;
}

after(async () => {
  if (!SHARED.service) return;
  for (const item of SHARED.service.sessions.list()) await SHARED.service.sessions.close(item.ctx).catch(() => {});
  await SHARED.service.daemon.stop().catch(() => {});
  await SHARED.service.close().catch(() => {});
  SHARED.server?.close();
  if (SHARED.root) rmSync(SHARED.root, { recursive: true, force: true });
});

/** 每次用例用独立上下文，跑完关掉（上下文之间互不影响）。 */
async function withCtx(run) {
  const { service, origin } = await ensureService();
  const { ctx } = await service.sessions.open({});
  try {
    return await run({ service, ctx, origin });
  } finally {
    await service.sessions.close(ctx).catch(() => {});
  }
}

test('三步全成功：steps/summary/stopped/ctx 都对', { skip: L3_SKIP || undefined }, async () => {
  await withCtx(async ({ service, ctx, origin }) => {
    const run = await service.conductor.run([
      { action: 'navigate', url: `${origin}/` },
      { action: 'snapshot' },
      { action: 'read', mode: 'content', format: 'txt' },
    ], { ctx });

    assert.equal(run.ok, true, JSON.stringify(run));
    assert.equal(run.steps.length, 3);
    assert.equal(run.summary.total, 3);
    assert.equal(run.summary.ok, 3);
    assert.equal(run.summary.failed, 0);
    assert.equal(run.stopped, null);
    assert.equal(run.ctx, ctx, '默认上下文要回传，便于后续继续用');
    for (const step of run.steps) {
      assert.equal(step.ok, true, `第 ${step.index} 步应成功：${JSON.stringify(step)}`);
      assert.ok(Number.isFinite(step.ms), `第 ${step.index} 步要有独立计时`);
      assert.equal(typeof step.action, 'string');
    }
  });
});

test('第 2 步失败默认停：已完成步骤一起返回，第 3 步不执行', { skip: L3_SKIP || undefined }, async () => {
  await withCtx(async ({ service, ctx, origin }) => {
    const run = await service.conductor.run([
      { action: 'navigate', url: `${origin}/` },
      { action: 'click', target: { by: 'css', value: '#not-there' }, timeoutMs: 2_000 },
      { action: 'snapshot' },
    ], { ctx });

    assert.equal(run.ok, false);
    assert.equal(run.stopped, 1, 'stopped 应是失败步的 index');
    assert.equal(run.steps.length, 2, '第 3 步不该被执行（失败即停）');
    assert.equal(run.steps[0].ok, true, '失败前的步骤结果必须一起返回');
    assert.equal(run.steps[1].ok, false);
    assert.ok(run.steps[1].error?.code, `失败步要带 error.code：${JSON.stringify(run.steps[1])}`);
    assert.equal(run.summary.failed, 1);
    assert.equal(run.summary.total, 3, '总数仍是计划步数，才看得出"少跑了哪些"');
  });
});

test("onError:'continue'：失败步之后继续执行", { skip: L3_SKIP || undefined }, async () => {
  await withCtx(async ({ service, ctx, origin }) => {
    const run = await service.conductor.run([
      { action: 'navigate', url: `${origin}/` },
      { action: 'click', target: { by: 'css', value: '#not-there' }, timeoutMs: 2_000 },
      { action: 'snapshot' },
    ], { ctx, onError: 'continue' });

    assert.equal(run.ok, false, '有失败步时 ok 仍是 false');
    assert.equal(run.steps.length, 3);
    assert.equal(run.steps[1].ok, false);
    assert.equal(run.steps[2].ok, true, 'continue 模式下后续步骤必须执行');
    assert.equal(run.stopped, null, 'continue 模式不设停机点');
    assert.equal(run.summary.failed, 1);
    assert.equal(run.summary.ok, 2);
  });
});

test('单对象 steps 等价于只含一步的数组', { skip: L3_SKIP || undefined }, async () => {
  await ensureService();
  const single = await SHARED.service.conductor.run({ action: 'open' });
  const asArray = await SHARED.service.conductor.run([{ action: 'open' }]);
  try {
    assert.equal(single.steps.length, 1);
    assert.equal(asArray.steps.length, 1);
    assert.equal(single.ok, true);
    assert.equal(asArray.ok, true);
    assert.ok(single.ctx, '单步 open 之后应回传新上下文');
  } finally {
    for (const ctxId of [single.ctx, asArray.ctx]) {
      if (ctxId) await SHARED.service.sessions.close(ctxId).catch(() => {});
    }
  }
});

test('每步 ops 都带 index 且顺序与执行顺序一致', { skip: L3_SKIP || undefined }, async () => {
  await withCtx(async ({ service, ctx, origin, root = SHARED.root }) => {
    const run = await service.conductor.run([
      { action: 'navigate', url: `${origin}/` },
      { action: 'snapshot' },
      { action: 'read', mode: 'content', format: 'txt' },
    ], { ctx });
    assert.equal(run.ok, true);

    const history = await service.history.list(ctx, { limit: 20 });
    // 只取这次 run 的三条（history 里可能还有同一上下文更早的记录）
    const withIndex = history.filter((entry) => Number.isInteger(entry.index));
    const tail = withIndex.slice(-3);
    assert.deepEqual(tail.map((entry) => entry.index), [0, 1, 2], `index 必须按执行顺序：${JSON.stringify(tail.map((entry) => entry.index))}`);
    assert.deepEqual(tail.map((entry) => entry.action), ['navigate', 'snapshot', 'read']);
    void root;
  });
});

test('顶层 ctx 被 step 级覆盖', { skip: L3_SKIP || undefined }, async () => {
  const { service, origin } = await ensureService();
  const first = await service.sessions.open({});
  const second = await service.sessions.open({});
  try {
    const run = await service.conductor.run([
      { action: 'navigate', url: `${origin}/first` },
      { action: 'navigate', url: `${origin}/second`, ctx: second.ctx },
    ], { ctx: first.ctx });
    assert.equal(run.ok, true, JSON.stringify(run));

    const firstHistory = await service.history.list(first.ctx, { limit: 20 });
    const secondHistory = await service.history.list(second.ctx, { limit: 20 });
    assert.ok(firstHistory.some((entry) => String(entry.input?.url ?? '').endsWith('/first')), '第 1 步应落在顶层 ctx');
    assert.ok(secondHistory.some((entry) => String(entry.input?.url ?? '').endsWith('/second')), 'step 级 ctx 必须覆盖顶层默认值');
    assert.ok(!firstHistory.some((entry) => String(entry.input?.url ?? '').endsWith('/second')), '第 2 步不该落在顶层 ctx');
  } finally {
    await service.sessions.close(first.ctx).catch(() => {});
    await service.sessions.close(second.ctx).catch(() => {});
  }
});
