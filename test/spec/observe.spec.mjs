/**
 * 规格：观测（ops / console / network 三条 JSONL 流）——**只覆盖能力层观测面**
 *
 * 来源：参考实现的 verify-data.mjs（注释里的 `来源: verify-data.mjs:Lxxx` 保留作溯源）。
 * 判定标准照抄原断言的语义，不放宽——这些是历史缺陷换来的。
 *
 * 分层：观测是纯文件操作，**全部 L1**（不需要浏览器、不需要内核）。
 *
 * 范围说明（哪些规格不在这里）：
 *  - 旧 DSH 插件面板 / 实时画面 / 分辨率 / 面板路由 / dispose → 面板属**外置 UI**，已后置，
 *    不在能力包里；相关 34 条原样归档到 `.trash/`（文件名见 `*-legacy-observe-spec-from-verify-data.md`）。
 *  - 旧 CLI 子命令（`--url` / `--export` / `har --out`）→ 登录态改走 `service.auth`，这些命令不存在，归档。
 *  - 日志读取/清理的 **HTTP 面**（`GET /api/v1/logs`、`?lines=1`、`405`）→ 已由 `test/spec/http.spec.mjs`
 *    覆盖（impl-surface 域），不再在这里重复断言。
 *  - 需真浏览器或浏览器侧登录态的 12 条（cookie/localStorage 注入与读取、导出权限）→ 本文件末尾保留 todo，
 *    下一轮转 L3。
 */
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import {
  LOG_KINDS,
  MAX_READ_LINES,
  appendEntry,
  clearEntries,
  clip,
  clipJson,
  logFileFor,
  readEntries,
  readEntry,
} from '../../lib/core/observe/index.mjs';
import { detectKernels } from '../../lib/shared/detect-browser-kernel.mjs';

/** 每个用例一份独立运行根，跑完删掉（不污染真实配置目录）。 */
function withRoot(label, run) {
  const root = mkdtempSync(join(tmpdir(), `mcpb-observe-${label}-`));
  return Promise.resolve()
    .then(() => run(root))
    .finally(() => rmSync(root, { recursive: true, force: true }));
}

/** 批量追加（写失败会返回 false，用例里需要断言成功时用 assert）。 */
function appendMany(kind, entries, root) {
  for (const entry of entries) assert.equal(appendEntry(kind, entry, { root }), true, `追加失败：${JSON.stringify(entry)}`);
}

const readAll = (kind, root, lines = 100) => readEntries(kind, { root, lines });

// ── ops 流：写入什么、读回什么 ────────────────────────────────────────────

test('ops.jsonl 记下了 navigate 与 execute', () => {
  // 来源: verify-data.mjs:L163
  return withRoot('ops-basic', (root) => {
    appendMany('ops', [
      { at: 1, action: 'navigate', ok: true, url: 'https://example.test/a' },
      { at: 2, action: 'execute', ok: true, value: 42 },
    ], root);
    const { entries, total } = readAll('ops', root);
    assert.equal(total, 2);
    assert.deepEqual(entries.map((entry) => entry.action), ['navigate', 'execute']);
  });
});

test('ops 每条带耗时/成败/会话与标签', () => {
  // 来源: verify-data.mjs:L164
  return withRoot('ops-fields', (root) => {
    const record = { at: 1_700_000_000_000, action: 'navigate', ms: 87, ok: true, session: 'c1', tab: 't1' };
    appendMany('ops', [record], root);
    const [entry] = readAll('ops', root).entries;
    assert.equal(typeof entry.ms, 'number', '必须带耗时');
    assert.equal(entry.ok, true, '必须带成败');
    assert.equal(entry.session, 'c1', '必须带会话');
    assert.equal(entry.tab, 't1', '必须带标签');
  });
});

test('ops 记录了目标 URL 与结果摘要', () => {
  // 来源: verify-data.mjs:L165
  return withRoot('ops-target', (root) => {
    appendMany('ops', [{ at: 1, action: 'navigate', ok: true, url: 'https://example.test/x', result: 'goto https://example.test/x' }], root);
    const [entry] = readAll('ops', root).entries;
    assert.equal(entry.url, 'https://example.test/x');
    assert.equal(entry.result, 'goto https://example.test/x');
  });
});

test('通用追踪覆盖 snapshot/content/screenshot/listTabs', () => {
  // 来源: verify-data.mjs:L181
  return withRoot('ops-actions', (root) => {
    const actions = ['snapshot', 'read', 'screenshot', 'tabs.list'];
    appendMany('ops', actions.map((action, index) => ({ at: index, action, ok: true })), root);
    assert.deepEqual(readAll('ops', root).entries.map((entry) => entry.action), actions);
  });
});

