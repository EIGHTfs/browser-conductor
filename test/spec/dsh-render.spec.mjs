/**
 * DSH 壳的**工具结果渲染**断言。
 *
 * 这组存在的理由：DSH 的工具结果面不能渲染图片（`ImageBlock` 需要附件服务引用，
 * 且当前生产适配器 text-only）。若把内联 base64 原样回吐，AI 看不到图却要为几十万
 * 字符付 token 钱 —— 所以 render 必须把内联截图落盘成文件、换成路径。
 *
 * 这类缺陷在「本机跑一次截图」时看不出来（结果照样是 JSON），只有断言「结果里没有 data
 * 字段、有 path 字段」才能守住。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { renderToolResult } from '../../lib/dsh/index.mjs';

/** 1×1 PNG 的 base64，重复到超过落盘阈值。 */
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
const BIG_INLINE_DATA = TINY_PNG_BASE64.repeat(6);

function makeDownloadDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-render-'));
}

/** 从 render 结果里取出 JSON（render 只返回一个 text block）。 */
function parseRendered(blocks) {
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'text');
  return JSON.parse(blocks[0].text);
}

test('内联 base64 截图被落盘，结果里只剩路径（不再回吐 base64）', () => {
  const downloadDir = makeDownloadDir();
  const shot = { format: 'png', mimeType: 'image/png', width: 8, height: 8, data: BIG_INLINE_DATA, bytes: 12000 };

  const rendered = parseRendered(renderToolResult({}, shot, { downloadDir }));

  assert.equal(rendered.data, undefined, '结果里不能有 data 字段');
  assert.equal(rendered.offloaded, true);
  assert.ok(rendered.path, '必须有落盘路径');
  assert.ok(fs.existsSync(rendered.path), '文件必须真的写出来了');
  // 落盘内容与原始 base64 一致
  assert.deepEqual(fs.readFileSync(rendered.path), Buffer.from(BIG_INLINE_DATA, 'base64'));
  // 展示用的元信息要保留
  assert.equal(rendered.mimeType, 'image/png');
  assert.equal(rendered.width, 8);
});

test('嵌套结构里的截图也会被换掉（conductor 的 steps[].result）', () => {
  const downloadDir = makeDownloadDir();
  const conductorResult = {
    ok: true,
    steps: [
      { index: 0, action: 'open', ok: true, result: { title: 'x' } },
      { index: 1, action: 'screenshot', ok: true, result: { format: 'png', mimeType: 'image/png', data: BIG_INLINE_DATA, bytes: 9000 } },
    ],
  };

  const rendered = parseRendered(renderToolResult({}, conductorResult, { downloadDir }));

  assert.equal(rendered.steps[1].result.data, undefined);
  assert.ok(rendered.steps[1].result.path);
  // 非截图步骤不受影响
  assert.equal(rendered.steps[0].result.title, 'x');
});

test('小 data 不落盘（不可能是真截图）', () => {
  const downloadDir = makeDownloadDir();
  const rendered = parseRendered(renderToolResult({}, { mimeType: 'image/png', data: 'abc' }, { downloadDir }));
  assert.equal(rendered.data, 'abc', '小 data 保持原样，不写文件');
  assert.equal(rendered.path, undefined);
});

test('mimeType 不是 image/* 的 base64 不当作截图处理', () => {
  const downloadDir = makeDownloadDir();
  const payload = { mimeType: 'application/pdf', data: BIG_INLINE_DATA };
  const rendered = parseRendered(renderToolResult({}, payload, { downloadDir }));
  assert.equal(rendered.data, BIG_INLINE_DATA, '非图片 base64 原样保留');
  assert.equal(rendered.path, undefined);
});

test('同一次调用里的多张截图不会互相覆盖', () => {
  const downloadDir = makeDownloadDir();
  const twoShots = [
    { mimeType: 'image/png', data: BIG_INLINE_DATA },
    { mimeType: 'image/png', data: BIG_INLINE_DATA },
  ];

  const rendered = parseRendered(renderToolResult({}, twoShots, { downloadDir }));
  assert.notEqual(rendered[0].path, rendered[1].path, '两张图必须落到不同文件');
  assert.ok(fs.existsSync(rendered[0].path));
  assert.ok(fs.existsSync(rendered[1].path));
});

test('落盘失败也不回吐 base64（宁可给 hint）', () => {
  // 指向一个不可能创建的路径（把文件当目录用）
  const blocker = path.join(os.tmpdir(), `dsh-render-blocker-${Date.now()}`);
  fs.writeFileSync(blocker, 'not a directory');
  const badDownloadDir = path.join(blocker, 'sub');

  const rendered = parseRendered(renderToolResult({}, { mimeType: 'image/png', data: BIG_INLINE_DATA }, { downloadDir: badDownloadDir }));

  assert.equal(rendered.data, undefined, '落盘失败也必须丢掉 base64');
  assert.equal(rendered.offloaded, false);
  assert.match(rendered.hint, /savePath/, '要告诉调用方怎么办');
});
