/**
 * 临时对拍脚本：同一页面、同一操作序列，分别经「旧插件代理」与「新包代理」执行，比对结果。
 *
 * 说明：两套实现的工具面不同（旧插件只注册在 DSH 进程内，无 HTTP 工具面；新包有 /api/v1/mcp），
 * 所以这里对拍的是**同一个 CDP 驱动层之上**的浏览器行为：导航 → 取值 → 截图。
 * 这能验证「同内核、同参数下两边看到的页面是否一致」，但不覆盖工具层的参数校验/错误码语义。
 *
 * 用法：node /tmp/parity.mjs
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright-core';

const OLD_STATE = '/volume1/@appdata/DeepSeekHarness-NAS/0.2.2-rc.1/.dsh/browser-service/service.json';
const NEW_STATE = '/volume1/@appdata/DeepSeekHarness-NAS/0.2.2-rc.1/.dsh/mcp-browser-service/service.json';
const TARGET_URL = process.argv[2] ?? 'http://127.0.0.1:4396/';

const readState = (path) => JSON.parse(readFileSync(path, 'utf8'));
const sha = (buffer) => createHash('sha256').update(buffer).digest('hex').slice(0, 16);

/** 经某个代理端口做一遍固定操作，返回可对比的观测结果。 */
async function probe(label, endpoint) {
  const started = Date.now();
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${endpoint.port}`, {
    headers: { authorization: `Bearer ${endpoint.token}` },
    timeout: 20_000,
  });
  const context = browser.contexts()[0] ?? await browser.newContext();
  const page = context.pages()[0] ?? await context.newPage();
  const result = { label, steps: [] };

  try {
    const navStart = Date.now();
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    result.steps.push({ step: 'goto', ms: Date.now() - navStart });

    result.title = await page.title();
    result.text = (await page.evaluate(() => document.body?.innerText ?? '')).replace(/\s+/g, ' ').trim().slice(0, 120);
    result.buttons = await page.evaluate(() => [...document.querySelectorAll('button')].map((b) => b.textContent?.trim()));
    result.inputValue = await page.evaluate(() => document.querySelector('#i')?.value ?? null);

    const shot = await page.screenshot({ type: 'jpeg', quality: 70 });
    result.screenshotHash = sha(shot);
    result.screenshotBytes = shot.length;

    await page.fill('#i', 'parity-probe');
    result.afterFill = await page.evaluate(() => document.querySelector('#i')?.value ?? null);
  } finally {
    // 只断开连接，不关掉对方的浏览器
    await browser.close().catch(() => {});
  }

  result.totalMs = Date.now() - started;
  return result;
}

const oldState = readState(OLD_STATE);
const newState = readState(NEW_STATE);
const oldResult = await probe('旧插件', { port: oldState.port, token: oldState.token });
const newResult = await probe('新包', { port: newState.port, token: newState.token });

// ── 对比 ──
const KEYS = ['title', 'text', 'buttons', 'inputValue', 'afterFill', 'screenshotHash'];
const rows = KEYS.map((key) => ({
  key,
  old: JSON.stringify(oldResult[key]),
  new: JSON.stringify(newResult[key]),
  same: JSON.stringify(oldResult[key]) === JSON.stringify(newResult[key]),
}));

process.stdout.write('\n=== 对拍结果 ===\n');
process.stdout.write(`目标页: ${TARGET_URL}\n\n`);
for (const row of rows) {
  process.stdout.write(`${row.same ? '✅' : '❌'} ${row.key.padEnd(15)} 旧=${row.old.slice(0, 60).padEnd(62)} 新=${row.new.slice(0, 60)}\n`);
}
process.stdout.write(`\n耗时: 旧 ${oldResult.totalMs}ms ／ 新 ${newResult.totalMs}ms\n`);
process.stdout.write(`截图字节: 旧 ${oldResult.screenshotBytes} ／ 新 ${newResult.screenshotBytes}\n`);
process.stdout.write(`\n结论: ${rows.every((r) => r.same) ? '全部字段一致' : `${rows.filter((r) => !r.same).length} 个字段不一致`}\n`);