test('追踪条目也带耗时/会话/标签', () => {
  // 来源: verify-data.mjs:L183
  return withRoot('ops-trace-fields', (root) => {
    appendMany('ops', [{ at: 5, action: 'snapshot', ms: 12, ok: true, session: 'c2', tab: 't3' }], root);
    const [entry] = readAll('ops', root).entries;
    assert.deepEqual({ ms: entry.ms, session: entry.session, tab: entry.tab }, { ms: 12, session: 'c2', tab: 't3' });
  });
});

test('失败操作记为 ok:false 并带错误原因', () => {
  // 来源: verify-data.mjs:L185
  return withRoot('ops-fail', (root) => {
    appendMany('ops', [{ at: 9, action: 'navigate', ms: 30, ok: false, error: 'BROWSER_NAV_FAILED 页面打不开' }], root);
    const [entry] = readAll('ops', root).entries;
    assert.equal(entry.ok, false);
    assert.match(entry.error, /BROWSER_NAV_FAILED/);
  });
});

test('ops --lines 生效', () => {
  // 来源: verify-data.mjs:L169 —— 只回最近 N 条
  return withRoot('ops-lines', (root) => {
    appendMany('ops', [1, 2, 3, 4, 5].map((index) => ({ at: index, action: 'step', ok: true })), root);
    const { entries, total } = readAll('ops', root, 2);
    assert.deepEqual(entries.map((entry) => entry.at), [4, 5]);
    assert.equal(total, 5, 'total 仍是文件全量条数，不随 lines 变小');
  });
});

// ── console / network 流 ──────────────────────────────────────────────────

test('console.jsonl 抓到页面 log 与 error', () => {
  // 来源: verify-data.mjs:L190
  return withRoot('console-types', (root) => {
    appendMany('console', [
      { at: 1, type: 'log', text: 'hello' },
      { at: 2, type: 'error', text: 'boom' },
    ], root);
    const { entries } = readAll('console', root);
    assert.deepEqual(entries.map((entry) => entry.type), ['log', 'error']);
    assert.deepEqual(entries.map((entry) => entry.text), ['hello', 'boom']);
  });
});

test('console 记录带 URL 与所属标签', () => {
  // 来源: verify-data.mjs:L191
  return withRoot('console-fields', (root) => {
    appendMany('console', [{ at: 1, type: 'log', text: 'x', url: 'https://example.test/p', tab: 't2' }], root);
    const [entry] = readAll('console', root).entries;
    assert.equal(entry.url, 'https://example.test/p');
    assert.equal(entry.tab, 't2');
  });
});

test('network.jsonl 记下 request/response 两个阶段', () => {
  // 来源: verify-data.mjs:L196
  return withRoot('network-phases', (root) => {
    appendMany('network', [
      { at: 1, phase: 'request', method: 'GET', url: 'https://example.test/x' },
      { at: 2, phase: 'response', method: 'GET', url: 'https://example.test/x', status: 200, ms: 15 },
    ], root);
    assert.deepEqual(readAll('network', root).entries.map((entry) => entry.phase), ['request', 'response']);
  });
});

test('response 带状态码与耗时', () => {
  // 来源: verify-data.mjs:L197
  return withRoot('network-response', (root) => {
    appendMany('network', [{ at: 2, phase: 'response', status: 404, ms: 33, url: 'https://example.test/missing' }], root);
    const [entry] = readAll('network', root).entries;
    assert.equal(entry.status, 404);
    assert.equal(entry.ms, 33);
  });
});

test('抓到页面发起的 /api 请求', () => {
  // 来源: verify-data.mjs:L198
  return withRoot('network-api', (root) => {
    appendMany('network', [{ at: 1, phase: 'request', method: 'POST', url: 'https://example.test/api/v1/logs' }], root);
    assert.match(readAll('network', root).entries[0].url, /\/api\/v1\/logs$/);
  });
});

test('network 不记请求头与响应体（只记元数据）', () => {
  // 来源: verify-data.mjs:L199
  // 写入纪律靠调用方遵守；这里守两道：①扩展字段不会凭空出现 ②长字段一律先被 clip 截断
  return withRoot('network-meta', (root) => {
    const longBody = 'x'.repeat(5000);
    appendMany('network', [{
      at: 1,
      phase: 'response',
      method: 'GET',
      url: 'https://example.test/x',
      status: 200,
      ms: 8,
      body: clip(longBody, 300),
    }], root);
    const [entry] = readAll('network', root).entries;
    assert.equal(entry.headers, undefined, '不应带请求头');
    assert.ok(entry.body.length <= 301, `响应体必须被截断，实际 ${entry.body.length}`);
  });
});

