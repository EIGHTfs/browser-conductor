/**
 * 全套测试：我们的 mcp-browser（走 HTTP 面 /api/v1/* 与 /api/v1/mcp）
 * 目标页：http://127.0.0.1:8804/
 *
 * 用法：node mcpb-full.mjs <baseUrl> <token>
 */
import { readFileSync } from 'node:fs';

const [, , baseUrl, tokenArg] = process.argv;
if (!baseUrl) {
  console.error('用法: node mcpb-full.mjs <baseUrl> [token]');
  process.exit(1);
}

// token：命令行参数优先，其次 MCPB_STATE 指向的状态文件（不写死本机路径）
let token = tokenArg;
if (!token) {
  const statePath = process.env.MCPB_STATE;
  if (!statePath) {
    console.error('需要 token 参数，或设 MCPB_STATE 指向 service.json（或用 MCPB_TOKEN 直接给 token）');
    process.exit(1);
  }
  token = JSON.parse(readFileSync(statePath, 'utf8')).token;
}
if (!token) {
  console.error('状态文件里没有 token；用第二个参数直接给 token');
  process.exit(1);
}

const headers = { authorization: `Bearer ${token}` };
const results = [];

async function record(label, fn) {
  const started = Date.now();
  try {
    const payload = await fn();
    const ms = Date.now() - started;
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    results.push({ label, ms, isError: false, chars: text.length, text });
    console.log(`✓ ${label.padEnd(24)} ${String(ms).padStart(6)}ms  ${String(text.length).padStart(6)} 字`);
    return payload;
  } catch (error) {
    const ms = Date.now() - started;
    results.push({ label, ms, isError: true, chars: 0, text: error.message });
    console.log(`✗ ${label.padEnd(24)} ${String(ms).padStart(6)}ms             ← ${error.message}`);
    return null;
  }
}

async function getJson(path) {
  const res = await fetch(`${baseUrl}${path}`, { headers });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 120)}`);
  return res.json();
}

async function callTool(name, args) {
  const res = await fetch(`${baseUrl}/api/v1/mcp`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 120)}`);
  const body = await res.json();
  if (body.error) throw new Error(`${body.error.code ?? ''} ${body.error.message ?? ''}`);
  const text = (body.result?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (body.result?.isError) throw new Error(text.slice(0, 160));
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// ── 1. 状态与上下文 ──
const state = await record('GET /state', () => getJson('/api/v1/state'));
await record('GET health', () => getJson('/api/v1/health'));

let ctx = state?.defaultCtx;
if (!ctx) {
  const created = await record('POST /contexts（新建）', async () => {
    const res = await fetch(`${baseUrl}/api/v1/contexts`, { method: 'POST', headers });
    if (!res.ok) throw new Error(`${res.status}`);
    return res.json();
  });
  ctx = created?.ctx;
}
console.log(`→ ctx = ${ctx}\n`);

const tabs = await record('GET .../tabs', () => getJson(`/api/v1/contexts/${ctx}/tabs`));
const tab = tabs?.tabs?.find((t) => t.active)?.id ?? tabs?.tabs?.[0]?.id;

// ── 2. 导航与观测（用 conductor 一次多步）──
await record('conductor: open（含摘要）', () =>
  callTool('conductor', { steps: [{ action: 'open', url: 'http://127.0.0.1:8804/', elements: true }] }),
);

await record('snapshot', () => callTool('snapshot', { ctx }));
await record('a11y (json)', () => callTool('a11y', { ctx, maxNodes: 100 }));
await record('a11y (line 紧凑)', () => callTool('a11y', { ctx, format: 'line', maxNodes: 100 }));
await record('read (markdown)', () => callTool('read', { ctx, mode: 'markdown', maxChars: 2000 }));
await record('read (extract 列表)', () =>
  callTool('read', { ctx, mode: 'extract', selector: 'button', fields: { text: '', aria: '@aria-label' } }),
);
await record('screenshot (jpeg)', async () => {
  const res = await fetch(`${baseUrl}/api/v1/contexts/${ctx}/tabs/${tab}/screenshot`, { headers });
  if (!res.ok) throw new Error(`${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  return `<image ${buffer.length} 字节, seq=${res.headers.get('x-frame-seq')}>`;
});

// ── 3. 交互 ──
await record('conductor: click（文本定位）', () =>
  callTool('conductor', { steps: [{ action: 'click', target: { by: 'text', value: '模型库（显示/隐藏左栏）' } }] }),
);
await record('conductor: set_value（搜索框）', () =>
  callTool('conductor', {
    steps: [{ action: 'set_value', target: { by: 'css', value: '#roster-search' }, value: '测试' }],
  }),
);
await record('conductor: eval', () =>
  callTool('conductor', { steps: [{ action: 'eval', script: 'return { title: document.title, h: document.body.scrollHeight }' }] }),
);
await record('conductor: wait', () =>
  callTool('conductor', { steps: [{ action: 'wait', selector: '#stage-canvas', state: 'visible' }] }),
);
await record('POST .../input（坐标点击）', async () => {
  const res = await fetch(`${baseUrl}/api/v1/contexts/${ctx}/tabs/${tab}/input`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'down', x: 1694, y: 24 }),
  });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
});

// ── 4. 设备 ──
await record('status: setViewport', () => callTool('status', { action: 'setViewport', width: 1280, height: 720 }));

// ── 5. 观测流 ──
await record('observe: logs ops', () => callTool('observe', { action: 'logs', kind: 'ops', lines: 5 }));
await record('observe: logs console', () => callTool('observe', { action: 'logs', kind: 'console', lines: 5 }));
await record('observe: logs network', () => callTool('observe', { action: 'logs', kind: 'network', lines: 5 }));
await record('observe: history', () => callTool('observe', { action: 'history', lines: 5 }));

// ── 汇总 ──
const ok = results.filter((r) => !r.isError);
const failed = results.filter((r) => r.isError);
console.log(`\n=== 汇总 ===`);
console.log(`成功 ${ok.length} / ${results.length} ｜ 失败 ${failed.length}`);
console.log(`总返回字符: ${results.reduce((sum, r) => sum + r.chars, 0)}`);
console.log(`平均耗时（成功项）: ${Math.round(ok.reduce((sum, r) => sum + r.ms, 0) / (ok.length || 1))}ms`);
if (failed.length) console.log(`失败项: ${failed.map((r) => r.label).join(', ')}`);
// 输出机器可读的明细，便于汇总文档
console.log(`\n__JSON__${JSON.stringify(results.map(({ text, ...rest }) => rest))}`);
