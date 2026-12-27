/**
 * 截图步骤自身的落盘断言（纯逻辑，不起浏览器）。
 *
 * 为什么必须测步骤层：以前落盘只挂在 DSH 壳的 output.render 上，
 * MCP 面走 stdio 协议不经过 render，49,933 字的 base64 原样进了上下文。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../../lib/tools/_internal/steps/screenshot.mjs';

test('screenshot 步骤：无 savePath 时把内联 base64 落盘成 path，不回吐 data', async () => {
  const bigData = 'A'.repeat(4096);
  const fakeService = {
    config: () => ({ snapshot: () => ({ downloadDir: undefined }) }),
    page: {
      screenshot: async () => ({ format: 'png', mimeType: 'image/png', width: 100, height: 100, data: bigData, bytes: 3072 }),
    },
  };
  const result = await run({ ctx: 'c1' }, { service: fakeService });
  const shot = result?.structuredContent ?? result;
  assert.equal(typeof shot.path, 'string');
  assert.equal(shot.offloaded, true);
  assert.equal(shot.data, undefined, '不能回吐 base64');
});
