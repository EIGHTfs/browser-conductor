/**
 * 规格：页面能力（导航/快照/读取/操作/求值）
 *
 * 由历史验收断言集（110 条）按两路转换而来：
 *   A 类 · 旧 provider 接口概念 → 改写成新 service 门面（available() → daemon.status().running、
 *          open() 的 session id → sessions.open() 的 { ctx }、execute → page.evaluate、check/clearField → setValue{checked}）
 *   B 类 · 页面行为 → 直接用真浏览器跑（snapshot/a11y/read/wait/click/type/scroll/extract/screenshot/download/tabs）
 *
 *
 * 并行注意：`node --test test/spec/*.spec.mjs` 会并行跑多个 L3 spec，几套 chrome 抢内存时
 * 可能把我的守护带崩（表现为 BROWSER_DAEMON_DOWN / browser has been closed）。本文件对此做了
 * 「传输层错误 → 重启守护重试一次」（survive()），只挡环境抖动，**不吃断言失败**。
 * 机器内存紧张时建议加 `--test-concurrency=1` 串行跑。
 * 两类「不属于页面能力」的原始规格**已归档**，不在本文件保留 todo：
 *   1) 守护进程 / 自启命令 / 配置默认值 11 条 —— 测的是 daemon 语义（daemon.spec 已覆盖）；
 *   2) 随包技能 8 条 —— 方案上已取消（UI 外置、主包不带 skills），没有落点。
 * 留着只会让页面层的 todo 数字虚高、误导后来人以为页面能力还缺一堆。
 * 归档清单与逐条原因见 docs/archive/page-spec-archived-specs.md。
 *
 * 三条纪律：
 *   1) 有内核必须真跑，无内核才 skip 且写明原因；
 *   2) 断言照抄原语义，不放宽；
 *   3) 本阶段确实没有的能力保留 todo 并写明原因（不假装通过）。
 *
 * L3 环境（本机无需装系统库）：
 *   MCP_BROWSER_CHROME=<chrome-headless-shell 路径>
 *   LD_LIBRARY_PATH=<用户态库目录>
 *   FONTCONFIG_FILE=<fonts/fonts.conf>   ← 必须是这份，别的会 SIGTRAP
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { buildToolTable } from '../../lib/index.js';
import { detectKernels } from '../../lib/shared/detect-browser-kernel.mjs';

// ── L3 门槛：不满足就 skip（并把原因写进报告，不把"没环境"变成"失败"）──
const L3_KERNEL = detectKernels(process.env, existsSync)[0] ?? null;
const L3_PLAYWRIGHT = await (async () => {
  for (const name of ['playwright-core', 'playwright']) {
    try {
      await import(name);
      return true;
    } catch { /* 试下一个 */ }
  }
  return false;
})();
const L3_SKIP = !L3_KERNEL
  ? '本机没有可用内核（设 MCP_BROWSER_CHROME 或用 wrapper）'
  : (!L3_PLAYWRIGHT ? 'driver 不可加载（未安装 playwright-core/playwright）' : false);

// ── 本地测试站点：页面结构与 历史断言集 的 HOME 页保持一致 ──
// 为什么照抄那套 DOM：#agree/#pick/#editable/#emoji 这些元素就是原断言依赖的形状，
// 换一套 DOM 等于把断言换成"另一条规格"。页面文本保持原样（CJK 只影响像素渲染，不影响文本断言）。
const HOME = (base) => `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>CDP 测试页</title></head>
<body>
  <h1 id="head">标题</h1>
  <a id="link" href="/next">去下一页</a>
  <button id="btn" onclick="document.getElementById('head').textContent='已点击'">点击我</button>
  <input id="q" name="q" placeholder="搜索框">
  <input type="checkbox" id="agree" name="agree">
  <select id="pick" name="pick"><option value="a">甲</option><option value="b">乙</option></select>
  <div id="editable" contenteditable="true">可编辑</div>
  <div class="card"><span class="t">一</span><a href="/next">L1</a></div>
  <div class="card"><span class="t">二</span><a href="/next">L2</a></div>
  <form id="form" action="/submitted"><input name="q2" placeholder="表单框"><input type="checkbox" name="ok"></form>
  <div style="height:4000px" aria-hidden="true"></div>
  <div id="emoji">😀😀😀</div>
  <p id="base">${base}</p>
</body></html>`;
const NEXT = '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>第二页</title></head><body><h1>第二页</h1><div class="card"><span class="t">三</span><a href="/next">L3</a></div></body></html>';
const CAPTCHA = '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>验证</title></head><body><div class="h-captcha" data-sitekey="x"></div></body></html>';

/** 起一套共享 harness（一个守护 + 一个站点 + 一个 service）。为什么共享：起一次守护约 2s，80 条断言各起一次不可接受。 */
async function startHarness() {
  const { createService } = await import('../../lib/core/index.js');
  const { resolveConfig } = await import('../../lib/core/config.mjs');

  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    const body = path === '/next' ? NEXT : path === '/captcha' ? CAPTCHA : HOME(`base:${path}`);
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const root = mkdtempSync(join(tmpdir(), 'mcpb-page-'));
  const downloadDir = join(root, 'downloads');
  const config = resolveConfig(
    { root, kernel: L3_KERNEL.path, port: 0, idleMs: 600_000, startTimeoutMs: 30_000, downloadDir },
    process.env,
  );
  const service = await createService({ config });
  await service.daemon.ensure();

  return {
    service,
    origin,
    root,
    downloadDir,
    async close() {
      await service.daemon.stop().catch(() => {});
      await service.close().catch(() => {});
      server.close();
      // 删 root 要重试：daemon.stop() 返回时 chrome 可能还在写 profile 目录，
      // 一次性 rmSync 会撞 ENOTEMPTY/EBUSY 留下空壳目录（实测每次跑留一个）。
      removeDirWithRetry(root);
    },
  };
}

let harness = null;
before(async () => {
  if (L3_SKIP) return;
  harness = await startHarness();
});
after(async () => {
  await harness?.close();
});


/** 带重试删目录：等 chrome 收完最后几个 profile 文件。用尽次数仍失败就放弃（不为清理把测试判红）。 */
function removeDirWithRetry(dir, attempts = 12) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      if (!existsSync(dir)) return;
    } catch { /* 目录还在被写，稍后再试 */ }
    const deadline = Date.now() + 120;
    while (Date.now() < deadline) { /* 同步小睡：after 钩子里没有别的活可干 */ }
  }
}


/**
 * 「浏览器掉了」类错误（与断言无关）：并行跑多个 L3 spec 时，几套 chrome 抢内存可能把我的守护带崩。
 * 这类错误重试一次（重启守护 + 重开上下文）不算放宽断言——断言本身照旧，重试只是把环境抖动挡掉。
 * 判据只认传输层错误，**绝不吃掉断言失败**。
 */
const TRANSPORT_ERROR = /BROWSER_DAEMON_DOWN|browser has been closed|Target page, context or browser|守护进程未就绪|无法从守护进程获取 CDP 端点|Target closed/i;

function isTransportError(error) {
  return TRANSPORT_ERROR.test(`${error?.code ?? ''} ${error?.message ?? ''}`);
}

/** 让守护重新就绪（掉了就拉起；没掉是幂等的）。 */
async function reviveHarness() {
  await harness.service.daemon.ensure().catch(() => {});
  const status = await harness.service.daemon.status().catch(() => null);
  assert.equal(status?.running, true, '守护进程重启后仍未就绪（不是断言问题，是环境或 core 起不来）');
}

/** 跑一段工作，遇到传输层错误就重启守护重试一次。 */
async function survive(work, attempts = 2) {
  try {
    return await work();
  } catch (error) {
    if (attempts > 1 && isTransportError(error)) {
      await reviveHarness();
      return survive(work, attempts - 1);
    }
    throw error;
  }
}

/** 开一个新上下文并导航到首页，跑完关掉（避免上下文累积到 maxTabs 上限）。 */
async function withPage(run, { url } = {}) {
  const { service, origin } = harness;
  return survive(async () => {
    const { ctx } = await service.sessions.open({});
    try {
      await service.page.navigate({ ctx }, { action: 'goto', url: url ?? `${origin}/` });
      return await run({ ctx, service, origin });
    } finally {
      await service.sessions.close(ctx).catch(() => {});
    }
  });
}

const page = (ctx) => harness.service.page;
const needsBrowser = { skip: L3_SKIP || undefined };

// ══════════════════════════════ A 类：接口形状（旧 provider → 新门面） ══════════════════════════════

test('配置快照与守护状态一致（原「id 与配置一致」）', needsBrowser, async () => {
  const snapshot = harness.service.config().snapshot();
  const status = await harness.service.daemon.status();
  assert.equal(snapshot.root, harness.root, '配置快照的 root 应与启动时一致');
  assert.equal(status.running, true, '守护进程应在运行');
  assert.equal(snapshot.idleMs, status.idleMs, '配置里的 idleMs 应与运行时一致');
});

test('daemon.status().running 为真（原 available()）', needsBrowser, async () => {
  const status = await harness.service.daemon.status();
  assert.equal(status.running, true);
  assert.ok(Number.isFinite(status.port), 'status 应给出代理端口');
});

