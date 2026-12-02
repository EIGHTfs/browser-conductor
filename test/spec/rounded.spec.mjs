/**
 * 圆角遮罩断言（L3：要真实渲染才能验像素）。
 *
 * 这一组存在的理由：元素截图裁的是**矩形边界框**，元素有 `border-radius` 时四角捕获到的
 * 是元素背后的东西。只有读 alpha 通道才能确认「圆角外真的透明」—— 看文件大小、看有没有报错
 * 都区分不出来。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { applyRoundedMask } from '../../lib/core/page/rounded.mjs';

let browser;
let page;

before(async () => {
  const { chromium } = await import('playwright-core');
  // 这里只验 canvas 遮罩逻辑，不需要驱动那套完整启动参数（launchArgs 里的 --user-data-dir 只适用于连已有 chrome）
  browser = await chromium.launch({ executablePath: process.env.MCP_BROWSER_CHROME, args: ['--no-sandbox'] });
  page = await browser.newPage({ viewport: { width: 400, height: 300 }, deviceScaleFactor: 1 });
});

after(async () => {
  await browser?.close();
});

/** 在页面里解码 PNG，读四角与中心的 RGBA。 */
async function readCorners(pngBuffer) {
  return page.evaluate(async (base64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const px = (x, y) => Array.from(context.getImageData(x, y, 1, 1).data);
    return {
      width: canvas.width,
      height: canvas.height,
      topLeft: px(0, 0),
      topRight: px(canvas.width - 1, 0),
      bottomLeft: px(0, canvas.height - 1),
      center: px(canvas.width >> 1, canvas.height >> 1),
    };
  }, pngBuffer.toString('base64'));
}

/** 造一个元素并返回它的 locator；页面背景故意用纯绿，便于识破「没透明」。 */
async function makeBox(style) {
  await page.setContent(`
    <style>
      html, body { margin: 0; background: #00ff00; }
      .box { width: 120px; height: 80px; margin: 40px; background: #ff0000; ${style} }
    </style>
    <div class="box"></div>
  `);
  const locator = page.locator('.box');
  return locator;
}

test('有圆角：四角全透明、中心保持原色', async () => {
  const locator = await makeBox('border-radius: 24px;');
  const shot = await locator.screenshot({ type: 'png' });
  const masked = await applyRoundedMask(page, locator, shot);

  const corners = await readCorners(masked);
  assert.equal(corners.topLeft[3], 0, '左上角必须透明');
  assert.equal(corners.topRight[3], 0, '右上角必须透明');
  assert.equal(corners.bottomLeft[3], 0, '左下角必须透明');
  assert.deepEqual(corners.center.slice(0, 3), [255, 0, 0], '中心应仍是元素自身的红色');
  assert.equal(corners.center[3], 255, '中心必须不透明');
});

test('无圆角：原样返回（不做无谓处理）', async () => {
  const locator = await makeBox('border-radius: 0;');
  const shot = await locator.screenshot({ type: 'png' });
  const masked = await applyRoundedMask(page, locator, shot);

  assert.equal(Buffer.compare(masked, shot), 0, '没有圆角时不该改动像素');
});

test('椭圆角（50% / 20%）：按宽高分别换算，四角同样透明', async () => {
  const locator = await makeBox('border-radius: 50% / 20%;');
  const shot = await locator.screenshot({ type: 'png' });
  const masked = await applyRoundedMask(page, locator, shot);

  const corners = await readCorners(masked);
  assert.equal(corners.topLeft[3], 0);
  assert.equal(corners.bottomLeft[3], 0);
  assert.equal(corners.center[3], 255);
});

test('四角不同圆角（四值语法）也能处理', async () => {
  const locator = await makeBox('border-radius: 4px 40px 4px 40px;');
  const shot = await locator.screenshot({ type: 'png' });
  const masked = await applyRoundedMask(page, locator, shot);

  const corners = await readCorners(masked);
  // 左上/左下圆角只有 4px，角点仍可能不透明；右上/右下 40px 必然透明
  assert.equal(corners.topRight[3], 0, '右上（40px 圆角）必须透明');
  assert.equal(corners.center[3], 255);
});

test('元素已从 DOM 移除时降级返回原图，不抛错', async () => {
  const locator = await makeBox('border-radius: 24px;');
  const shot = await locator.screenshot({ type: 'png' });
  await page.setContent('<div>把原元素冲掉</div>');

  const masked = await applyRoundedMask(page, locator, shot);
  assert.ok(Buffer.isBuffer(masked));
  assert.equal(Buffer.compare(masked, shot), 0, '读不到元素应原样返回，让截图主功能不受影响');
});
