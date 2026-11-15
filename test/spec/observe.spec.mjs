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
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  LOG_KINDS,
  MAX_READ_LINES,
  appendEntry,
  clearEntries,
  clip,
  clipJson,
  logFileFor,
  readEntries,
} from '../../lib/core/observe/index.mjs';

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

// ── 需真浏览器或浏览器侧登录态的规格（下一轮转 L3） ────────────────────────
//
// 这些条目的判据都在浏览器里（cookie / localStorage / 上下文登录态），L1 造出来只能是假绿。
// 保留为 todo 等 L3 化，不删、不放宽：判据仍是「页面 document.cookie / Storage 层的真实结果」。

test.todo('open 不记入 ops（会话创建不是一次操作）');   // 来源: verify-data.mjs:L166 —— 需 service 层 + 浏览器
test.todo('读到页面 cookie（probe=1）');   // 来源: verify-data.mjs:L204
test.todo('httpOnly cookie 也能读到（document.cookie 读不到）');   // 来源: verify-data.mjs:L205
test.todo('读到 localStorage origin 快照');   // 来源: verify-data.mjs:L206
test.todo('cookie 只带稳定字段');   // 来源: verify-data.mjs:L207
test.todo('新会话起始是干净的');   // 来源: verify-data.mjs:L242
test.todo('--import 把 cookie 写进活会话上下文');   // 来源: verify-data.mjs:L244 —— 归 service.auth
test.todo('--import 恢复 localStorage');   // 来源: verify-data.mjs:L245
test.todo('页面 document.cookie 看到注入的普通 cookie');   // 来源: verify-data.mjs:L248
test.todo('页面 localStorage 看到注入的键');   // 来源: verify-data.mjs:L249
test.todo('httpOnly cookie 注入到 Storage 层');   // 来源: verify-data.mjs:L250
test.todo('导出文件权限 0600');   // 来源: verify-data.mjs:L213 —— 归 service.auth（需浏览器上下文）