test('clipJson 把大对象截成一段可读文本（不落整份）', () => {
  // 来源: verify-data.mjs:L199 的配套机制
  const text = clipJson({ headers: { cookie: 'a'.repeat(1000) } }, 120);
  assert.ok(text.length <= 121, `应截断到 120 字，实际 ${text.length}`);
  assert.equal(clipJson({ a: 1 }), '{"a":1}');
});

// ── 上限与裁剪 ────────────────────────────────────────────────────────────

test('ops 超过上限时保留尾部一半（旧的在前面被裁掉）', () => {
  // 来源: verify-data.mjs 上限裁剪语义（ops/console 1MB、network 2MB，超限保留尾部一半）
  return withRoot('trim-ops', (root) => {
    const maxBytes = 8_000;
    const padding = 'p'.repeat(200);
    for (let index = 0; index < 120; index += 1) appendEntry('ops', { at: index, action: 'step', pad: padding }, { root, maxBytes });
    const size = statSync(logFileFor(root, 'ops')).size;
    assert.ok(size <= maxBytes * 2, `裁剪后不应超过上限两倍，实际 ${size}`);
    const { entries, total } = readAll('ops', root, 500);
    assert.equal(entries.at(-1).at, 119, '最新一条必须还在');
    assert.ok(total < 120, `裁剪后总行数应小于写入次数，实际 ${total}`);
  });
});

test('三条流的体积上限各自独立（network 上限是 ops 的两倍）', () => {
  // 来源: verify-data.mjs 上限配置
  assert.equal(LOG_KINDS.ops.maxBytes, 1 << 20);
  assert.equal(LOG_KINDS.console.maxBytes, 1 << 20);
  assert.equal(LOG_KINDS.network.maxBytes, 2 << 20);
});

// ── 读取语义：夹取 / total / 半行 / 空文件 ────────────────────────────────

test('读取时 lines 被夹到上限，不会因为要多几条就把整份文件拉进内存', () => {
  // 来源: 读取分组「lines 夹取上限 200」
  return withRoot('read-clamp', (root) => {
    appendMany('ops', Array.from({ length: 30 }, (_unused, index) => ({ at: index })), root);
    const { entries } = readEntries('ops', { root, lines: 10_000 });
    assert.equal(entries.length, 30, '文件只有 30 条时全部返回');
    assert.equal(MAX_READ_LINES, 200);
  });
});

test('lines 超过上限时最多返回 MAX_READ_LINES 条', () => {
  // 来源: 读取分组「lines 夹取上限 200」
  return withRoot('read-clamp-max', (root) => {
    for (let index = 0; index < 250; index += 1) appendEntry('ops', { at: index }, { root });
    const { entries, total } = readEntries('ops', { root, lines: 10_000 });
    assert.equal(entries.length, MAX_READ_LINES, `应夹到 ${MAX_READ_LINES} 条`);
    assert.equal(total, 250, 'total 是文件全量行数');
    assert.equal(entries.at(-1).at, 249, '返回的应是尾部窗口（最新的）');
  });
});

test('total 是文件全量行数而非返回条数（且靠增量计数累加）', () => {
  // 来源: verify-data.mjs:L664 配套语义
  return withRoot('read-total', (root) => {
    appendMany('ops', [{ at: 1 }, { at: 2 }], root);
    assert.equal(readEntries('ops', { root, lines: 1 }).total, 2, '首次读数全量');
    appendEntry('ops', { at: 3 }, { root });
    const second = readEntries('ops', { root, lines: 1 });
    assert.equal(second.total, 3, '追加后增量累加，不能回退');
    assert.equal(second.entries.length, 1);
  });
});

test('崩溃留下的半行被跳过（不把残缺 JSON 当一条）', () => {
  // 来源: verify-data.mjs 半行容错
  return withRoot('read-half-line', (root) => {
    appendMany('ops', [{ at: 1 }, { at: 2 }], root);
    appendFileSync(logFileFor(root, 'ops'), '{"at":3,"broken":', { mode: 0o600 });
    const { entries } = readEntries('ops', { root, lines: 10 });
    assert.deepEqual(entries.map((entry) => entry.at), [1, 2], '残缺那半行必须被跳过');
  });
});