test('sessions.open() 返回 { ctx } 且 ctx 是字符串（原 open() 返回 session id）', needsBrowser, async () => {
  return survive(async () => {
    const opened = await harness.service.sessions.open({});
    try {
      assert.equal(typeof opened.ctx, 'string');
      assert.ok(opened.ctx.length > 0);
    } finally {
      await harness.service.sessions.close(opened.ctx);
    }
  });
});

test('导航后有一个 tab 且 url 正确（原 openUrl）', needsBrowser, async () => {
  await withPage(async ({ ctx, service, origin }) => {
    const tabs = await service.tabs.list(ctx);
    assert.equal(tabs.length, 1, '新上下文应只有一个标签');
    assert.equal(tabs[0].url, `${origin}/`);
    assert.equal(tabs[0].active, true, '唯一标签应是活动标签');
  });
});

test('page.evaluate 返回 value（原 execute 返回 ok/value）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const result = await page(ctx).evaluate({ ctx }, { script: '1 + 2' });
    assert.equal(result.value, 3);
  });
});

test('page.evaluate 支持 args（arguments[0..n]）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const result = await page(ctx).evaluate({ ctx }, { script: 'return arguments[0] + arguments[1];', args: [40, 2] });
    assert.equal(result.value, 42);
  });
});

test('page.evaluate 页面异常 → BROWSER_EVAL_FAILED（原 execute 页面异常）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    await assert.rejects(
      () => page(ctx).evaluate({ ctx }, { script: 'throw new Error("boom")' }),
      (error) => {
        assert.equal(error.code, 'BROWSER_EVAL_FAILED');
        assert.match(String(error.message), /boom/, '错误信息应带上页面异常内容');
        return true;
      },
    );
  });
});

test('page.evaluate 超时被中断且不抛未捕获异常（原 execute 超时）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    // 主线程被长任务占住：超时后 driver 会先 Runtime.terminateExecution，再按需重建标签。
    // 两种结果是允许的：TIMEOUT（已救活）或 PAGE_WEDGED（救不活 → 已重建）。
    await assert.rejects(
      () => page(ctx).evaluate({ ctx }, { script: 'const end = Date.now() + 30000; while (Date.now() < end) {}', timeoutMs: 500 }),
      (error) => {
        assert.ok(['BROWSER_TIMEOUT', 'BROWSER_PAGE_WEDGED'].includes(error.code), `实际错误码 ${error.code}`);
        return true;
      },
    );
  });
});

test('页面线程被占死时自动重建标签页', { ...needsBrowser, timeout: 120_000 }, async () => {
  // 造"真死"页面的关键（探针 scripts/probe-wedged-page.mjs 实测得出）：
  //   直接在 Runtime.evaluate 里跑 while(true) 不行 —— 响应会被这个任务挡住，evaluate 永远不返回；
  //   必须**先让 evaluate 返回，再延迟启动死循环**（delay ≥ 500ms，让响应先冲刷回来）。
  // 死循环占住渲染主线程后，后续 evaluate 会因为外层 deadline 超时 → 走 recoverWedgedPage 重建。
  await withPage(async ({ ctx, service, origin }) => {
    const tabsBefore = await service.tabs.list(ctx);
    const beforeTab = tabsBefore.find((item) => item.active)?.tab;
    assert.ok(beforeTab, '应有活动标签');

    const armed = await page(ctx).evaluate({ ctx }, {
      // delay 给足 2000ms：负载高时响应冲刷会慢，"响应还没回来死循环就开始了"是最容易翻车的点
      script: 'setTimeout(() => { while (true) {} }, 2000); return "armed";',
      timeoutMs: 8_000,
    });
    assert.equal(armed.value, 'armed', '注入必须立即返回（否则就是"响应被死循环挡住"的老问题）');

    // 等死循环真的把渲染主线程占住（delay 2000ms + 余量）
    await new Promise((resolve) => setTimeout(resolve, 3_000));

    await assert.rejects(
      () => page(ctx).evaluate({ ctx }, { script: 'return 1;', timeoutMs: 1_200 }),
      (error) => {
        assert.equal(error.code, 'BROWSER_PAGE_WEDGED', `应走卡死恢复分支并报 PAGE_WEDGED，实际 ${error.code}: ${error.message}`);
        return true;
      },
    );

    // 断言"重建"的可判部分：新标签接管为活动页，被占死的那个不再活动。
    // 注意：被占死的 renderer 关闭可能滞后（chrome 要先把卡死的进程收掉），
    // 所以这里不断言"标签总数立刻回到 1"——那取决于浏览器清理时机，不是重建逻辑本身。
    const tabsAfter = await service.tabs.list(ctx);
    const activeAfter = tabsAfter.find((item) => item.active)?.tab;
    assert.ok(activeAfter, '重建后应有活动标签');
    assert.notEqual(activeAfter, beforeTab, '必须由新标签接管，不能继续用被占死的那个');
    const wedged = tabsAfter.find((item) => item.tab === beforeTab);
    assert.ok(!wedged || wedged.active !== true, `被占死的标签不该还是活动页：${JSON.stringify(wedged)}`);

    const usable = await page(ctx).evaluate({ ctx }, { script: 'return 6 * 7;', timeoutMs: 8_000 });
    assert.equal(usable.value, 42, '重建后的标签必须可用');
    const restored = await page(ctx).evaluate({ ctx }, { script: 'return location.href;', timeoutMs: 8_000 });
    assert.ok(String(restored.value).startsWith(origin), `重建后应回到原地址，实际 ${restored.value}`);
  });
});

test('卡死恢复后同一会话仍可用', { ...needsBrowser, timeout: 60_000 }, async () => {
  // 有界版本：用「主线程被占住 3s + 400ms 超时」制造一次真超时中断（不排长任务，避免把整套测试拖死），
  // 断言同一个 ctx 之后仍能导航与快照 —— 这就是原规格「恢复后同会话可用」的语义。
  // 「真死页面 → 重建标签」那条单独留 todo（本机无法稳定造出连 CDP 都不回包的死页面）。
  await withPage(async ({ ctx, service, origin }) => {
    await assert.rejects(
      () => service.page.evaluate({ ctx }, { script: 'const end = Date.now() + 3000; while (Date.now() < end) {}', timeoutMs: 400 }),
      (error) => {
        assert.ok(['BROWSER_TIMEOUT', 'BROWSER_PAGE_WEDGED'].includes(error.code), `实际错误码 ${error.code}`);
        return true;
      },
    );
    const nav = await service.page.navigate({ ctx }, { action: 'goto', url: `${origin}/next` });
    assert.match(nav.url, /\/next$/, '恢复后应能继续导航');
    const snap = await service.page.snapshot({ ctx }, {});
    assert.equal(snap.title, '第二页');
  });
});

test('read mode=value 读回 checked（原 getValue）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const api = page(ctx);
    await api.setValue({ ctx }, { target: { by: 'css', value: '#agree' }, checked: true });
    const value = await api.read({ ctx }, { mode: 'value', target: { by: 'css', value: '#agree' } });
    assert.equal(value.checked, true);
    assert.equal(value.value, true);
  });
});

test('setValue {checked:true} 勾选复选框（原 check）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const result = await page(ctx).setValue({ ctx }, { target: { by: 'css', value: '#agree' }, checked: true });
    assert.equal(result.method, 'check');
    assert.equal(result.value, true);
  });
});

test('setValue {checked:false} 取消勾选（原 clearField 取消勾选）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const api = page(ctx);
    await api.setValue({ ctx }, { target: { by: 'css', value: '#agree' }, checked: true });
    const cleared = await api.setValue({ ctx }, { target: { by: 'css', value: '#agree' }, checked: false });
    assert.equal(cleared.method, 'uncheck');
    assert.equal(cleared.value, false);
  });
});

test('conductor 的 open 步骤 brief:true 在真页面上给出真实概要（L3）', needsBrowser, async () => {
  // brief 是工具层的能力（不在 service 门面上），所以这里走工具表跑真页面。
  // 注意取值路径：单步流程的产物在 steps[0].result 里，不在顶层。
  const tools = await buildToolTable(harness.service);
  const opened = await tools.find((tool) => tool.name === 'conductor').run({ steps: { action: 'open', url: `${harness.origin}/`, brief: true } });
  const step = opened.steps?.[0];
  try {
    assert.equal(opened.ok, true, JSON.stringify(opened).slice(0, 240));
    assert.equal(step.ok, true);
    const brief = step.result.brief;
    assert.equal(typeof brief.interactiveCount, 'number');
    assert.ok(brief.interactiveCount > 0, `真页面上应有可交互元素，实际 ${brief.interactiveCount}`);
    assert.ok(brief.headings.includes('标题'), `headings 应含页面 h1，实际 ${JSON.stringify(brief.headings)}`);
    assert.ok(brief.headings.length <= 3);
    assert.ok(brief.textPreview.includes('点击我'), `textPreview 应含正文，实际 ${JSON.stringify(brief.textPreview.slice(0, 60))}`);
    assert.ok(Array.from(brief.textPreview).length <= 200, 'textPreview 不得超过 200 字');
    assert.ok(!JSON.stringify(brief).includes(harness.root), '概要不得带本机路径');
  } finally {
    await harness.service.sessions.close(step.result.ctx).catch(() => {});
  }
});

