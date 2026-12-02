/**
 * 截图打码断言（L3：要看像素才能确认「真的盖住了」）。
 *
 * 这一组存在的理由：打码是隐私功能，**漏打等于泄露**。所以除了「盖住了」，
 * 还要钉死两件事：目标定位失败必须报错（不能静默跳过）、截完覆盖层必须摘掉
 * （否则页面上留一块黑补丁，后续截图会莫名多出一块）。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { withRedactions, normalizeRedactMode } from '../../lib/core/page/redact.mjs';

let browser;
let page;

before(async () => {
  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({ executablePath: process.env.MCP_BROWSER_CHROME, args: ['--no-sandbox'] });
  page = await browser.newPage({ viewport: { width: 400, height: 300 }, deviceScaleFactor: 1 });
});

after(async () => {
  await browser?.close();
});

const LAYER_ID = '__browser_conductor_redact_layer__';

/** 造一个含「隐私文本」的页面。 */
async function makeSecretPage() {
  await page.setContent(`
    <style>
      html, body { margin: 0; background: #ffffff; font: 20px monospace; }
      .secret { padding: 12px; color: #000000; }
    </style>
    <div class="secret">SECRET-PASSWORD-12345</div>
  `);
}

/** 读截图中某个坐标的 RGBA。 */
async function readPixel(pngBuffer, ratioX, ratioY) {
  return page.evaluate(async ({ base64, rx, ry }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const x = Math.round(canvas.width * rx);
    const y = Math.round(canvas.height * ry);
    return Array.from(context.getImageData(x, y, 1, 1).data);
  }, { base64: pngBuffer.toString('base64'), rx: ratioX, ry: ratioY });
}

test('solid 模式：目标区域变成纯黑', async () => {
  await makeSecretPage();
  const shot = await withRedactions(page, [{ by: 'css', value: '.secret' }], 'solid', () =>
    page.screenshot({ type: 'png' }),
  );
  const pixel = await readPixel(shot, 0.5, 0.1);
  assert.deepEqual(pixel, [0, 0, 0, 255], 'solid 应该把文字区盖成纯黑');
});

test('blur 模式：目标区域的文字被糊掉（像素与原始不同）', async () => {
  await makeSecretPage();
  const before = await page.screenshot({ type: 'png' });
  const beforePixel = await readPixel(before, 0.5, 0.1);

  const blurred = await withRedactions(page, [{ by: 'css', value: '.secret' }], 'blur', () =>
    page.screenshot({ type: 'png' }),
  );
  const afterPixel = await readPixel(blurred, 0.5, 0.1);

  assert.notDeepEqual(afterPixel, beforePixel, 'blur 后像素必须变化（说明真的盖住了）');
  assert.ok(afterPixel[3] === 255, '模糊区域应该仍是不透明的');
});

test('截图后覆盖层必须被移除（页面不留补丁）', async () => {
  await makeSecretPage();
  await withRedactions(page, [{ by: 'css', value: '.secret' }], 'solid', () => page.screenshot({ type: 'png' }));
  const remaining = await page.evaluate((id) => document.getElementById(id) !== null, LAYER_ID);
  assert.equal(remaining, false, '覆盖层必须摘掉，否则后续截图会莫名多出黑块');
});

test('截图抛错时覆盖层也要被移除（finally 生效）', async () => {
  await makeSecretPage();
  await assert.rejects(
    () =>
      withRedactions(page, [{ by: 'css', value: '.secret' }], 'solid', async () => {
        throw new Error('模拟截图失败');
      }),
    /模拟截图失败/,
  );
  const remaining = await page.evaluate((id) => document.getElementById(id) !== null, LAYER_ID);
  assert.equal(remaining, false);
});

test('目标定位失败必须报错（漏打等于泄露隐私）', async () => {
  await makeSecretPage();
  await assert.rejects(
    () =>
      withRedactions(page, [{ by: 'css', value: '.does-not-exist' }], 'solid', () => page.screenshot({ type: 'png' })),
    (error) => {
      assert.equal(error.code, 'BROWSER_TARGET_NOT_FOUND');
      return true;
    },
  );
});

test('不给 redact 时行为完全不变（不插层、不改像素）', async () => {
  await makeSecretPage();
  const plain = await page.screenshot({ type: 'png' });
  const wrapped = await withRedactions(page, [], 'blur', () => page.screenshot({ type: 'png' }));
  assert.equal(Buffer.compare(plain, wrapped), 0, '没有打码目标时不该改动任何东西');
  const layerCount = await page.evaluate((id) => document.getElementById(id) === null, LAYER_ID);
  assert.equal(layerCount, true, '不该插入覆盖层');
});

test('多个目标各自打码', async () => {
  await page.setContent(`
    <style>
      html, body { margin: 0; background: #ffffff; font: 16px monospace; }
      .a { padding: 8px; } .b { padding: 8px; }
    </style>
    <div class="a">TOKEN-AAA</div>
    <div class="b">TOKEN-BBB</div>
  `);
  const shot = await withRedactions(
    page,
    [{ by: 'css', value: '.a' }, { by: 'css', value: '.b' }],
    'solid',
    () => page.screenshot({ type: 'png' }),
  );
  const top = await readPixel(shot, 0.5, 0.04);
  const bottom = await readPixel(shot, 0.5, 0.16);
  assert.deepEqual(top, [0, 0, 0, 255], '第一块应被打码');
  assert.deepEqual(bottom, [0, 0, 0, 255], '第二块应被打码');
});

test('非法的 redactMode 退回 blur（不抛错）', () => {
  assert.equal(normalizeRedactMode('solid'), 'solid');
  assert.equal(normalizeRedactMode('blur'), 'blur');
  assert.equal(normalizeRedactMode('mosaic'), 'blur');
  assert.equal(normalizeRedactMode(undefined), 'blur');
});