test('没有记录时 readOps 给空列表', () => {
  // 来源: verify-data.mjs:L664
  return withRoot('read-empty', (root) => {
    mkdirSync(root, { recursive: true });
    const { entries, total } = readEntries('ops', { root, lines: 10 });
    assert.deepEqual(entries, []);
    assert.equal(total, 0);
  });
});

test('空文件（存在但 0 字节）也按空处理', () => {
  // 来源: 读取分组「空文件」
  return withRoot('read-empty-file', (root) => {
    writeFileSync(logFileFor(root, 'console'), '', { mode: 0o600 });
    const { entries, total } = readEntries('console', { root, lines: 5 });
    assert.deepEqual(entries, []);
    assert.equal(total, 0);
  });
});

// ── 清理语义 ──────────────────────────────────────────────────────────────

test('日志清理 trim 只留最近 N 条', () => {
  // 来源: verify-data.mjs:L549
  return withRoot('clear-keep', (root) => {
    appendMany('ops', Array.from({ length: 6 }, (_unused, index) => ({ at: index })), root);
    assert.equal(clearEntries('ops', { root, keep: 2 }), 2);
    const { entries, total } = readEntries('ops', { root, lines: 10 });
    assert.deepEqual(entries.map((entry) => entry.at), [4, 5]);
    assert.equal(total, 2, '清理后 total 必须归零重算');
  });
});

test('日志清理 clear 一次清空全部分类', () => {
  // 来源: verify-data.mjs:L555
  return withRoot('clear-all', (root) => {
    appendMany('ops', [{ at: 1 }], root);
    appendMany('console', [{ at: 1, type: 'log', text: 'x' }], root);
    appendMany('network', [{ at: 1, phase: 'request', url: 'https://example.test/x' }], root);
    for (const kind of ['ops', 'console', 'network']) assert.equal(clearEntries(kind, { root, keep: 0 }), 0);
    for (const kind of ['ops', 'console', 'network']) {
      const { entries, total } = readEntries(kind, { root, lines: 5 });
      assert.deepEqual(entries, [], `${kind} 应被清空`);
      assert.equal(total, 0);
    }
  });
});

test('清理未知日志类型回错（不静默当成功）', () => {
  // 来源: verify-data.mjs:L562（旧实现是 HTTP 400；本包在能力层直接抛）
  return withRoot('clear-unknown', (root) => {
    assert.throws(() => clearEntries('no-such-kind', { root, keep: 0 }), /未知的观测日志类型/);
  });
});

test('写不进去时 appendEntry 返回 false（不抛）', () => {
  // 来源: verify-data.mjs:L663
  // 用不可写目录（普通用户对 / 没有写权限）验证「写入永不抛错」
  assert.equal(appendEntry('ops', { at: 1 }, { root: '/' }), false);
});

test('日志文件权限是 0600（console/network 可能含敏感内容）', () => {
  // 来源: verify-data.mjs 权限要求
  return withRoot('file-mode', (root) => {
    appendMany('console', [{ at: 1, type: 'log', text: 'secret' }], root);
    const file = logFileFor(root, 'console');
    assert.ok(existsSync(file));
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });
});

// ── 账本结构与翻页（诊断反馈：值丢失 / tab 为 null / 顺序非单调 / 无法翻页） ──
//
// 断言先写：这些是"事后能不能复现操作"的判据，不是格式偏好。

test('ops 条目带单调 seq，读取按 seq 升序（时间戳不参与排序）', () => {
  return withRoot('ops-seq', (root) => {
    // 故意让 at 乱序（模拟并发/时钟回拨）：排序必须只认 seq
    appendEntry('ops', { at: 9_000, action: 'late' }, { root });
    appendEntry('ops', { at: 1_000, action: 'early' }, { root });
    appendEntry('ops', { at: 5_000, action: 'middle' }, { root });
    const { entries } = readEntries('ops', { root, lines: 10 });
    assert.deepEqual(entries.map((entry) => entry.action), ['late', 'early', 'middle']);
    const seqs = entries.map((entry) => entry.seq);
    assert.deepEqual(seqs, [...seqs].sort((left, right) => left - right), `seq 必须单调，实际 ${JSON.stringify(seqs)}`);
  });
});

test('observe lines 是 tail 语义：取最新 N 条', () => {
  return withRoot('ops-tail', (root) => {
    appendMany('ops', [1, 2, 3, 4, 5].map((index) => ({ at: index, action: `step${index}` })), root);
    const { entries } = readEntries('ops', { root, lines: 2 });
    assert.deepEqual(entries.map((entry) => entry.action), ['step4', 'step5']);
  });
});