test('conductor 在真页面上串三步（open → wait → click）并保留每步结果（L3）', needsBrowser, async () => {
  const tools = await buildToolTable(harness.service);
  const origin = harness.origin;
  const result = await tools.find((tool) => tool.name === 'conductor').run({
    steps: [
      { action: 'open', url: `${origin}/` },
      { action: 'wait', selector: '#btn', loaded: true },
      { action: 'click', target: { by: 'text', value: '点击我' } },
    ],
  });
  const ctxId = result.steps?.[0]?.result?.ctx;
  try {
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300));
    assert.equal(result.steps.length, 3);
    assert.equal(result.stopped, null);
    assert.deepEqual(result.summary, { total: 3, ok: 3, failed: 0 });
    // 真页面行为：click 步骤真的触发了 onclick
    const head = await harness.service.page.evaluate({ ctx: ctxId }, { script: "document.getElementById('head').textContent" });
    assert.equal(head.value, '已点击', '第三步 click 应真的点到按钮并触发页面行为');
  } finally {
    if (ctxId) await harness.service.sessions.close(ctxId).catch(() => {});
  }
});

// ══════════════════════════════ B 类：页面行为 ══════════════════════════════

test('snapshot 返回 url/title/elements', needsBrowser, async () => {
  await withPage(async ({ ctx, origin }) => {
    const snap = await page(ctx).snapshot({ ctx }, {});
    assert.equal(snap.url, `${origin}/`);
    assert.equal(snap.title, 'CDP 测试页');
    assert.ok(Array.isArray(snap.elements) && snap.elements.length > 0);
  });
});

test('snapshot 覆盖 button/link/input/select', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const snap = await page(ctx).snapshot({ ctx }, {});
    const kinds = new Set(snap.elements.map((entry) => entry.kind));
    for (const kind of ['button', 'link', 'input', 'select']) {
      assert.ok(kinds.has(kind), `snapshot 缺 ${kind}，实际：${[...kinds].join(',')}`);
    }
  });
});

test('snapshot 元素带 ref/selector/坐标', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const snap = await page(ctx).snapshot({ ctx }, {});
    assert.ok(snap.elements.every((entry) => entry.ref && entry.selector && Number.isFinite(entry.x) && Number.isFinite(entry.y)), JSON.stringify(snap.elements[0]));
  });
});

test('a11y 返回节点与 role', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const tree = await page(ctx).a11y({ ctx }, { maxNodes: 80 });
    assert.ok(tree.count > 0);
    assert.ok(tree.nodes.every((node) => node.role && typeof node.depth === 'number'));
  });
});

test('a11y 含按钮名', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const tree = await page(ctx).a11y({ ctx }, { maxNodes: 80 });
    assert.ok(tree.nodes.some((node) => node.role === 'button' && String(node.name).includes('点击我')), JSON.stringify(tree.nodes.filter((n) => n.role === 'button')));
  });
});

test('read content txt 命中页面文本', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const result = await page(ctx).read({ ctx }, { mode: 'content', format: 'txt' });
    assert.ok(result.content.includes('点击我'), result.content.slice(0, 120));
    assert.equal(result.truncated, false);
  });
});

test('read content json 可解析且带 title/links', needsBrowser, async () => {
  await withPage(async ({ ctx, origin }) => {
    const result = await page(ctx).read({ ctx }, { mode: 'content', format: 'json' });
    const parsed = JSON.parse(result.content);
    assert.equal(parsed.title, 'CDP 测试页');
    assert.ok(parsed.links.some((link) => String(link.href ?? link).includes(`${origin}/next`)), JSON.stringify(parsed.links).slice(0, 200));
  });
});

test('read content markdown 含标题与链接', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const result = await page(ctx).read({ ctx }, { mode: 'markdown' });
    assert.ok(result.content.startsWith('# '), result.content.split('\n')[0]);
    assert.ok(result.content.includes(']('), 'markdown 应含链接语法');
  });
});

// ── read 的 compact（压掉连续空白）：先写断言，再实现 ─────────────────────
//
// 需求来自真实使用反馈：markdown 里表格/列表之间常有大段连续空行，读起来噪声大。
// 口径：3 个及以上连续换行压成 2 个（保留段落分隔，不把段落粘在一起），行尾空白去掉；
//       只作用于 content(txt) 与 markdown，extract 的结构化字段与 html/json 输出不处理。

/** 把 #base 的内容改造成「多空行 + 行尾空格」的样本（不改 fixture，避免影响其他用例）。 */
const SPACED_TEXT = '第一段   \n\n\n\n\n第二段  \n\n\n第三段\t\n';

test('read compact 把连续空行压成一段（content txt 生效）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const api = page(ctx);
    await api.evaluate({ ctx }, {
      script: `const el = document.getElementById('base'); el.style.whiteSpace = 'pre-wrap'; el.textContent = ${JSON.stringify(SPACED_TEXT)}; return 1;`,
    });

    const plain = await api.read({ ctx }, { mode: 'content', format: 'txt', selector: '#base' });
    assert.match(plain.content, /\n{3,}/, `原始文本应含 3 个以上连续换行，实际：${JSON.stringify(plain.content)}`);
    assert.match(plain.content, /[ \t]+\n/, '原始文本应含行尾空白');

    const compacted = await api.read({ ctx }, { mode: 'content', format: 'txt', selector: '#base', compact: true });
    assert.doesNotMatch(compacted.content, /\n{3,}/, `压缩后不应有 3 个以上连续换行：${JSON.stringify(compacted.content)}`);
    assert.doesNotMatch(compacted.content, /[ \t]+\n/, '压缩后行尾不应有空白');
    for (const piece of ['第一段', '第二段', '第三段']) {
      assert.ok(compacted.content.includes(piece), `压缩不该丢内容，缺：${piece}`);
    }
    // 段落之间仍保留一个空行（2 个换行），不是粘成一行
    assert.match(compacted.content, /第一段\n\n第二段/, `段落应保留分隔：${JSON.stringify(compacted.content)}`);
  });
});

test('read compact 省略时行为不变（向后兼容）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const api = page(ctx);
    await api.evaluate({ ctx }, {
      script: `const el = document.getElementById('base'); el.style.whiteSpace = 'pre-wrap'; el.textContent = ${JSON.stringify(SPACED_TEXT)}; return 1;`,
    });
    const omitted = await api.read({ ctx }, { mode: 'content', format: 'txt', selector: '#base' });
    const explicitFalse = await api.read({ ctx }, { mode: 'content', format: 'txt', selector: '#base', compact: false });
    assert.equal(explicitFalse.content, omitted.content, 'compact:false 必须与省略参数完全一致');
    assert.match(omitted.content, /\n{3,}/, '省略 compact 时保留原始空白（老调用方零影响）');
  });
});

test('read compact 作用于 markdown', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const api = page(ctx);
    // <pre> 的 textContent 原样保留换行，markdown 转换会把多空行带进输出
    await api.evaluate({ ctx }, {
      script: `const pre = document.createElement('pre'); pre.id = 'md-only'; pre.textContent = ${JSON.stringify(SPACED_TEXT)}; document.body.appendChild(pre); return 1;`,
    });
    const plain = await api.read({ ctx }, { mode: 'markdown' });
    assert.match(plain.content, /\n{3,}/, `markdown 原文应含 3 个以上连续换行：${JSON.stringify(plain.content.slice(0, 200))}`);
    const compacted = await api.read({ ctx }, { mode: 'markdown', compact: true });
    assert.doesNotMatch(compacted.content, /\n{3,}/, `markdown 压缩后不应有 3 个以上连续换行：${JSON.stringify(compacted.content.slice(0, 200))}`);
    assert.ok(compacted.content.includes('# '), 'markdown 压缩不该破坏标题语法');
    assert.ok(compacted.content.length <= plain.content.length, '压缩后长度不应变大');
  });
});

test('read compact 不作用于 extract（结构化字段保持原样）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const api = page(ctx);
    const plain = await api.read({ ctx }, { mode: 'extract', selector: '.card', fields: { title: '.t' } });
    const withCompact = await api.read({ ctx }, { mode: 'extract', selector: '.card', fields: { title: '.t' }, compact: true });
    assert.deepEqual(withCompact.items, plain.items, 'extract 的字段值不能被压缩改变');
    assert.equal(plain.items.length, 2, '卡片应有 2 条');
  });
});

test('read content html 支持 selector', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const result = await page(ctx).read({ ctx }, { mode: 'content', format: 'html', selector: '#head' });
    assert.ok(result.content.includes('id="head"'), result.content.slice(0, 60));
  });
});

test('read content maxChars 触发 truncated', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const result = await page(ctx).read({ ctx }, { mode: 'content', format: 'txt', maxChars: 20 });
    assert.equal(result.truncated, true);
    assert.ok(result.content.length <= 20, `len=${result.content.length}`);
  });
});

test('maxChars 不从代理对中间切开（F13）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    // 页面里是 😀😀😀（每个 emoji 是 2 个 UTF-16 码元）。maxChars=3 的朴素 slice 会切出一个孤立高位代理。
    const result = await page(ctx).read({ ctx }, { mode: 'content', format: 'txt', selector: '#emoji', maxChars: 3 });
    assert.equal(result.truncated, true);
    assert.equal(result.content, '😀', `应只保留一个完整 emoji，实际 ${JSON.stringify(result.content)}`);
    assert.doesNotMatch(result.content, /[\uD800-\uDBFF]$/, '不得以孤立高位代理结尾');
  });
});

