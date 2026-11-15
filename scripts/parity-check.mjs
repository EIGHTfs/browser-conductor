/**
 * 行为对拍：同一页面、同一操作序列，分别经「旧插件代理」与「新包代理」执行，比对结果。
 *
 * 说明：两套实现的工具面不同（旧插件只注册在 DSH 进程内，无 HTTP 工具面；新包有 /api/v1/mcp），
 * 所以这里对拍的是**同一个 CDP 驱动层之上**的浏览器行为：导航 → 取值 → 截图。
 * 这能验证「同内核、同参数下两边看到的页面是否一致」，但不覆盖工具层的参数校验/错误码语义。
 *
 * 用法：
 *   node scripts/parity-check.mjs                                   # 用 DSH_HOME 推导两边状态文件
 *   node scripts/parity-check.mjs --url http://127.0.0.1:4396/      # 指定目标页
 *   node scripts/parity-check.mjs --old-state <path> --new-state <path>
 *   node scripts/parity-check.mjs --old-port 9334 --old-token <t> --new-port 9333 --new-token <t>
 *
 * 依赖：两边状态文件（service.json）里要有 port 与 token；或用 --*-port/--*-token 直接给。
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

/** 解析命令行参数：状态文件路径 / 端口与 token / 目标页。 */
function parseArgs(argv) {
  const parsed = {
    url: 'http://127.0.0.1:4396/',
    oldState: '', newState: '',
    oldPort: null, oldToken: '', newPort: null, newToken: '',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = () => String(argv[++index] ?? '');
    if (flag === '--url') parsed.url = next();
    else if (flag === '--old-state') parsed.oldState = next();
    else if (flag === '--new-state') parsed.newState = next();
    else if (flag === '--old-port') parsed.oldPort = Number(next());
    else if (flag === '--old-token') parsed.oldToken = next();
    else if (flag === '--new-port') parsed.newPort = Number(next());
    else if (flag === '--new-token') parsed.newToken = next();
    else if (flag === '--help' || flag === '-h') parsed.help = true;
  }
  return parsed;
}

/**
 * 解析一端的连接信息：显式 --port/--token 优先，否则读状态文件（路径可由参数给，
 * 不给则从 DSH_HOME 推导）。两者都缺时给出明确用法，而不是静默用某个默认值。
 */
function resolveEndpoint(side, parsed) {
  const explicitPort = side === 'old' ? parsed.oldPort : parsed.newPort;
  const explicitToken = side === 'old' ? parsed.oldToken : parsed.newToken;
  if (explicitPort && explicitToken) return { port: explicitPort, token: explicitToken };

  const statePath = side === 'old' ? parsed.oldState : parsed.newState;
  const dshHome = process.env.DSH_HOME ?? '';
  const derived = statePath || (dshHome
    ? join(dshHome, side === 'old' ? 'browser-service/service.json' : 'mcp-browser-service/service.json')
    : '');
  if (!derived) {
    // 直接输出用法并退出，不抛堆栈——这是"参数没给全"，不是程序缺陷
    process.stderr.write(
      `缺少 ${side === 'old' ? '旧插件' : '新包'} 的连接信息。给以下任一：\n`
      + `  --${side}-state <state.json>   （或设 DSH_HOME 环境变量让我推导）\n`
      + `  --${side}-port <n> --${side}-token <t>\n`,
    );
    process.exit(1);
  }
  const state = JSON.parse(readFileSync(derived, 'utf8'));
  return { port: state.port, token: state.token, statePath: derived };
}

const sha = (buffer) => createHash('sha256').update(buffer).digest('hex').slice(0, 16);

/** 经某个代理端口做一遍固定操作，返回可对比的观测结果。 */
async function probe(label, endpoint, targetUrl) {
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
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    result.steps.push({ step: 'goto', ms: Date.now() - navStart });

    result.title = await page.title();
    result.text = (await page.evaluate(() => document.body?.innerText ?? '')).replace(/\s+/g, ' ').trim().slice(0, 120);
    result.buttons = await page.evaluate(() => [...document.querySelectorAll('button')].map((b) => b.textContent?.trim()));
    result.inputValue = await page.evaluate(() => document.querySelector('#i')?.value ?? null);

    const shot = await page.screenshot({ type: 'jpeg', quality: 70 });
    result.screenshotHash = sha(shot);
    result.screenshotBytes = shot.length;

    // 目标页不一定有 #i（那是内置对拍页的约定），缺失时跳过这一步而不是整单失败
    if (await page.locator('#i').count() > 0) {
      await page.fill('#i', 'parity-probe');
      result.afterFill = await page.evaluate(() => document.querySelector('#i')?.value ?? null);
    } else {
      result.afterFill = '(目标页无 #i，已跳过)';
    }
  } finally {
    // 只断开连接，不关掉对方的浏览器
    await browser.close().catch(() => {});
  }

  result.totalMs = Date.now() - started;
  return result;
}

const parsed = parseArgs(process.argv.slice(2));
if (parsed.help) {
  process.stdout.write(
    '用法：node scripts/parity-check.mjs [选项]\n'
    + '  --url <目标页>            默认 http://127.0.0.1:4396/\n'
    + '  --old-state <path>        旧插件 service.json（不给则从 DSH_HOME 推导）\n'
    + '  --new-state <path>        新包 service.json（不给则从 DSH_HOME 推导）\n'
    + '  --old-port <n> --old-token <t>   直接给旧插件连接信息（优先于状态文件）\n'
    + '  --new-port <n> --new-token <t>   同上，新包\n',
  );
  process.exit(0);
}
const oldEndpoint = resolveEndpoint('old', parsed);
const newEndpoint = resolveEndpoint('new', parsed);
const oldResult = await probe('旧插件', oldEndpoint, parsed.url);
const newResult = await probe('新包', newEndpoint, parsed.url);

// ── 对比 ──
const KEYS = ['title', 'text', 'buttons', 'inputValue', 'afterFill', 'screenshotHash'];
const rows = KEYS.map((key) => ({
  key,
  old: JSON.stringify(oldResult[key]),
  new: JSON.stringify(newResult[key]),
  same: JSON.stringify(oldResult[key]) === JSON.stringify(newResult[key]),
}));

process.stdout.write('\n=== 对拍结果 ===\n');
process.stdout.write(`目标页: ${parsed.url}\n\n`);
for (const row of rows) {
  process.stdout.write(`${row.same ? '✅' : '❌'} ${row.key.padEnd(15)} 旧=${row.old.slice(0, 60).padEnd(62)} 新=${row.new.slice(0, 60)}\n`);
}
process.stdout.write(`\n耗时: 旧 ${oldResult.totalMs}ms ／ 新 ${newResult.totalMs}ms\n`);
process.stdout.write(`截图字节: 旧 ${oldResult.screenshotBytes} ／ 新 ${newResult.screenshotBytes}\n`);
process.stdout.write(`\n结论: ${rows.every((r) => r.same) ? '全部字段一致' : `${rows.filter((r) => !r.same).length} 个字段不一致`}\n`);