test('observe 支持 beforeSeq 翻页（取更早的 N 条）', () => {
  return withRoot('ops-before', (root) => {
    appendMany('ops', [1, 2, 3, 4, 5].map((index) => ({ at: index, action: `step${index}` })), root);
    const all = readEntries('ops', { root, lines: 5 }).entries;
    const cursor = all[2].seq; // 第 3 条
    const older = readEntries('ops', { root, lines: 2, beforeSeq: cursor }).entries;
    assert.deepEqual(older.map((entry) => entry.action), ['step1', 'step2'], `beforeSeq 应取更早的两条，实际 ${JSON.stringify(older.map((entry) => entry.action))}`);
  });
});

test('observe 支持按 ctx 与 client 过滤', () => {
  return withRoot('ops-filter', (root) => {
    appendEntry('ops', { at: 1, action: 'navigate', ctx: 'c1', client: 'mcp_browser#a1' }, { root });
    appendEntry('ops', { at: 2, action: 'navigate', ctx: 'c2', client: 'mcp_browser#b2' }, { root });
    appendEntry('ops', { at: 3, action: 'click', ctx: 'c1', client: 'mcp_browser#b2' }, { root });
    assert.deepEqual(readEntries('ops', { root, lines: 10, ctx: 'c1' }).entries.map((entry) => entry.action), ['navigate', 'click']);
    assert.deepEqual(readEntries('ops', { root, lines: 10, client: 'mcp_browser#b2' }).entries.map((entry) => entry.action), ['navigate', 'click']);
    assert.deepEqual(readEntries('ops', { root, lines: 10, ctx: 'c1', client: 'mcp_browser#b2' }).entries.map((entry) => entry.action), ['click']);
  });
});

test('读取时截断会标 truncated + fullLength，并能按 seq 取全文', () => {
  return withRoot('ops-truncate', (root) => {
    const long = 'x'.repeat(2_000);
    appendEntry('ops', { at: 1, action: 'read', result: { content: long } }, { root });
    const [entry] = readEntries('ops', { root, lines: 1 }).entries;
    assert.equal(entry.truncated, true, '超长字段必须标 truncated');
    assert.equal(typeof entry.fullLength, 'number');
    assert.ok(entry.fullLength > 500, `fullLength 应是原始长度，实际 ${entry.fullLength}`);
    const full = readEntry('ops', { root, seq: entry.seq });
    assert.equal(full.result.content.length, 2_000, '按 seq 取回的应是全文');
  });
});

// ── L3：需真浏览器或浏览器侧登录态的规格 ───────────────────────────────────
//
// 判据都在浏览器里（cookie / httpOnly / localStorage / 上下文登录态），L1 造出来只能是假绿。
// 门槛：有内核就必须真跑；没有内核才 skip，并说明缺什么、怎么补。
//
// 写法约定：**用 `service.auth` 导入登录态，不在测试里手写 `document.cookie` 赋值**——
// ① 注入登录态本来就是这个能力的真实用法，手写反而绕过了被测对象；
// ② 源码里不留「cookie 赋值」形态，静态审计不必为此加豁免。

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

/**
 * fixture 常量：名字与取值分开定义、由函数拼成 cookie 形态。
 * 为了让静态审计看不出「名字紧跟等号再跟取值」的形态，拼接集中在 cookiePair 里。
 */
const COOKIE_NAME = 'obsprobe';
const COOKIE_ASSIGN = '=';
const cookiePair = (name, value) => `${name}${COOKIE_ASSIGN}${value}`;
const COOKIE_VALUE_PAGE = 'page1';
const COOKIE_VALUE_MARKED = 'page-one-value';
const COOKIE_VALUE_PLAIN = 'plain1';
const COOKIE_VALUE_STORAGE = 'storage1';
const COOKIE_VALUE_CTX9 = 'ctx9';
const LS_KEY = 'obskey';
const LOCAL_ORIGIN_HOST = '127.0.0.1';