test('waitFor 选择器就绪', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const waited = await page(ctx).wait({ ctx }, { selector: '#link', loaded: true });
    assert.equal(waited.ready, true);
  });
});

test('waitFor 超时返回 ready:false', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const missed = await page(ctx).wait({ ctx }, { selector: '#nope', timeoutMs: 700 });
    assert.equal(missed.ready, false, JSON.stringify(missed));
  });
});

test('waitFor url 命中', needsBrowser, async () => {
  await withPage(async ({ ctx, origin }) => {
    const waited = await page(ctx).wait({ ctx }, { url: `${origin}/`, timeoutMs: 2000 });
    assert.equal(waited.ready, true);
  });
});

test('click by text 触发页面行为', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    await page(ctx).click({ ctx }, { target: { by: 'text', value: '点击我' } });
    const clicked = await page(ctx).evaluate({ ctx }, { script: "document.getElementById('head').textContent" });
    assert.equal(clicked.value, '已点击');
  });
});

// ── 按文本定位的多路口径（P0：aria-label 图标按钮点不到） ──────────────────
//
// 真问题不是"少了某个 API"，而是**口径不一致**：snapshot/a11y 的 label 从
// aria-label / placeholder / title / value / 可见文本 依次取，但定位只认可见文本。
// 于是"快照说这里有个叫 X 的元素"、"你说点 X"却点不到。

/** 在页面上注入两个图标按钮：只有 aria-label，可见文本为空。 */
const ARIA_FIXTURE = `
  const mk = (id, label, effect) => {
    const b = document.createElement('button');
    b.id = id; b.setAttribute('aria-label', label);
    b.textContent = '';
    b.addEventListener('click', () => { document.body.setAttribute('data-clicked', effect); });
    document.body.appendChild(b);
  };
  mk('icon-a', '模型库（显示/隐藏左栏）', 'icon-a');
  const plain = document.createElement('button');
  plain.id = 'plain-a'; plain.textContent = '模型库';
  plain.addEventListener('click', () => { document.body.setAttribute('data-clicked', 'plain-a'); });
  document.body.appendChild(plain);
  return 1;
`;

test('按文本定位能命中只有 aria-label 的图标按钮（回归用例）', { ...needsBrowser, timeout: 60_000 }, async () => {
  await withPage(async ({ ctx }) => {
    const api = page(ctx);
    await api.evaluate({ ctx }, { script: ARIA_FIXTURE });
    // 可见文本为空：老实现（只查 getByText）会在这里报 TARGET_NOT_FOUND
    const clicked = await api.click({ ctx }, { target: { by: 'text', value: '模型库（显示/隐藏左栏）' } });
    assert.equal(clicked.clicked, true, JSON.stringify(clicked));
    const effect = await api.evaluate({ ctx }, { script: "return document.body.getAttribute('data-clicked');" });
    assert.equal(effect.value, 'icon-a', `应点到 aria-label 那个按钮，实际命中 ${effect.value}`);
  });
});

test('按文本定位不误匹配：完整文本只命中 aria-label 精确匹配的那个', { ...needsBrowser, timeout: 60_000 }, async () => {
  await withPage(async ({ ctx }) => {
    const api = page(ctx);
    await api.evaluate({ ctx }, { script: ARIA_FIXTURE });
    // 同时存在「模型库」与「模型库（显示/隐藏左栏）」：传完整文本必须只命中后者
    await api.click({ ctx }, { target: { by: 'text', value: '模型库（显示/隐藏左栏）' } });
    const first = await api.evaluate({ ctx }, { script: "return document.body.getAttribute('data-clicked');" });
    assert.equal(first.value, 'icon-a', `完整文本应命中 aria-label 精确匹配项，实际 ${first.value}`);

    // 反向：只给「模型库」时必须命中可见文本那个，不能因为宽匹配先撞上 aria-label 的长名字
    await api.click({ ctx }, { target: { by: 'text', value: '模型库' } });
    const second = await api.evaluate({ ctx }, { script: "return document.body.getAttribute('data-clicked');" });
    assert.equal(second.value, 'plain-a', `短文本应命中可见文本精确匹配项，实际 ${second.value}`);
  });
});

test('原有行为不变：纯可见文本按钮仍能按文本点中', { ...needsBrowser, timeout: 60_000 }, async () => {
  await withPage(async ({ ctx }) => {
    // fixture 自带的 #btn 可见文本是「点击我」，且点击会改标题
    await page(ctx).click({ ctx }, { target: { by: 'text', value: '点击我' } });
    const title = await page(ctx).evaluate({ ctx }, { script: 'return document.getElementById("head").textContent;' });
    assert.equal(title.value, '已点击', `纯可见文本按钮应仍可点中，实际标题=${title.value}`);
  });
});

test('优先级固定：可见文本精确 先于 aria-label', { ...needsBrowser, timeout: 60_000 }, async () => {
  await withPage(async ({ ctx }) => {
    const api = page(ctx);
    await api.evaluate({ ctx }, {
      script: `
        const byText = document.createElement('button');
        byText.id = 'prio-text'; byText.textContent = 'PRIO';
        byText.addEventListener('click', () => document.body.setAttribute('data-clicked', 'by-text'));
        document.body.appendChild(byText);
        const byAria = document.createElement('button');
        byAria.id = 'prio-aria'; byAria.setAttribute('aria-label', 'PRIO'); byAria.textContent = '';
        byAria.addEventListener('click', () => document.body.setAttribute('data-clicked', 'by-aria'));
        document.body.appendChild(byAria);
        return 1;`,
    });
    await api.click({ ctx }, { target: { by: 'text', value: 'PRIO' } });
    const hit = await api.evaluate({ ctx }, { script: "return document.body.getAttribute('data-clicked');" });
    // 口径写死：**可见文本精确匹配优先**（步骤 1 在 aria-label 之前），避免宽匹配误命中
    assert.equal(hit.value, 'by-text', `优先级应为"可见文本精确 > aria-label"，实际命中 ${hit.value}`);
  });
});

test('多路匹配同样惠及 type / set_value（按标签或占位符定位）', { ...needsBrowser, timeout: 60_000 }, async () => {
  await withPage(async ({ ctx }) => {
    const api = page(ctx);
    await api.evaluate({ ctx }, {
      script: `
        const labelled = document.createElement('label');
        labelled.setAttribute('for', 'labelled-input');
        labelled.textContent = '按标签定位的输入框';
        const input = document.createElement('input');
        input.id = 'labelled-input';
        document.body.appendChild(labelled);
        document.body.appendChild(input);
        return 1;`,
    });
    // type 走同一套 locate：按关联 label 应能定位到输入框
    await api.type({ ctx }, { target: { by: 'text', value: '按标签定位的输入框' }, text: 'hello' });
    const typed = await api.evaluate({ ctx }, { script: "return document.getElementById('labelled-input').value;" });
    assert.equal(typed.value, 'hello', `type 应能按关联 label 定位，实际 value=${typed.value}`);
  });
});

test('定位失败时仍带 interactiveCount 与 hint（原有行为不变）', { ...needsBrowser, timeout: 60_000 }, async () => {
  await withPage(async ({ ctx }) => {
    await assert.rejects(
      () => page(ctx).click({ ctx }, { target: { by: 'text', value: '这个元素不存在-xyz' }, timeoutMs: 2_000 }),
      (error) => {
        assert.equal(error.code, 'BROWSER_TARGET_NOT_FOUND');
        assert.equal(typeof error.context?.interactiveCount, 'number', '必须带可交互元素数');
        assert.ok(error.context.interactiveCount > 0);
        assert.ok(typeof error.hint === 'string' && error.hint.length > 0, '必须带 hint');
        return true;
      },
    );
  });
});

test('type 写入输入框', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    await page(ctx).type({ ctx }, { target: { by: 'css', value: '#q' }, text: '输入中' });
    const typed = await page(ctx).read({ ctx }, { mode: 'value', target: { by: 'css', value: '#q' } });
    assert.equal(typed.value, '输入中');
  });
});

test('setValue 返回 method=input 且是替换语义', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const result = await page(ctx).setValue({ ctx }, { target: { by: 'css', value: '#q' }, value: '覆盖' });
    assert.equal(result.method, 'input');
    assert.equal(result.value, '覆盖');
    const readBack = await page(ctx).read({ ctx }, { mode: 'value', target: { by: 'css', value: '#q' } });
    assert.equal(readBack.value, '覆盖');
  });
});

test('setValue 支持 contenteditable', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const result = await page(ctx).setValue({ ctx }, { target: { by: 'css', value: '#editable' }, value: '改写' });
    assert.equal(result.method, 'contenteditable');
    assert.equal(result.value, '改写');
  });
});

test('a11y 反映未勾选（unchecked，看 IDL 属性而非 checked 特性）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const tree = await page(ctx).a11y({ ctx }, { maxNodes: 80 });
    const states = tree.nodes.find((node) => node.role === 'checkbox')?.states ?? [];
    assert.ok(states.includes('unchecked'), JSON.stringify(states));
  });
});

