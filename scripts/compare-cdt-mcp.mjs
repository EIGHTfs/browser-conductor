/**
 * 全套对比测试：官方 chrome-devtools-mcp（33 工具）
 * 目标页：http://127.0.0.1:8804/（真实复杂页面：canvas + 侧栏 + 面板）
 *
 * 用法：node cdt-full.mjs <serverBin>
 * 输出：每个工具的 耗时 / 是否报错 / 返回字数 / 图片数 / 文本摘要
 */
import { spawn } from 'node:child_process';

const serverBin = process.argv[2];
if (!serverBin) {
  console.error('用法: node cdt-full.mjs <serverBin>');
  process.exit(1);
}

const extraArgs = (process.env.PROBE_ARGS ?? '').split(' ').filter(Boolean);
const child = spawn(process.execPath, [serverBin, ...extraArgs], { stdio: ['pipe', 'pipe', 'pipe'] });

let buffer = '';
const waiting = new Map();
let nextId = 1;
const results = [];

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    try {
      const message = JSON.parse(line);
      const resolver = waiting.get(message.id);
      if (resolver) {
        waiting.delete(message.id);
        resolver(message);
      }
    } catch {
      /* 忽略非 JSON 行 */
    }
  }
});

function rpc(method, params = {}, timeoutMs = 60_000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`超时 ${timeoutMs}ms`));
    }, timeoutMs);
    waiting.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

function notify(method, params = {}) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
}

/** 调一个工具并记录结果（失败不中断）。 */
async function call(name, args, label, timeoutMs = 60_000) {
  const started = Date.now();
  try {
    const res = await rpc('tools/call', { name, arguments: args }, timeoutMs);
    const ms = Date.now() - started;
    const content = res.result?.content ?? [];
    const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    const images = content.filter((c) => c.type === 'image').length;
    const isError = res.result?.isError === true;
    results.push({ label, tool: name, ms, isError, chars: text.length, images, text });
    const flag = isError ? '✗' : '✓';
    console.log(`${flag} ${label.padEnd(22)} ${String(ms).padStart(6)}ms  ${String(text.length).padStart(6)} 字  ${images} 图${isError ? `  ← ${text.slice(0, 120).replace(/\n/g, ' ')}` : ''}`);
    return { text, ms, isError };
  } catch (error) {
    const ms = Date.now() - started;
    results.push({ label, tool: name, ms, isError: true, chars: 0, images: 0, text: error.message });
    console.log(`✗ ${label.padEnd(22)} ${String(ms).padStart(6)}ms  ${'—'.padStart(6)}     ← ${error.message}`);
    return { text: '', ms, isError: true };
  }
}

// ── 启动 ──
const initStart = Date.now();
const init = await rpc('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'full-probe', version: '1.0.0' },
});
console.log(`\n[initialize] ${Date.now() - initStart}ms  ${JSON.stringify(init.result?.serverInfo?.name)} v${init.result?.serverInfo?.version}`);
notify('notifications/initialized');

const listStart = Date.now();
const tools = await rpc('tools/list');
const toolNames = (tools.result?.tools ?? []).map((t) => t.name);
console.log(`[tools/list] ${Date.now() - listStart}ms  工具数 ${toolNames.length}\n`);

// ── 找 ModelStage 的 pageId ──
const pages = await call('list_pages', {}, '列页面');
const match = /(\d+): ModelStage/.exec(pages.text);
const pageId = match ? Number(match[1]) : 1;
console.log(`→ 使用 pageId = ${pageId}\n`);

const P = { pageId };

// ── 导航 ──
await call('navigate_page', { ...P, url: 'http://127.0.0.1:8804/' }, '导航（官方要 url）', 45_000);
await call('wait_for', { ...P, text: 'ModelStage' }, '等待文本出现', 30_000);

// ── 观测 ──
const snap = await call('take_snapshot', P, '快照（a11y 树）');
await call('take_screenshot', { ...P, format: 'jpeg' }, '截图');
await call('get_css_styles', { ...P, selector: 'body' }, '取 CSS 样式');
await call('evaluate_script', { ...P, function: '() => ({ title: document.title, h: document.body.scrollHeight })' }, '执行 JS');

// ── 交互 ──
// 从快照里找一个按钮的 uid（官方 click 要 uid）
const uidMatch = /uid=(\S+) button "模型库/.exec(snap.text);
const uid = uidMatch ? uidMatch[1] : null;
if (uid) {
  await call('click', { ...P, uid }, `点击按钮 (uid=${uid})`);
} else {
  console.log('✗ 点击                     未能从快照解析出按钮 uid');
  results.push({ label: '点击按钮', tool: 'click', ms: 0, isError: true, chars: 0, images: 0, text: '未能解析 uid' });
}
// 填表：ModelStage 有搜索框（input placeholder「搜索角色、服装、变体」）
const inputUid = /uid=(\S+) textbox "搜索角色/.exec(snap.text) ?? /uid=(\S+) input "搜索角色/.exec(snap.text);
if (inputUid) {
  await call('fill', { ...P, uid: inputUid[1], value: '测试' }, '填表（搜索框）');
} else {
  console.log('✗ 填表                     未能从快照解析出输入框 uid');
  results.push({ label: '填表（搜索框）', tool: 'fill', ms: 0, isError: true, chars: 0, images: 0, text: '未能解析 uid' });
}
await call('press_key', { ...P, key: 'Escape' }, '按键 Escape');
await call('hover', { ...P, uid: uid ?? '1_1' }, '悬停');

// ── 设备 ──
await call('resize_page', { ...P, width: 1280, height: 720 }, '改分辨率');
await call('emulate', { ...P, device: 'iPhone 15' }, '设备模拟');

// ── 观测流 ──
await call('list_console_messages', P, '控制台消息');
await call('list_network_requests', { ...P, pageSize: 10 }, '网络请求列表');

// ── 性能 ──
await call('performance_start_trace', { ...P, reload: true }, '性能 trace 开始', 90_000);
await call('performance_stop_trace', P, '性能 trace 结束', 90_000);

// ── 汇总 ──
const ok = results.filter((r) => !r.isError);
const failed = results.filter((r) => r.isError);
console.log(`\n=== 汇总 ===`);
console.log(`成功 ${ok.length} / ${results.length} ｜ 失败 ${failed.length}`);
console.log(`总返回字符: ${results.reduce((sum, r) => sum + r.chars, 0)}`);
console.log(`平均耗时（成功项）: ${Math.round(ok.reduce((sum, r) => sum + r.ms, 0) / (ok.length || 1))}ms`);
if (failed.length) console.log(`失败项: ${failed.map((r) => r.label).join(', ')}`);

child.stdin.end();
setTimeout(() => child.kill('SIGTERM'), 500);