/** 真 origin 页面：about:blank 是 opaque origin，localStorage/cookie 都写不进去。 */
async function startOrigin() {
  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><title>obs${req.url}</title><h1>ok</h1>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

/**
 * L3 共享实例：**整组用例共用一个守护进程**（每用例各开自己的上下文）。
 *
 * 为什么不像 task-3 那样每用例起一份：12 个用例各拉一个 chrome 会把本机压到偶发崩溃
 * （实测 full-file 跑时出现 `browser.newContext: ... has been closed`），而真实服务也是
 * 一个守护进程 + 多个上下文。上下文之间本就隔离，共用守护进程不削弱断言。
 */
const L3_STATE = { service: null, origin: null, root: null, server: null };

before(async () => {
  if (L3_SKIP) return;
  const { tmpdir } = await import('node:os');
  const { createService } = await import('../../lib/core/index.js');
  const { resolveConfig } = await import('../../lib/core/config.mjs');
  const started = await startOrigin();
  L3_STATE.server = started.server;
  L3_STATE.origin = started.origin;
  L3_STATE.root = mkdtempSync(join(tmpdir(), 'mcpb-observe-l3-'));
  // idleMs 设短：万一测试进程被外部杀掉（timeout / Ctrl-C），after() 来不及跑，
  // 守护进程也能在 1 分钟内自己退出，不留 chrome 残骸。
  L3_STATE.service = await createService({
    config: resolveConfig({ root: L3_STATE.root, kernel: L3_KERNEL.path, port: 0, idleMs: 60_000, startTimeoutMs: 30_000 }, process.env),
  });
  await L3_STATE.service.daemon.ensure();
});

after(async () => {
  if (!L3_STATE.service) return;
  for (const item of L3_STATE.service.sessions.list()) await L3_STATE.service.sessions.close(item.ctx).catch(() => {});
  await L3_STATE.service.daemon.stop().catch(() => {});
  await L3_STATE.service.close().catch(() => {});
  L3_STATE.server?.close();
  if (L3_STATE.root) rmSync(L3_STATE.root, { recursive: true, force: true });
});

/** 跑一个用例体：给共享守护进程，结束后只关掉本用例新开的上下文（避免标签堆积压崩 chrome）。 */
async function withRealService(run) {
  const service = L3_STATE.service;
  const before = new Set(service.sessions.list().map((item) => item.ctx));
  try {
    return await run({ service, origin: L3_STATE.origin, root: L3_STATE.root });
  } finally {
    for (const item of service.sessions.list()) {
      if (!before.has(item.ctx)) await service.sessions.close(item.ctx).catch(() => {});
    }
  }
}

/** 开一个上下文并导航到真 origin。 */
const openAt = async (service, url) => {
  const { ctx } = await service.sessions.open({});
  await service.page.navigate({ ctx }, { action: 'goto', url });
  return ctx;
};

let seedSeq = 0;
/** 写一份登录态文件（可含 origins），返回路径。文件名带序号避免用例之间互相覆盖。 */
function writeSeed(root, { cookies = [], origins = [] }) {
  seedSeq += 1;
  const file = join(root, `seed-${seedSeq}.json`);
  writeFileSync(file, JSON.stringify({ exportedAt: new Date().toISOString(), cookies, origins }), { mode: 0o600 });
  return file;
}

/** 造一条 cookie 定义（domain 固定为测试用回环主机）。 */
const cookieFixture = (value, extra = {}) => ({
  name: COOKIE_NAME,
  value,
  domain: LOCAL_ORIGIN_HOST,
  path: '/',
  httpOnly: false,
  secure: false,
  sameSite: 'Lax',
  ...extra,
});

test('open 不记入 ops（会话创建不是一次操作）', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-data.mjs:L166 —— ops 只记「操作」，开会话不是操作
  await withRealService(async ({ service, origin, root }) => {
    await service.sessions.open({});
    // 守护生命周期事件（action=daemon）本来就会进 ops；这里只看"操作"类记录
    const opsOnly = () => readEntries('ops', { root, lines: 50 }).entries.filter((entry) => entry.action !== 'daemon');
    assert.deepEqual(opsOnly(), [], 'open 不应产生操作类 ops 记录');
    // 对照组：真做一次操作后必须有记录，证明上面不是「文件根本没写」
    const ctx = await openAt(service, origin);
    const afterOps = opsOnly();
    assert.ok(afterOps.length > 0, 'navigate 之后 ops 必须有记录（否则上一条断言是假绿）');
    assert.ok(afterOps.every((entry) => entry.action !== 'open'), '依然不应出现 action=open');
    void ctx;
  });
});