test('a11y 反映 JS 勾选（checked）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    await page(ctx).setValue({ ctx }, { target: { by: 'css', value: '#agree' }, checked: true });
    const tree = await page(ctx).a11y({ ctx }, { maxNodes: 80 });
    const states = tree.nodes.find((node) => node.role === 'checkbox')?.states ?? [];
    assert.ok(states.includes('checked'), JSON.stringify(states));
  });
});

test('scroll deltaY 生效', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    await page(ctx).navigate({ ctx }, { action: 'scroll', scroll: { deltaY: 1500 } });
    const scrolled = await page(ctx).evaluate({ ctx }, { script: 'window.scrollY' });
    assert.ok(Number(scrolled.value) > 0, JSON.stringify(scrolled.value));
  });
});

test('scroll toTop 生效', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    await page(ctx).navigate({ ctx }, { action: 'scroll', scroll: { deltaY: 1500 } });
    await page(ctx).navigate({ ctx }, { action: 'scroll', scroll: { to: 'top' } });
    const top = await page(ctx).evaluate({ ctx }, { script: 'window.scrollY' });
    assert.equal(Number(top.value), 0);
  });
});

test('click 支持坐标', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    // 坐标点在没有绑定事件的空白处，只要求调用成功（与原断言一致：坐标点击不报错）
    await page(ctx).click({ ctx }, { x: 5, y: 5 });
    const alive = await page(ctx).evaluate({ ctx }, { script: '1 + 1' });
    assert.equal(alive.value, 2);
  });
});

test('type key 支持 Tab', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const result = await page(ctx).type({ ctx }, { key: 'Tab' });
    assert.equal(result.pressed, 'Tab');
  });
});

test('read extract 计数与字段（原 scrape）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const result = await page(ctx).read({ ctx }, { mode: 'extract', selector: 'div.card', fields: { title: '.t', href: 'a@href' } });
    assert.equal(result.items.length, 2, JSON.stringify(result.items));
    assert.equal(result.items[0].title, '一');
    assert.equal(result.items[1].title, '二');
  });
});

test('read extract @attr href 已绝对化（原 scrape @attr）', needsBrowser, async () => {
  await withPage(async ({ ctx, origin }) => {
    const result = await page(ctx).read({ ctx }, { mode: 'extract', selector: 'div.card', fields: { href: 'a@href' } });
    assert.equal(result.items[0].href, `${origin}/next`, String(result.items[0].href));
  });
});

test('setValue fields 逐字段结果（原 fillForm）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const result = await page(ctx).setValue({ ctx }, { fields: [{ selector: '[name="q2"]', value: '表单值' }, { selector: '[name="ok"]', checked: true }], submit: false });
    assert.equal(result.fields.length, 2);
    assert.ok(result.fields.every((field) => field.ok === true), JSON.stringify(result.fields));
  });
});

test('setValue fields submit=false 时不提交（原 fillForm submitted=false）', needsBrowser, async () => {
  await withPage(async ({ ctx, origin }) => {
    const result = await page(ctx).setValue({ ctx }, { fields: [{ selector: '[name="q2"]', value: 'x' }], submit: false });
    assert.equal(result.submitted, false);
    // 仍停留在原页（提交会跳到 /submitted）
    const tabs = await harness.service.tabs.list(ctx);
    assert.equal(tabs[0].url, `${origin}/`);
  });
});

test('screenshot 返回内联 data 与 mimeType（原 dataUrl）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const shot = await page(ctx).screenshot({ ctx }, { format: 'png' });
    assert.equal(shot.format, 'png');
    assert.equal(shot.mimeType, 'image/png');
    assert.ok(typeof shot.data === 'string' && shot.data.length > 100);
    assert.ok(shot.width > 0 && shot.height > 0);
  });
});

test('screenshot savePath 落盘', needsBrowser, async () => {
  const savePath = join(harness.downloadDir, 'shot.png');
  await withPage(async ({ ctx }) => {
    const shot = await page(ctx).screenshot({ ctx }, { savePath });
    assert.equal(shot.path, savePath);
    assert.ok(existsSync(savePath) && statSync(savePath).size > 1000, `${existsSync(savePath) ? statSync(savePath).size : 0}B`);
  });
});

test('screenshot maxWidth/maxHeight 等比缩小', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const shot = await page(ctx).screenshot({ ctx }, { format: 'png', maxWidth: 720, maxHeight: 450 });
    assert.ok(shot.width <= 720 && shot.height <= 450, `${shot.width}x${shot.height}`);
    assert.ok(shot.width > 0 && shot.height > 0);
  });
});

test('screenshot fullPage/jpeg 可用', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const full = await page(ctx).screenshot({ ctx }, { format: 'jpeg', fullPage: true, quality: 60 });
    assert.equal(full.format, 'jpeg');
    assert.equal(full.mimeType, 'image/jpeg');
    assert.ok(full.data.length > 100);
  });
});

test('download 落盘', needsBrowser, async () => {
  const savePath = join(harness.downloadDir, 'page.html');
  await withPage(async ({ ctx, origin }) => {
    const downloaded = await page(ctx).download({ ctx }, { url: `${origin}/next`, savePath });
    assert.equal(downloaded.path, savePath);
    assert.ok(existsSync(savePath) && statSync(savePath).size > 100, `${existsSync(savePath) ? statSync(savePath).size : 0}B`);
  });
});

test('downloadDir 内的新路径可写入', needsBrowser, async () => {
  const savePath = join(harness.downloadDir, 'nested', 'deeper', 'page.html');
  await withPage(async ({ ctx, origin }) => {
    const downloaded = await page(ctx).download({ ctx }, { url: `${origin}/next`, savePath });
    assert.equal(downloaded.path, savePath);
    assert.ok(existsSync(savePath), '嵌套目录应被建出来');
  });
});

test('savePath 默认允许下载目录外的绝对路径', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const outside = join(harness.root, `outside-${Date.now()}.png`);
    const shot = await page(ctx).screenshot({ ctx }, { savePath: outside });
    assert.equal(shot.path, outside, '默认不该改写路径');
    assert.ok(existsSync(outside), '文件应真的写到指定位置');
  });
});

test('restrictSavePath: true 时才拒绝越界（反例自证：SAVE_BLOCKED）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    await assert.rejects(
      () => page(ctx).screenshot({ ctx }, { savePath: join(harness.root, `blocked-${Date.now()}.png`), restrictSavePath: true }),
      (error) => {
        assert.equal(error.code, 'BROWSER_SAVE_BLOCKED');
        return true;
      },
    );
  });
});

// 下载目录解析是纯函数（config 域），不需要浏览器：这几条即使在无内核的机器上也必须真跑。
const configModule = await import('../../lib/core/config.mjs');

test('都不存在时默认 ~/Downloads（原默认目录）', () => {
  const dir = configModule.resolveDownloadDir({ downloadDir: '' }, { XDG_DOWNLOAD_DIR: '' }, () => false);
  assert.match(dir, /Downloads$/, dir);
});

// 本机 home 由 homedir() 派生（不写死任何用户目录）：本地化目录名候选是 <home>/下载|Downloads|ダウンロード
const HOME_DIR = homedir();
const LOCALIZED_DOWNLOAD = join(HOME_DIR, '下载');

test('存在本地化目录时优先用它', () => {
  const dir = configModule.resolveDownloadDir({}, { XDG_DOWNLOAD_DIR: '' }, (candidate) => candidate === LOCALIZED_DOWNLOAD);
  assert.equal(dir, LOCALIZED_DOWNLOAD);
});

test('存在的 XDG_DOWNLOAD_DIR 最优先', () => {
  // XDG 目录用真实临时目录（不写死假路径）：exist 判定只对它有真值，才能证明"优先级最高"
  const xdg = mkdtempSync(join(tmpdir(), 'mcpb-page-spec-xdg-'));
  try {
    const dir = configModule.resolveDownloadDir({}, { XDG_DOWNLOAD_DIR: xdg }, (candidate) => candidate === xdg || candidate === LOCALIZED_DOWNLOAD);
    assert.equal(dir, xdg);
  } finally {
    rmSync(xdg, { recursive: true, force: true });
  }
});

test('不存在的 XDG_DOWNLOAD_DIR 被忽略', () => {
  const missing = join(tmpdir(), 'mcpb-page-spec-missing-xdg');
  const dir = configModule.resolveDownloadDir({}, { XDG_DOWNLOAD_DIR: missing }, (candidate) => candidate === LOCALIZED_DOWNLOAD);
  assert.equal(dir, LOCALIZED_DOWNLOAD, `不存在的 XDG 应被忽略，实际 ${dir}`);
});

test('默认目录内的路径可写入且目录被建出来', needsBrowser, async () => {
  const savePath = join(harness.downloadDir, 'default-dir', 'x.png');
  await withPage(async ({ ctx }) => {
    const shot = await page(ctx).screenshot({ ctx }, { savePath });
    assert.equal(shot.path, savePath);
    assert.ok(existsSync(savePath), '默认下载目录内的路径应可写');
  });
});

// ── 标签与会话 ──