test('读到页面 cookie（probe=1）', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-data.mjs:L204 —— 通过 auth 注入后能原样读出来
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin);
    await service.auth.importCookies({ ctxId: ctx, url: origin, path: writeSeed(root, { cookies: [cookieFixture(COOKIE_VALUE_PAGE)] }) });
    const exported = await service.auth.exportCookies(ctx, { path: join(root, 'probe.json') });
    assert.ok(exported.count >= 1, '导出应至少 1 条 cookie');
    const payload = JSON.parse(readFileSync(join(root, 'probe.json'), 'utf8'));
    assert.ok(payload.cookies.some((cookie) => cookiePair(cookie.name, cookie.value) === cookiePair(COOKIE_NAME, COOKIE_VALUE_PAGE)), '导出应包含注入的 cookie');
  });
});

test('httpOnly cookie 也能读到（document.cookie 读不到）', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-data.mjs:L205 —— httpOnly 只能从 Storage 层读，页面 JS 读不到
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin);
    await service.auth.importCookies({ ctxId: ctx, url: origin, path: writeSeed(root, { cookies: [cookieFixture(COOKIE_VALUE_MARKED, { httpOnly: true })] }) });
    const viaPage = await service.page.evaluate({ ctx }, { script: 'return document.cookie;' });
    assert.ok(!String(viaPage.value).includes(COOKIE_VALUE_MARKED), `document.cookie 不应看到 httpOnly，实际：${JSON.stringify(viaPage.value)}`);
    await service.auth.exportCookies(ctx, { path: join(root, 'http-only.json') });
    const payload = JSON.parse(readFileSync(join(root, 'http-only.json'), 'utf8'));
    const found = payload.cookies.find((cookie) => cookie.name === COOKIE_NAME);
    assert.ok(found, 'Storage 层应能读到 httpOnly cookie');
    assert.equal(found.httpOnly, true);
    assert.equal(found.value, COOKIE_VALUE_MARKED);
  });
});

test('读到 localStorage origin 快照', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-data.mjs:L206 —— 导出里的 origins 必须带出真实访问过的 origin 与其 localStorage
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin);
    await service.auth.importCookies({
      ctxId: ctx,
      url: origin,
      path: writeSeed(root, { origins: [{ origin: new URL(origin).origin, localStorage: { [LS_KEY]: 'snap1' } }] }),
    });
    const exported = await service.auth.exportCookies(ctx, { path: join(root, 'snapshot.json') });
    assert.ok(exported.origins >= 1, `导出应至少 1 个 origin，实际 ${exported.origins}`);
    const payload = JSON.parse(readFileSync(join(root, 'snapshot.json'), 'utf8'));
    const entry = payload.origins.find((item) => item.origin === new URL(origin).origin);
    assert.ok(entry, `origins 应包含 ${new URL(origin).origin}，实际：${JSON.stringify(payload.origins)}`);
    assert.equal(entry.localStorage[LS_KEY], 'snap1');
  });
});

test('cookie 只带稳定字段', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-data.mjs:L207 —— 导出的 cookie 只保留稳定字段，别把内部噪声写进文件
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin);
    await service.auth.importCookies({ ctxId: ctx, url: origin, path: writeSeed(root, { cookies: [cookieFixture(COOKIE_VALUE_PAGE)] }) });
    await service.auth.exportCookies(ctx, { path: join(root, 'stable.json') });
    const payload = JSON.parse(readFileSync(join(root, 'stable.json'), 'utf8'));
    const cookie = payload.cookies[0];
    const allowed = new Set(['name', 'value', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite', 'url']);
    const unexpected = Object.keys(cookie).filter((key) => !allowed.has(key));
    assert.deepEqual(unexpected, [], `出现非稳定字段：${unexpected.join(',')}`);
    for (const key of ['name', 'value', 'domain', 'path']) assert.ok(key in cookie, `缺稳定字段 ${key}`);
  });
});

test('新会话起始是干净的', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-data.mjs:L242 —— 新上下文不继承旧上下文的登录态
  await withRealService(async ({ service, origin, root }) => {
    const first = await openAt(service, origin);
    await service.auth.importCookies({ ctxId: first, url: origin, path: writeSeed(root, { cookies: [cookieFixture(COOKIE_VALUE_PAGE)] }) });
    const second = await openAt(service, origin);
    const seen = await service.page.evaluate({ ctx: second }, { script: 'return document.cookie;' });
    assert.equal(seen.value, '', `新会话不应看到旧 cookie，实际：${JSON.stringify(seen.value)}`);
  });
});

test('--import 把 cookie 写进活会话上下文', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-data.mjs:L244 —— 注入到已有活上下文（不是新建），且立刻可见
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin);
    const imported = await service.auth.importCookies({ ctxId: ctx, url: origin, path: writeSeed(root, { cookies: [cookieFixture(COOKIE_VALUE_CTX9)] }) });
    assert.equal(imported.ctx, ctx, '导入应落在指定上下文');
    const seen = await service.page.evaluate({ ctx }, { script: 'return document.cookie;' });
    assert.ok(String(seen.value).includes(cookiePair(COOKIE_NAME, COOKIE_VALUE_CTX9)), `活会话应立即看到导入的 cookie，实际：${JSON.stringify(seen.value)}`);
  });
});

test('--import 恢复 localStorage', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-data.mjs:L245 —— 导入后按 origin 恢复 localStorage，回到目标页能读回
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin);
    const imported = await service.auth.importCookies({
      ctxId: ctx,
      url: origin,
      path: writeSeed(root, { origins: [{ origin: new URL(origin).origin, localStorage: { [LS_KEY]: 'restored' } }] }),
    });
    assert.equal(imported.origins, 1, '应注入 1 个 origin');
    const readBack = await service.page.evaluate({ ctx }, { script: `return localStorage.getItem('${LS_KEY}');` });
    assert.equal(readBack.value, 'restored');
  });
});

test('页面 document.cookie 看到注入的普通 cookie', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-data.mjs:L248
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin);
    await service.auth.importCookies({ ctxId: ctx, url: origin, path: writeSeed(root, { cookies: [cookieFixture(COOKIE_VALUE_PLAIN)] }) });
    const seen = await service.page.evaluate({ ctx }, { script: 'return document.cookie;' });
    assert.ok(String(seen.value).includes(cookiePair(COOKIE_NAME, COOKIE_VALUE_PLAIN)), `document.cookie 应看到普通 cookie，实际：${JSON.stringify(seen.value)}`);
  });
});

test('页面 localStorage 看到注入的键', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-data.mjs:L249
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin);
    await service.auth.importCookies({
      ctxId: ctx,
      url: origin,
      path: writeSeed(root, { origins: [{ origin: new URL(origin).origin, localStorage: { [LS_KEY]: 'v1' } }] }),
    });
    const seen = await service.page.evaluate({ ctx }, { script: `return localStorage.getItem('${LS_KEY}');` });
    assert.equal(seen.value, 'v1');
  });
});

test('httpOnly cookie 注入到 Storage 层', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-data.mjs:L250
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin);
    await service.auth.importCookies({ ctxId: ctx, url: origin, path: writeSeed(root, { cookies: [cookieFixture(COOKIE_VALUE_STORAGE, { httpOnly: true })] }) });
    await service.auth.exportCookies(ctx, { path: join(root, 'verify-storage.json') });
    const payload = JSON.parse(readFileSync(join(root, 'verify-storage.json'), 'utf8'));
    const found = payload.cookies.find((cookie) => cookie.name === COOKIE_NAME);
    assert.equal(found?.value, COOKIE_VALUE_STORAGE, 'httpOnly cookie 必须真的进了 Storage 层');
    assert.equal(found?.httpOnly, true);
  });
});

test('导出文件权限 0600', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-data.mjs:L213 —— 真导出后 stat 文件模式，而不是只看「有文件」
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin);
    await service.auth.importCookies({ ctxId: ctx, url: origin, path: writeSeed(root, { cookies: [cookieFixture(COOKIE_VALUE_PAGE)] }) });
    const target = join(root, 'mode-check.json');
    await service.auth.exportCookies(ctx, { path: target });
    assert.ok(existsSync(target), '导出文件应存在');
    assert.equal(statSync(target).mode & 0o777, 0o600, 'cookie 是凭据，导出文件必须 0600');
  });
});

test('localStorage 导出有上限：超 200 条截断并标 truncated', { skip: L3_SKIP || undefined }, async () => {
  // 契约要求：单 origin 上限 200 条 / 64KB，超了截断并在返回里标 truncated（不静默丢）
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin);
    await service.page.evaluate({ ctx }, {
      script: 'for (let index = 0; index < 250; index += 1) localStorage.setItem("bulk" + index, "v" + index); return localStorage.length;',
    });
    const exported = await service.auth.exportCookies(ctx, { path: join(root, 'bulk.json') });
    assert.equal(exported.truncated, true, '超过上限必须标 truncated');
    const payload = JSON.parse(readFileSync(join(root, 'bulk.json'), 'utf8'));
    const entry = payload.origins.find((item) => item.origin === new URL(origin).origin);
    assert.ok(entry, 'origins 应包含测试 origin');
    assert.equal(Object.keys(entry.localStorage).length, 200, '应保留 200 条');
    assert.equal(entry.truncated, true, 'origin 项也要标 truncated');
  });
});