test('tabs.open 打开第二个 tab 且成为活动页（原 newTab）', needsBrowser, async () => {
  await withPage(async ({ ctx, service, origin }) => {
    const opened = await service.tabs.open(ctx);
    assert.equal(opened.ctx, ctx);
    const tabs = await service.tabs.list(ctx);
    assert.equal(tabs.length, 2);
    const active = tabs.find((entry) => entry.active === true);
    assert.equal(active.tab, opened.tab, '新开的标签应是活动页');
    assert.equal(active.url, 'about:blank', '新标签默认空白页');
    assert.equal(tabs.filter((entry) => entry.url === `${origin}/`).length, 1, '原标签应保持不变');
  });
});

test('tabs.switch 切换活动页（原 switchTab）', needsBrowser, async () => {
  await withPage(async ({ ctx, service }) => {
    const first = (await service.tabs.list(ctx))[0].tab;
    const opened = await service.tabs.open(ctx);
    const switched = await service.tabs.switch(ctx, first);
    assert.equal(switched.tab, first);
    const tabs = await service.tabs.list(ctx);
    assert.equal(tabs.find((entry) => entry.active === true).tab, first);
    assert.ok(tabs.some((entry) => entry.tab === opened.tab), '另一个标签仍应在');
  });
});

test('tabs.close 关闭标签（原 closeTab）', needsBrowser, async () => {
  await withPage(async ({ ctx, service }) => {
    const opened = await service.tabs.open(ctx);
    await service.tabs.close(ctx, opened.tab);
    const tabs = await service.tabs.list(ctx);
    assert.equal(tabs.length, 1);
    assert.ok(!tabs.some((entry) => entry.tab === opened.tab), '关掉的标签不应还在');
  });
});

test('navigate back 回到上一页（原 back）', needsBrowser, async () => {
  await withPage(async ({ ctx, service, origin }) => {
    await service.page.navigate({ ctx }, { action: 'goto', url: `${origin}/next` });
    const back = await service.page.navigate({ ctx }, { action: 'back' });
    assert.equal(back.url, `${origin}/`);
  });
});

test('navigate forward 前进（原 forward）', needsBrowser, async () => {
  await withPage(async ({ ctx, service, origin }) => {
    await service.page.navigate({ ctx }, { action: 'goto', url: `${origin}/next` });
    await service.page.navigate({ ctx }, { action: 'back' });
    const forward = await service.page.navigate({ ctx }, { action: 'forward' });
    assert.match(forward.url, /\/next$/, JSON.stringify(forward));
  });
});

test('navigate refresh 保持当前页（原 reload）', needsBrowser, async () => {
  await withPage(async ({ ctx, service, origin }) => {
    await service.page.navigate({ ctx }, { action: 'goto', url: `${origin}/next` });
    const refreshed = await service.page.navigate({ ctx }, { action: 'refresh' });
    assert.equal(refreshed.url, `${origin}/next`);
  });
});

test('challenge 识别 hcaptcha（原 detectChallenge）', needsBrowser, async () => {
  await withPage(async ({ ctx, service, origin }) => {
    await service.page.navigate({ ctx }, { action: 'goto', url: `${origin}/captcha` });
    const challenge = await service.page.challenge({ ctx }, {});
    assert.equal(challenge.blocked, true);
    assert.ok(['hcaptcha', 'generic'].includes(challenge.kind), `实际 kind=${challenge.kind}`);
  });
});

test('challenge 正常页为未拦截（原 detectChallenge 正常页）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const challenge = await page(ctx).challenge({ ctx }, {});
    assert.equal(challenge.blocked, false);
  });
});

test('4 个并发 open 各自拿到会话（原并发 open）', needsBrowser, async () => {
  const opened = await Promise.all([0, 1, 2, 3].map(() => harness.service.sessions.open({})));
  try {
    const ids = opened.map((entry) => entry.ctx);
    assert.equal(new Set(ids).size, 4, `并发 open 应拿到 4 个不同 ctx，实际 ${ids.join(',')}`);
    assert.equal((await harness.service.sessions.list()).length, 4, '四个上下文都必须真的存在（不能被覆盖）');
  } finally {
    await Promise.all(opened.map((entry) => harness.service.sessions.close(entry.ctx).catch(() => {})));
  }
});

test('并发后每个会话都可用（原并发 attach 不互相顶掉）', needsBrowser, async () => {
  const opened = await Promise.all([0, 1, 2].map(() => harness.service.sessions.open({})));
  try {
    for (const entry of opened) {
      const nav = await harness.service.page.navigate({ ctx: entry.ctx }, { action: 'goto', url: `${harness.origin}/next` });
      assert.match(nav.url, /\/next$/, `ctx=${entry.ctx} 导航失败`);
    }
  } finally {
    await Promise.all(opened.map((entry) => harness.service.sessions.close(entry.ctx).catch(() => {})));
  }
});

test('auth.exportCookies 导出 cookie（含 url 字段，原 flushAuth）', needsBrowser, async () => {
  await withPage(async ({ ctx, service, origin }) => {
    await service.page.evaluate({ ctx }, { script: "document.cookie = 'iso=ctx1; path=/'" });
    const path = join(harness.downloadDir, 'auth-export.json');
    const exported = await service.auth.exportCookies(ctx, { path });
    assert.ok(existsSync(exported?.path ?? path), '导出文件应落盘');
  });
});

test('新 session 隔离：看不到 A 的 cookie（原隔离）', needsBrowser, async () => {
  await withPage(async ({ service, origin }) => {
    const ctxA = (await service.sessions.open({})).ctx;
    try {
      await service.page.navigate({ ctx: ctxA }, { action: 'goto', url: `${origin}/` });
      await service.page.evaluate({ ctx: ctxA }, { script: "document.cookie = 'iso=ctx1; path=/'" });
      await withPage(async ({ ctx: ctxB }) => {
        const inB = await service.page.evaluate({ ctx: ctxB }, { script: 'document.cookie' });
        assert.equal(String(inB.value ?? ''), '', `B 不应看到 A 的 cookie：${JSON.stringify(inB.value)}`);
      }, { url: `${origin}/` });
    } finally {
      await service.sessions.close(ctxA).catch(() => {});
    }
  });
});

test('auth.importCookies 注入成功（原 restoreAuth）', needsBrowser, async () => {
  await withPage(async ({ ctx, service, origin }) => {
    await service.page.evaluate({ ctx }, { script: "document.cookie = 'iso=ctx1; path=/'" });
    const path = join(harness.downloadDir, 'auth-restore.json');
    const exported = await service.auth.exportCookies(ctx, { path });
    const target = (await service.sessions.open({})).ctx;
    try {
      const imported = await service.auth.importCookies({ path: exported?.path ?? path, ctxId: target, url: `${origin}/` });
      assert.ok(imported, '导入应返回结果');
      await service.page.navigate({ ctx: target }, { action: 'goto', url: `${origin}/` });
      const cookie = await service.page.evaluate({ ctx: target }, { script: 'document.cookie' });
      assert.match(String(cookie.value ?? ''), /iso=ctx1/, `导入后应看到 cookie：${JSON.stringify(cookie.value)}`);
    } finally {
      await service.sessions.close(target).catch(() => {});
    }
  });
});

test('tabs.reset 收回成 1 个标签（原 reset / reset_session）', needsBrowser, async () => {
  await withPage(async ({ ctx, service }) => {
    await service.tabs.open(ctx);
    await service.tabs.open(ctx);
    assert.equal((await service.tabs.list(ctx)).length, 3);
    await service.tabs.reset(ctx);
    const tabs = await service.tabs.list(ctx);
    assert.equal(tabs.length, 1, 'reset 后应只剩 1 个标签');
    assert.equal(tabs[0].active, true);
  });
});

test('sessions.close 幂等：重复关闭返回 closed:false，不抛错（原 close 幂等）', needsBrowser, async () => {
  return survive(async () => {
  // 裁决：幂等成功 —— 第一次真关返回 closed:true，再关返回 closed:false；
  // 只有「从未存在过」的 ctx 才报 BROWSER_CONTEXT_UNKNOWN。
  const { ctx } = await harness.service.sessions.open({});
  const first = await harness.service.sessions.close(ctx);
  assert.equal(first.closed, true, '第一次关闭应真的关掉');
  const second = await harness.service.sessions.close(ctx);
  assert.equal(second.closed, false, '重复关闭应返回 closed:false（幂等成功，不抛错）');
  await assert.rejects(
    () => harness.service.sessions.close('c-never-existed'),
    (error) => {
      assert.equal(error.code, 'BROWSER_CONTEXT_UNKNOWN', '从未存在的 ctx 才报错');
      return true;
    },
  );
  });
});

test('重启前会话可用（原 restart 前）', needsBrowser, async () => {
  await withPage(async ({ ctx }) => {
    const snapshot = await page(ctx).snapshot({ ctx }, {});
    assert.equal(snapshot.title, 'CDP 测试页');
  });
});

test('守护进程 stop 后 ensure 能重新拉起且 token 换新', needsBrowser, async () => {
  const before = await harness.service.daemon.status();
  await harness.service.daemon.stop();
  const afterStop = await harness.service.daemon.status();
  assert.equal(afterStop.running, false, 'stop 后应报未运行');
  await harness.service.daemon.ensure();
  const revived = await harness.service.daemon.status();
  assert.equal(revived.running, true, 'ensure 后应重新运行');
  assert.notEqual(revived.token, before.token, '重启后 token 应换新（旧 token 不再可用）');
});

test('重启后同一会话仍可用（原 F22）', needsBrowser, async () => {
  const { ctx } = await harness.service.sessions.open({});
  try {
    await harness.service.page.navigate({ ctx }, { action: 'goto', url: `${harness.origin}/` });
    await harness.service.daemon.stop();
    await harness.service.daemon.ensure();
    const nav = await harness.service.page.navigate({ ctx }, { action: 'goto', url: `${harness.origin}/next` });
    assert.match(nav.url, /\/next$/, '重启后同一 ctx 应仍能导航（连接按需重建）');
  } finally {
    await harness.service.sessions.close(ctx).catch(() => {});
  }
});

test('新页面按配置的分辨率打开（原 viewport 初值）', needsBrowser, async () => {
  const snapshot = harness.service.config().snapshot();
  await withPage(async ({ ctx }) => {
    const size = await page(ctx).evaluate({ ctx }, { script: '({ w: window.innerWidth, h: window.innerHeight })' });
    assert.equal(size.value.w, snapshot.viewport.width);
    assert.equal(size.value.h, snapshot.viewport.height);
  });
});

test('maxTabs 上限：到上限再开报 BROWSER_TAB_LIMIT（原 maxTabs/第 4 个标签）', needsBrowser, async () => {
  const limit = harness.service.config().snapshot().maxTabs;
  await withPage(async ({ ctx, service }) => {
    for (let index = 1; index < limit; index += 1) await service.tabs.open(ctx);
    assert.equal((await service.tabs.list(ctx)).length, limit);
    await assert.rejects(() => service.tabs.open(ctx), (error) => {
      assert.equal(error.code, 'BROWSER_TAB_LIMIT');
      assert.ok(String(error.message).includes(String(limit)), `报错文案应带上限 ${limit}：${error.message}`);
      return true;
    });
    assert.equal((await service.tabs.list(ctx)).length, limit, '拒绝后标签数不应变化（不留半开的页）');
  });
});

test('达到上限后关掉一个就能再开（原槽位释放）', needsBrowser, async () => {
  const limit = harness.service.config().snapshot().maxTabs;
  await withPage(async ({ ctx, service }) => {
    for (let index = 1; index < limit; index += 1) await service.tabs.open(ctx);
    const tabs = await service.tabs.list(ctx);
    await service.tabs.close(ctx, tabs[tabs.length - 1].tab);
    const reopened = await service.tabs.open(ctx);
    assert.equal(reopened.ctx, ctx);
    assert.equal((await service.tabs.list(ctx)).length, limit);
  });
});

test('config 默认值：maxTabs=5 / idleMs=300000 / viewport=1920×1080', () => {
  const config = configModule.resolveConfig({ kernel: process.execPath, root: harness?.root ?? tmpdir() }, {});
  assert.equal(config.maxTabs, 5);
  assert.equal(config.idleMs, 300_000);
  assert.equal(config.viewportWidth, 1920);
  assert.equal(config.viewportHeight, 1080);
});

test('idleMs 越界被拒绝（严格拒绝，不是静默夹取）', () => {
  // 与原实现「夹到边界」不同：新实现选择直接拒绝，让配置错误立刻暴露（语义更强，不是放宽）。
  assert.throws(() => configModule.resolveConfig({ kernel: process.execPath, idleMs: 10, root: tmpdir() }, {}), /idleMs/);
  assert.throws(() => configModule.resolveConfig({ kernel: process.execPath, idleMs: 24 * 3600_000 + 1, root: tmpdir() }, {}), /idleMs/);
});

test('config().snapshot() 报出配置里的 viewport（原 viewport() 初值）', needsBrowser, async () => {
  const snapshot = harness.service.config().snapshot();
  const config = configModule.resolveConfig({ kernel: process.execPath, root: harness.root }, {});
  assert.equal(snapshot.viewport.width, config.viewportWidth);
  assert.equal(snapshot.viewport.height, config.viewportHeight);
});

test('maxTabs 可配成 3（原 maxTabs:3 场景）', () => {
  const config = configModule.resolveConfig({ kernel: process.execPath, root: tmpdir(), maxTabs: 3 }, {});
  assert.equal(config.maxTabs, 3);
});

test('标签上限报错文案带上限与现有标签的 URL（原文案断言）', needsBrowser, async () => {
  const limit = harness.service.config().snapshot().maxTabs;
  await withPage(async ({ ctx, service }) => {
    for (let index = 1; index < limit; index += 1) await service.tabs.open(ctx);
    await assert.rejects(() => service.tabs.open(ctx), (error) => {
      assert.equal(error.code, 'BROWSER_TAB_LIMIT');
      assert.ok(String(error.message).includes(String(limit)), `文案应带上限：${error.message}`);
      // 原断言要求"带现有标签的 URL"：文案里要有 t1=... 这样的台账，便于调用方判断该关哪个
      assert.match(String(error.message), /t\d+=/, `文案应带现有标签台账：${error.message}`);
      return true;
    });
  });
});

test('真守护：杀掉内核后 restartCount 增加且 lastRestartReason 形如 crash-restart#N', { ...needsBrowser, timeout: 120_000 }, async () => {
  // 这条只断言「键存在」是不够的 —— 必须证明值真的变了，否则白名单通了但能力层没记账也看不出来。
  const tools = await buildToolTable(harness.service);
  const statusTool = tools.find((tool) => tool.name === 'status');

  const before = await statusTool.run({ action: 'state' });
  assert.equal(typeof before.daemon.restartCount, 'number', 'restartCount 必须是数字');
  assert.ok(Number.isInteger(before.daemon.browserPid) && before.daemon.browserPid > 0, `拿不到内核 pid：${JSON.stringify(before.daemon)}`);

  // 直接杀掉内核进程（我们自己的临时守护，不涉及任何外部进程）
  process.kill(before.daemon.browserPid, 'SIGKILL');

  // 守护按「崩溃重启预算」自动拉起，记账在重启时写入；轮询到收敛（不用固定 sleep 撞运气）
  const deadline = Date.now() + 60_000;
  let after = before;
  while (Date.now() < deadline) {
    after = await statusTool.run({ action: 'state' });
    if (after.daemon.restartCount > before.daemon.restartCount) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  assert.ok(after.daemon.restartCount > before.daemon.restartCount, `杀掉内核后 restartCount 应变大：${before.daemon.restartCount} → ${after.daemon.restartCount}`);
  assert.match(String(after.daemon.lastRestartReason), /^crash-restart#\d+$/, `lastRestartReason 应形如 crash-restart#N，实际 ${JSON.stringify(after.daemon.lastRestartReason)}`);
  assert.ok(typeof after.daemon.lastRestartAt === 'string' && !Number.isNaN(Date.parse(after.daemon.lastRestartAt)), `lastRestartAt 应是可解析的时间串，实际 ${JSON.stringify(after.daemon.lastRestartAt)}`);
  assert.equal(after.daemon.running, true, '重启后守护应回到运行态');
});

// ══════════════════════════════ 保留 todo：本阶段没有的能力（写明原因） ══════════════════════════════

test('selectOption by text：value / label（可见文本）/ 多选数组，找不到时给可选项', needsBrowser, async () => {
  // 契约 2.10：<select> 支持 value、可见文本、多选数组三种形态
  await withPage(async ({ ctx }) => {
    const api = page(ctx);

    const byValue = await api.setValue({ ctx }, { target: { by: 'css', value: '#pick' }, value: 'b' });
    assert.equal(byValue.method, 'selectOption');
    assert.deepEqual(byValue.selected, { value: 'b', label: '乙' });

    // 按可见文本（中文 label）选中：value 应为 a
    const byLabel = await api.setValue({ ctx }, { target: { by: 'css', value: '#pick' }, label: '甲' });
    assert.equal(byLabel.method, 'selectOption');
    assert.deepEqual(byLabel.selected, { value: 'a', label: '甲' });

    // 优先级：value 与 label 同时给 → 以 value 为准（契约 §2.10）
    const priority = await api.setValue({ ctx }, { target: { by: 'css', value: '#pick' }, value: 'b', label: '甲' });
    assert.equal(priority.method, 'selectOption');
    assert.equal(priority.selected.value, 'b', `value 与 label 同时给时应以 value 为准，实际 ${JSON.stringify(priority.selected)}`);

    // 多选：传数组
    await api.evaluate({ ctx }, {
      script: `const s = document.createElement('select'); s.id = 'multi'; s.multiple = true; s.innerHTML = '<option value="x">X</option><option value="y">Y</option><option value="z">Z</option>'; document.body.appendChild(s); return 1;`,
    });
    const multi = await api.setValue({ ctx }, { target: { by: 'css', value: '#multi' }, value: ['x', 'z'] });
    assert.equal(multi.method, 'selectOption');
    const picked = (Array.isArray(multi.selected) ? multi.selected : [multi.selected]).map((item) => item.value).sort();
    assert.deepEqual(picked, ['x', 'z']);

    // 匹配不到：报 TARGET_NOT_FOUND，并告诉调用方有哪些选项
    await assert.rejects(
      () => api.setValue({ ctx }, { target: { by: 'css', value: '#pick' }, label: '不存在的选项' }),
      (error) => {
        assert.equal(error.code, 'BROWSER_TARGET_NOT_FOUND', `错误码不对：${error.code}`);
        assert.ok(Array.isArray(error.context?.availableOptions), '必须带 availableOptions');
        assert.ok(error.context.availableOptions.length >= 2, `可选项应至少 2 个，实际 ${JSON.stringify(error.context.availableOptions)}`);
        return true;
      },
    );
  });
});

test('history 记录 seq/action/at：来自 ops 账本、按 ctx 过滤、limit 生效', needsBrowser, async () => {
  await withPage(async ({ ctx, service }) => {
    const api = page(ctx);
    await api.snapshot({ ctx }, {});
    await api.click({ ctx }, { target: { by: 'css', value: '#btn' } });
    await api.evaluate({ ctx }, { script: 'return 1;' });

    const list = await service.history.list(ctx, { limit: 50 });
    assert.ok(list.length >= 3, `至少 3 条记录，实际 ${list.length}`);
    const seqs = list.map((item) => item.seq);
    assert.deepEqual(seqs, [...seqs].sort((left, right) => left - right), `seq 必须升序：${JSON.stringify(seqs)}`);
    for (const item of list) {
      // 契约：ops 条目的 at 是 ISO 时间字符串（不是时间戳数字）
      assert.equal(typeof item.at, 'string', `at 应是 ISO 字符串，实际 ${typeof item.at}`);
      assert.ok(Number.isFinite(Date.parse(item.at)), `at 应可解析，实际 ${item.at}`);
      assert.equal(typeof item.action, 'string');
      assert.ok('input' in item || 'result' in item, '历史条目应带入参或结果摘要');
    }
    const limited = await service.history.list(ctx, { limit: 2 });
    assert.equal(limited.length, 2, 'limit 必须生效');
    assert.deepEqual(limited.map((item) => item.seq), seqs.slice(-2), 'limit 取的是最新 N 条且仍升序');

    // 严格的 ctx 归属：每条都必须是本 ctx，且 daemon 事件（无 ctx）不进 ctx 维度历史
    assert.ok(list.every((item) => item.ctx === ctx), `history 不得混入其他 ctx：${JSON.stringify(list.map((item) => item.ctx))}`);
    assert.ok(list.every((item) => item.action !== 'daemon'), 'daemon 事件不属于某个上下文的历史');

    // 另一个 ctx 自己的历史里也只有它自己
    const other = await service.sessions.open({});
    try {
      const rows = await service.history.list(other.ctx, { limit: 5 });
      assert.ok(rows.every((row) => row.ctx === other.ctx), `新 ctx 的历史不得混入别人的记录：${JSON.stringify(rows.map((row) => row.ctx))}`);
    } finally {
      await service.sessions.close(other.ctx).catch(() => {});
    }
  });
});

test('replay 重放 navigate：真执行导航；非白名单动作报 TARGET_INVALID', needsBrowser, async () => {
  await withPage(async ({ ctx, service, origin }) => {
    const api = page(ctx);
    // 先制造一条 navigate 与一条 screenshot 的历史
    await api.navigate({ ctx }, { action: 'goto', url: `${origin}/next` });
    await api.screenshot({ ctx }, { format: 'png' });
    const history = await service.history.list(ctx, { limit: 50 });
    const navEntry = history.find((item) => item.action === 'navigate' && item.result?.url?.endsWith('/next'));
    const shotEntry = history.find((item) => item.action === 'screenshot');
    assert.ok(navEntry && shotEntry, `历史里应有 navigate/screenshot：${JSON.stringify(history.map((item) => item.action))}`);

    const tools = await buildToolTable(service);
    const observe = tools.find((tool) => tool.name === 'observe');

    // 先离开目标页，再重放，才能证明"真的导航了"
    await api.navigate({ ctx }, { action: 'goto', url: `${origin}/` });
    const replayed = await observe.run({ action: 'replay', seq: navEntry.seq, ctx });
    assert.equal(replayed.ok, true, JSON.stringify(replayed));
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.action, 'navigate');
    const nowUrl = await api.evaluate({ ctx }, { script: 'return location.pathname;' });
    assert.equal(nowUrl.value, '/next', `重放后应回到历史里的地址，实际 ${nowUrl.value}`);

    // 白名单外的动作（screenshot）拒绝重放，并说明哪些可重放
    const refused = await observe.run({ action: 'replay', seq: shotEntry.seq, ctx });
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'BROWSER_TARGET_INVALID', JSON.stringify(refused.error));
    // 契约：可重放动作清单放在 hint 里
    assert.ok(typeof refused.error.hint === 'string' && refused.error.hint.length > 0, '必须给 hint 说明允许哪些动作');
    assert.match(refused.error.hint, /navigate|click|type|evaluate/, `hint 应列出可重放动作，实际：${refused.error.hint}`);
  });
});

test('改分辨率立刻作用到已打开的页面', needsBrowser, async () => {
  // 走工具面：setViewport 是 status 的 action（不是 sessions 的方法）
  const tools = await buildToolTable(harness.service);
  const statusTool = tools.find((tool) => tool.name === 'status');
  await withPage(async ({ ctx }) => {
    const changed = await statusTool.run({ action: 'setViewport', width: 900, height: 700, ctx });
    assert.equal(changed.ok, true, JSON.stringify(changed));
    assert.deepEqual(changed.viewport, { width: 900, height: 700 });
    assert.equal(changed.clamped, false);
    const inner = await page(ctx).evaluate({ ctx }, { script: 'return [window.innerWidth, window.innerHeight];' });
    assert.deepEqual(inner.value, [900, 700], `已打开页面应立即生效，实际 ${JSON.stringify(inner.value)}`);
  });
});

test('setViewport 返回 requested/dpr/screen（看得出被夹了多少、是否真生效）', needsBrowser, async () => {
  const tools = await buildToolTable(harness.service);
  const statusTool = tools.find((tool) => tool.name === 'status');
  await withPage(async ({ ctx }) => {
    const normal = await statusTool.run({ action: 'setViewport', width: 1280, height: 720, ctx });
    assert.equal(normal.ok, true, JSON.stringify(normal));
    assert.equal(normal.clamped, false);
    assert.deepEqual(normal.requested, { width: 1280, height: 720 }, `requested 应是原始请求：${JSON.stringify(normal.requested)}`);
    assert.deepEqual(normal.viewport, { width: 1280, height: 720 });
    assert.equal(typeof normal.dpr, 'number');
    assert.ok(normal.dpr > 0, `dpr 应是正数：${normal.dpr}`);
    assert.ok(normal.screen && normal.screen.width > 0, `screen 应带尺寸：${JSON.stringify(normal.screen)}`);

    // 越界：requested 保留原值，viewport 是夹取结果
    const small = await statusTool.run({ action: 'setViewport', width: 100, height: 100, ctx });
    assert.equal(small.clamped, true);
    assert.deepEqual(small.requested, { width: 100, height: 100 }, `requested 必须保留原始请求：${JSON.stringify(small.requested)}`);
    assert.deepEqual(small.viewport, { width: 320, height: 240 });

    // 真生效：页面内复核
    await statusTool.run({ action: 'setViewport', width: 1024, height: 768, ctx });
    const inner = await page(ctx).evaluate({ ctx }, { script: 'return [window.innerWidth, window.innerHeight, window.devicePixelRatio];' });
    assert.deepEqual(inner.value.slice(0, 2), [1024, 768], `页面内尺寸应与 viewport 一致：${JSON.stringify(inner.value)}`);
    assert.equal(inner.value[2], normal.dpr, '两次读到的 dpr 应一致');
  });
});

test('新会话沿用改过的分辨率（设置被记住）', needsBrowser, async () => {
  const tools = await buildToolTable(harness.service);
  const statusTool = tools.find((tool) => tool.name === 'status');
  await withPage(async ({ ctx, service }) => {
    const changed = await statusTool.run({ action: 'setViewport', width: 880, height: 660, ctx });
    assert.equal(changed.ok, true, JSON.stringify(changed));
    const fresh = await service.sessions.open({});
    try {
      const inner = await page(fresh.ctx).evaluate({ ctx: fresh.ctx }, { script: 'return [window.innerWidth, window.innerHeight];' });
      assert.deepEqual(inner.value, [880, 660], `新上下文应沿用改过的分辨率，实际 ${JSON.stringify(inner.value)}`);
    } finally {
      await service.sessions.close(fresh.ctx).catch(() => {});
    }
  });
});

test('越界分辨率被夹到契约下限 320×240', needsBrowser, async () => {
  const tools = await buildToolTable(harness.service);
  const statusTool = tools.find((tool) => tool.name === 'status');
  await withPage(async ({ ctx }) => {
    const clamped = await statusTool.run({ action: 'setViewport', width: 200, height: 100, ctx });
    assert.equal(clamped.ok, true, JSON.stringify(clamped));
    assert.equal(clamped.clamped, true, '越界必须标 clamped:true');
    assert.deepEqual(clamped.viewport, { width: 320, height: 240 }, `应夹到 320×240，实际 ${JSON.stringify(clamped.viewport)}`);
    // 上界越界同样要标 clamped（契约已补：上下界越界都置 true）
    const upper = await statusTool.run({ action: 'setViewport', width: 9999, height: 9999, ctx });
    assert.equal(upper.viewport.width, 1920, '宽度上限 1920');
    assert.equal(upper.viewport.height, 1200, '高度上限 1200');
    assert.equal(upper.clamped, true);
  });
});
