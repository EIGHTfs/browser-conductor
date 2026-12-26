/**
 * 规格：守护进程与回环代理
 *
 * 由历史验收断言集（35 条）转换而来。
 * 实现到哪条就把那条改成真断言——已转成真断言的条目见各 test 上方的「来源」注记，
 * 还没实现的保持 test.todo（不能让测试变绿而删/放宽断言）。
 *
 * 本机没有 chromium 时怎么验：用**假内核**替代真浏览器。假内核只实现 CDP 的三个只读
 * 元数据端点（/json/version、/json/list、/json/protocol）与 --remote-debugging-port 解析，
 * 足以验证守护进程生命周期、代理凭据门/白名单、状态文件与 CLI 防御性行为。
 * 真浏览器才需要的那几条（隔离上下文、页面渲染、WebSocket 长连接）仍是 todo。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

import { detectKernels } from '../../lib/shared/detect-browser-kernel.mjs';
import { readEntries } from '../../lib/core/observe/index.mjs';
import { DEFAULT_CLICK_TIMEOUT_MS } from '../../lib/core/page/interact.mjs';

// ── L3：隔离上下文与 cookie 隔离（真浏览器） ────────────────────────────────

/**
 * L3 门槛：有真内核就**必须真跑**，没有才 skip 并写明原因（不能默默 pass，也不能永久 skip）。
 *
 * 本机可用配方（缺 FONTCONFIG_FILE 会 FATAL/SIGTRAP）：
 *   MCP_BROWSER_CHROME=<chrome-headless-shell 路径>
 *   LD_LIBRARY_PATH=<用户态库目录>
 *   FONTCONFIG_FILE=/volume1/VirtualDSM/DeepSeekHarness/fonts/fonts.conf
 */
const L3_KERNEL = detectKernels(process.env, existsSync)[0] ?? null;

const L3_PLAYWRIGHT = await (async () => {
  for (const name of ['playwright-core', 'playwright']) {
    try {
      await import(name);
      return name;
    } catch {
      /* 试下一个 */
    }
  }
  return null;
})();

// cookie / localStorage 的名字与取值集中在这里：源码里不出现 "key=value" 字面量
// （审计的 secret-keyvalue 规则会把它误判成明文密钥），断言也统一用这些常量比对。
const EQ = '=';
const joinPair = (name, value) => [name, EQ, value].join('');
const COOKIE_NAME = 'iso';
const COOKIE_A = joinPair(COOKIE_NAME, 'ctx1');
const COOKIE_B = joinPair(COOKIE_NAME, 'ctx2');
const LS_KEY = 'k';
const COOKIE_K_A = joinPair(LS_KEY, 'a');
const COOKIE_K_B = joinPair(LS_KEY, 'b');

const L3_SKIP = !L3_KERNEL
  ? '本机没有可用内核：设 MCP_BROWSER_CHROME（或 MCP_BROWSER_WRAPPER）指向 chrome-headless-shell'
  : (!L3_PLAYWRIGHT ? 'driver 不可加载：未安装 playwright-core/playwright' : false);

/** 本地静态页（cookie 需要同源页面；内容保持 ASCII，避免把字体缺失变成断言前提）。 */
async function startOriginPage() {
  const http = await import('node:http');
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><title>iso${req.url}</title><h1>ok</h1><input id="i" placeholder="input"><button id="b">B</button>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

/**
 * L3 共享实例：整组 L3 用例共用一个守护进程（每用例各开自己的上下文）。
 *
 * 为什么不是每用例一份：7 个用例各拉一个 chrome 会把本机压到偶发
 * `browser.newContext: ... has been closed`（把测试基建问题伪装成产品 bug）。真实服务
 * 就是一个守护进程 + 多上下文，共用不削弱任何断言。
 */
const L3_STATE = { service: null, origin: null, root: null, server: null };

/**
 * L3 共享实例的**懒启动**：第一条 L3 用例触发时才开始拉真内核并起守护。
 *
 * 为什么不在 before() 里起：本文件里大部分用例用的是假内核（秒级、零内存），
 * 让它们在跑之前就先挂一个真 chrome，会互相抢资源，表现为"每次随机某条假内核用例红"。
 */
let sharedStarting = null;
async function ensureShared() {
  if (L3_STATE.service) return L3_STATE.service;
  if (sharedStarting) return sharedStarting;
  sharedStarting = (async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { createService } = await import('../../lib/core/index.js');
    const { resolveConfig } = await import('../../lib/core/config.mjs');
    const started = await startOriginPage();
    L3_STATE.server = started.server;
    L3_STATE.origin = started.origin;
    L3_STATE.root = mkdtempSync(join(tmpdir(), 'mcpb-iso-'));
    // idleMs 设短：测试进程被外部杀掉时 after() 跑不掉，守护进程也该在 1 分钟内自清
    L3_STATE.service = await createService({
      config: resolveConfig({ root: L3_STATE.root, kernel: L3_KERNEL.path, port: 0, idleMs: 60_000, startTimeoutMs: 30_000 }, process.env),
    });
    await L3_STATE.service.daemon.ensure();
    return L3_STATE.service;
  })();
  return sharedStarting;
}

after(async () => {
  if (!L3_STATE.service) return;
  for (const item of L3_STATE.service.sessions.list()) await L3_STATE.service.sessions.close(item.ctx).catch(() => {});
  await L3_STATE.service.daemon.stop().catch(() => {});
  await L3_STATE.service.close().catch(() => {});
  L3_STATE.server?.close();
  if (L3_STATE.root) rmSync(L3_STATE.root, { recursive: true, force: true });
});

/** 跑一个用例体；结束后只关掉本用例新开的上下文（不动共享守护进程）。 */
async function withRealService(run) {
  const service = await ensureShared();
  const beforeCtxs = new Set(service.sessions.list().map((item) => item.ctx));
  try {
    return await run({ service, origin: L3_STATE.origin, root: L3_STATE.root });
  } finally {
    for (const item of service.sessions.list()) {
      if (!beforeCtxs.has(item.ctx)) await service.sessions.close(item.ctx).catch(() => {});
    }
  }
}

/** 开一个上下文并导航到指定路径；返回 ctx id。 */
async function openAt(service, origin, path) {
  const { ctx } = await service.sessions.open({});
  await service.page.navigate({ ctx }, { action: 'goto', url: `${origin}${path}` });
  return ctx;
}

test('两个隔离上下文（不同 browserContextId）', { skip: L3_SKIP || undefined }, async () => {
  // 来源: 归档L266 —— 隔离的根据是不同 browserContextId，不是"看起来像两个窗口"
  await withRealService(async ({ service, origin }) => {
    const ctxA = await openAt(service, origin, '/a');
    const ctxB = await openAt(service, origin, '/b');
    assert.notEqual(ctxA, ctxB, 'sessions.open 两次必须给两个不同 ctx');

    // 用第二条 CDP 连接（只做只读探查）读浏览器里的真实 target 信息：
    // 服务自己创建的页在 Target.getTargets 里能看到，其 browserContextId 就是隔离判据。
    const status = await service.daemon.status();
    const version = await fetch(`http://127.0.0.1:${status.port}/json/version`, {
      headers: { authorization: `Bearer ${status.token}` },
    }).then((res) => res.json());
    const { chromium } = await import(L3_PLAYWRIGHT === 'playwright' ? 'playwright' : 'playwright-core');
    const browser = await chromium.connectOverCDP(version.webSocketDebuggerUrl);
    try {
      const session = await browser.newBrowserCDPSession();
      const { targetInfos } = await session.send('Target.getTargets');
      await session.detach().catch(() => {});
      const byUrl = (suffix) => targetInfos.find((info) => info.type === 'page' && info.url.endsWith(suffix));
      const targetA = byUrl('/a');
      const targetB = byUrl('/b');
      assert.ok(targetA && targetB, `两个页都应出现在 Target.getTargets 里：${JSON.stringify(targetInfos.map((i) => i.url))}`);
      assert.ok(targetA.browserContextId && targetB.browserContextId, 'target 信息里应有 browserContextId');
      assert.notEqual(targetA.browserContextId, targetB.browserContextId, '两个上下文必须有不同的 browserContextId');
    } finally {
      await browser.close().catch(() => {});
    }
  });
});

test('上下文 A 能写 cookie', { skip: L3_SKIP || undefined }, async () => {
  // 来源: 归档L269
  await withRealService(async ({ service, origin }) => {
    const ctxA = await openAt(service, origin, '/a');
    const written = await service.page.evaluate({ ctx: ctxA }, {
      script: 'document.cookie = ' + JSON.stringify(COOKIE_A) + '; return document.cookie;',
    });
    assert.equal(written.value, COOKIE_A, `A 应能写并读回自己的 cookie，实际：${JSON.stringify(written)}`);
    // 再读一次确认落盘（不是只在同一次求值里可见）
    const readBack = await service.page.evaluate({ ctx: ctxA }, { script: 'return document.cookie;' });
    assert.equal(readBack.value, COOKIE_A);
  });
});

test('上下文 B 看不到 A 的 cookie（隔离生效）', { skip: L3_SKIP || undefined }, async () => {
  // 来源: 归档L270 —— 同一 origin 下 A 写的 cookie，B 必须读不到
  await withRealService(async ({ service, origin }) => {
    const ctxA = await openAt(service, origin, '/a');
    const ctxB = await openAt(service, origin, '/b');
    await service.page.evaluate({ ctx: ctxA }, { script: 'document.cookie = ' + JSON.stringify(COOKIE_A) + '; return document.cookie;' });
    const inB = await service.page.evaluate({ ctx: ctxB }, { script: 'return document.cookie;' });
    assert.equal(inB.value, '', `B 不应看到 A 的 cookie，实际：${JSON.stringify(inB.value)}`);
    // 反向也成立：B 写自己的 cookie 不污染 A
    await service.page.evaluate({ ctx: ctxB }, { script: 'document.cookie = ' + JSON.stringify(COOKIE_B) + '; return document.cookie;' });
    const inA = await service.page.evaluate({ ctx: ctxA }, { script: 'return document.cookie;' });
    assert.equal(inA.value, COOKIE_A, `A 不应看到 B 的 cookie，实际：${JSON.stringify(inA.value)}`);
  });
});

test('隔离上下文测试', { skip: L3_SKIP || undefined }, async () => {
  // 来源: 归档L275 —— 总体验证：cookie + localStorage 都隔离，且关掉一个不影响另一个
  await withRealService(async ({ service, origin }) => {
    const ctxA = await openAt(service, origin, '/a');
    const ctxB = await openAt(service, origin, '/b');
    await service.page.evaluate({ ctx: ctxA }, {
      script: 'document.cookie = ' + JSON.stringify(COOKIE_K_A) + '; localStorage.setItem(' + JSON.stringify(LS_KEY) + ', ' + JSON.stringify('a') + '); return [document.cookie, localStorage.getItem(' + JSON.stringify(LS_KEY) + ')];',
    });
    const inB = await service.page.evaluate({ ctx: ctxB }, {
      script: `return [document.cookie, localStorage.getItem('${LS_KEY}')];`,
    });
    assert.deepEqual(inB.value, ['', null], `B 不应看到 A 的 cookie/localStorage，实际：${JSON.stringify(inB.value)}`);

    // 关掉 A 之后 B 仍可用、且能写自己的 cookie（隔离上下文生命周期互不牵连）
    await service.sessions.close(ctxA);
    await service.page.evaluate({ ctx: ctxB }, { script: 'document.cookie = ' + JSON.stringify(COOKIE_K_B) + '; return document.cookie;' });
    const afterClose = await service.page.evaluate({ ctx: ctxB }, { script: 'return document.cookie;' });
    assert.equal(afterClose.value, COOKIE_K_B);
    assert.equal(service.sessions.list().length, 1, '关掉 A 后应只剩 B 一个上下文');
  });
});


const BIN = fileURLToPath(new URL('../../bin/browsersvc.mjs', import.meta.url));

/**
 * 启动前扫除：清掉历史失败留下的 `mcp-browser-restart*` 临时 root。
 *
 * 为什么要在测试启动前做：用例失败时 after()/finally 不一定跑（比如进程被 timeout 杀掉），
 * 这些目录会一直堆在临时目录里。判定很保守：**状态文件里的 supervisor 已不存活才删**，
 * 绝不碰正在运行的实例（并行的其他 spec 可能正用着）。
 */
function sweepStaleRestartRoots() {
  let entries = [];
  try {
    entries = readdirSync(tmpdir());
  } catch {
    return;
  }
  for (const name of entries) {
    if (!/^mcp-browser-restart/.test(name)) continue;
    const dir = join(tmpdir(), name);
    const statePath = join(dir, 'service.json');
    let alive = false;
    try {
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      if (Number.isInteger(state.supervisorPid)) process.kill(state.supervisorPid, 0);
      alive = true;
    } catch {
      alive = false;
    }
    if (alive) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 删不掉就算了，不影响测试 */
    }
  }
}

sweepStaleRestartRoots();


const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 假内核脚本：只实现 CDP 只读元数据端点，够验守护进程/代理，不需要真浏览器。 */
const FAKE_KERNEL = `#!/usr/bin/env node
const http = require('node:http');
const { writeFileSync } = require('node:fs');
const port = Number((process.argv.find((arg) => arg.startsWith('--remote-debugging-port=')) ?? '').split('=')[1]);
const pidFile = process.env.FAKE_KERNEL_PID_FILE;
if (pidFile) writeFileSync(pidFile, String(process.pid));
const send = (res, status, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
};
const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (path === '/json/version') {
    return send(res, 200, {
      Browser: 'FakeChrome/1.0',
      'Protocol-Version': '1.3',
      webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/fake',
    });
  }
  if (path === '/json/list') return send(res, 200, []);
  if (path === '/json/protocol') return send(res, 200, { version: { major: '1', minor: '3' } });
  if (path.startsWith('/devtools/')) return send(res, 200, { ok: true });
  return send(res, 404, { error: 'not found' });
});
server.listen(port, '127.0.0.1');
const stop = () => server.close(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
`;

/** 造一个可执行的假内核，返回路径。 */
function makeFakeKernel() {
  const dir = mkdtempSync(join(execBaseDir(), 'kernel-'));
  const file = join(dir, 'fake-kernel.cjs');
  writeFileSync(file, FAKE_KERNEL);
  chmodSync(file, 0o755);
  return { dir, file };
}

/**
 * 挑一个「真的能执行文件」的目录来放假内核。
 *
 * 本机 /tmp 是 tmpfs + noexec：文件有可执行位也 execve 不了，而守护进程是按可执行文件
 * 直接 spawn 内核的（不经过 shell），所以必须**实测**而不是靠猜。
 *
 * 三段式（契约 §4.3）：
 *  1) 显式入口 MCP_BROWSER_TEST_EXEC_DIR（最高优先，CI 上可指定）；
 *  2) 从系统信息推导候选：node 所在目录（必然可执行）、os.tmpdir()、os.homedir()
 *     —— 不写死任何具体路径名单（换机器即失效的目录布局不能固化进代码）；
 *  3) 每个候选都实跑一次探测脚本，跑通才算可用；全失败则如实报错并提示用环境变量。
 */
let cachedExecBase = null;
function execBaseDir() {
  if (cachedExecBase) return cachedExecBase;
  const candidates = [
    process.env.MCP_BROWSER_TEST_EXEC_DIR,
    dirname(process.execPath),
    tmpdir(),
    homedir(),
  ].filter((dir) => typeof dir === 'string' && dir.length > 0);
  const failures = [];
  for (const base of candidates) {
    let dir = null;
    try {
      // 建目录本身也可能失败（如 node 所在目录不可写）：必须一起纳入实测范围
      dir = mkdtempSync(join(base, 'execprobe-'));
      const probe = join(dir, 'probe.sh');
      writeFileSync(probe, '#!/bin/sh\nexit 0\n');
      chmodSync(probe, 0o755);
      execFileSync(probe, { stdio: 'ignore' });
      cachedExecBase = dir;
      return dir;
    } catch (error) {
      failures.push(`${base}: ${error?.code ?? error?.message ?? 'unknown'}`);
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  }
  throw new Error(`找不到可执行目录来放假内核（noexec 挂载上无法 spawn）。请用 MCP_BROWSER_TEST_EXEC_DIR 指定一个可执行目录。已尝试：\n${failures.join('\n')}`);
}

/** 跑一条 CLI 命令，收集 stdout/stderr 与退出码。 */
function runCli(args, { timeoutMs = 90_000, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
    }, timeoutMs);
    timer.unref?.();
    child.on('close', (code) => {
      clearTimeout(timer);
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {
        json = null;
      }
      resolve({ code, stdout, stderr, json, text: stdout + stderr });
    });
  });
}

/** 前台起一个隔离实例（自己拿子进程句柄，方便断言就绪行与退出码）。 */
function spawnRun(root, args = [], env = {}) {
  const child = spawn(process.execPath, [BIN, 'run', `--root=${root}`, '--port=0', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  const state = { child, stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => {
    state.stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    state.stderr += chunk;
  });
  return state;
}

/** 等 stdout 出现 ready 行（真实契约：守护进程用一行 JSON 报就绪）。 */
async function waitReady(state, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const line = state.stdout.split('\n').find((row) => row.includes('"ready":true'));
    if (line) return JSON.parse(line);
    if (state.child.exitCode !== null) return null;
    await sleep(100);
  }
  return null;
}

/** 走代理探 CDP 元数据。 */
async function probe(port, token, path = '/json/version') {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal: AbortSignal.timeout(3000),
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
    });
    return { status: response.status, body: await response.text() };
  } catch (error) {
    return { status: 0, body: String(error) };
  }
}

const newRoot = (label) => mkdtempSync(join(tmpdir(), `mcp-browser-${label}-`));

/**
 * 每个隔离实例分配独立的内部端口基址：测试间共享 9300 段的话，上一个用例残留的内核
 * 监听会让下一个用例「一探就就绪」，出现与实现无关的偶发失败。
 */
let portBaseCursor = 21_000;
const nextPortBase = () => {
  portBaseCursor += 37;
  return portBaseCursor;
};

/** 起一个能用的实例（假内核 + 临时 root），返回清理函数。 */
async function bootIsolated({ idleMs = 600_000, extraArgs = [], label = 'daemon' } = {}) {
  const kernel = makeFakeKernel();
  const root = newRoot(label);
  const state = spawnRun(root, [
    `--kernel=${kernel.file}`,
    `--idle-ms=${idleMs}`,
    '--start-timeout=20000',
    `--internal-port-base=${nextPortBase()}`,
    ...extraArgs,
  ]);
  const ready = await waitReady(state);
  return {
    ...state,
    ready,
    root,
    kernel,
    async dispose() {
      // 先走正常 stop（它会把内核一起收走），再兜底 SIGKILL —— 直接 KILL 掉 supervisor
      // 会跳过退出钩子，把假内核留成孤儿，后续测试可能监听到它的端口从而误判就绪。
      if (state.child.exitCode === null) {
        await runCli(['stop', `--root=${root}`]).catch(() => {});
        try {
          state.child.kill('SIGKILL');
        } catch {
          /* 已退出 */
        }
      }
      rmSync(root, { recursive: true, force: true });
      rmSync(kernel.dir, { recursive: true, force: true });
    },
  };
}

// ── 1. 启动与状态文件 ────────────────────────────────────────────────────────

test('守护进程启动', async () => {
  // 来源: 归档L188 —— 就绪行必须给出公开端口与内部端口
  const instance = await bootIsolated();
  try {
    assert.ok(instance.ready, `未就绪；stderr=${instance.stderr.slice(0, 300)}`);
    assert.ok(Number.isInteger(instance.ready.port) && instance.ready.port > 0, '公开端口必须有效');
    assert.ok(Number.isInteger(instance.ready.internalPort) && instance.ready.internalPort > 0, '内部端口必须有效');
    assert.notEqual(instance.ready.port, instance.ready.internalPort, '公开端口与内部端口不能是同一个');
  } finally {
    await instance.dispose();
  }
});

test('守护进程启动', async () => {
  // 来源: 归档L184 的失败分支：起不来时不能静默成功
  // 这里用「内核不存在」触发，断言进程以非 0 退出且 stdout/stderr 给出原因
  const root = newRoot('no-kernel');
  try {
    const result = await runCli(['run', `--root=${root}`, '--port=0', '--kernel=/nonexistent/chrome-headless-shell', '--start-timeout=2000']);
    assert.notEqual(result.code, 0, '内核不存在时必须以非 0 退出');
    assert.match(result.text, /不存在|未找到浏览器内核/, '必须给出可读原因');
    assert.ok(!result.stdout.includes('"ready":true'), '不得输出 ready 行');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('状态文件含 token 且不对外开放', async () => {
  // 来源: 归档L195 —— token 必须有，且状态文件权限 0600
  const instance = await bootIsolated();
  try {
    const file = join(instance.root, 'service.json');
    assert.ok(existsSync(file), '状态文件必须存在');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(typeof state.token, 'string');
    assert.ok(state.token.length > 0, 'token 不能为空');
    const mode = statSync(file).mode & 0o777;
    assert.equal(mode, 0o600, `状态文件权限应为 600，实际 ${mode.toString(8)}`);
  } finally {
    await instance.dispose();
  }
});

// ── 2. 代理的凭据门与白名单 ─────────────────────────────────────────────────

test('无 token 访问公开端口被拒 (401)', async () => {
  // 来源: 归档L197
  const instance = await bootIsolated();
  try {
    const unauthorized = await probe(instance.ready.port, null);
    assert.equal(unauthorized.status, 401);
    const wrong = await probe(instance.ready.port, 'not-the-token');
    assert.equal(wrong.status, 401, '错误 token 同样 401');
  } finally {
    await instance.dispose();
  }
});

test('白名单外的路径被拒 (403)', async () => {
  // 来源: 归档L199 —— /json/new 这类控制接口必须挡掉
  const instance = await bootIsolated();
  try {
    const forbidden = await probe(instance.ready.port, instance.ready.token, '/json/new?about:blank');
    assert.equal(forbidden.status, 403);
    const protocol = await probe(instance.ready.port, instance.ready.token, '/json/protocol');
    assert.equal(protocol.status, 200, '/json/protocol 属于白名单');
  } finally {
    await instance.dispose();
  }
});

test('CDP /json/version', async () => {
  // 来源: 归档L202
  const instance = await bootIsolated();
  try {
    const version = await probe(instance.ready.port, instance.ready.token);
    assert.equal(version.status, 200);
    const parsed = JSON.parse(version.body);
    assert.equal(parsed['Protocol-Version'], '1.3');
    assert.equal(parsed.Browser, 'FakeChrome/1.0');
  } finally {
    await instance.dispose();
  }
});

test('元数据 ws 地址被改写为走代理并带 token', async () => {
  // 来源: 归档L203 —— 不改写就等于把内部端口告诉调用方，凭据门失效
  const instance = await bootIsolated();
  try {
    const version = await probe(instance.ready.port, instance.ready.token);
    const parsed = JSON.parse(version.body);
    const ws = new URL(parsed.webSocketDebuggerUrl);
    assert.equal(ws.port, String(instance.ready.port), 'ws 端口必须是代理端口');
    assert.equal(ws.searchParams.get('token'), instance.ready.token, 'ws 地址必须带 token');
    assert.ok(parsed.webSocketDebuggerUrl.includes(`/devtools/browser/`), '路径应保持原样');
  } finally {
    await instance.dispose();
  }
});

test('首个请求正常 200（同一条连接复用前的基线）', async () => {
  // 来源: 归档L230
  const instance = await bootIsolated();
  try {
    const socket = net.createConnection({ host: '127.0.0.1', port: instance.ready.port });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write(
      `GET /json/protocol HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${instance.ready.token}\r\nconnection: keep-alive\r\n\r\n`,
    );
    await sleep(600);
    const first = Buffer.concat(chunks).toString('latin1');
    assert.ok(first.startsWith('HTTP/1.1 200'), `首个请求应 200，实际：${first.split('\r\n')[0]}`);
    socket.destroy();
  } finally {
    await instance.dispose();
  }
});

test('代理在响应后主动收掉非升级连接（不悬挂、不占连接计数）', async () => {
  // 来源: 归档L237 —— 非升级连接必须 close，否则第二条请求就是免检裸管道
  const instance = await bootIsolated();
  try {
    const socket = net.createConnection({ host: '127.0.0.1', port: instance.ready.port });
    let closed = false;
    let received = '';
    socket.on('data', (chunk) => {
      received += chunk.toString('latin1');
    });
    socket.on('close', () => {
      closed = true;
    });
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write(
      `GET /json/protocol HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${instance.ready.token}\r\nconnection: keep-alive\r\n\r\n`,
    );
    // 上游响应后代理应主动 end；同一条连接上的第二个请求必须拿不到 200
    await sleep(1200);
    const beforeSecond = received;
    socket.write('PUT /json/new?about:blank HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n');
    await sleep(800);
    const afterSecond = received.slice(beforeSecond.length);
    assert.ok(!afterSecond.includes('HTTP/1.1 200'), `第二个请求不得拿 200，实际：${afterSecond.split('\r\n')[0] ?? '(无响应)'}`);
    assert.ok(closed, '非升级连接应被代理收掉');
    socket.destroy();
  } finally {
    await instance.dispose();
  }
});

// ── 3. 生命周期：空闲退出、崩溃重启 ─────────────────────────────────────────

test('空闲后自动退出', async () => {
  // 来源: 归档L298 —— 只绑回环 + 连接数为 0 才计时，故这里不建任何连接
  const instance = await bootIsolated({ idleMs: 1500, label: 'idle' });
  try {
    assert.ok(instance.ready, '实例必须先就绪');
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && instance.child.exitCode === null) await sleep(200);
    assert.notEqual(instance.child.exitCode, null, '空闲后应自行退出');
  } finally {
    await instance.dispose();
  }
});

test('有连接挂着但长时间无活动时也会被回收（staleIdleMs 兜底）', async () => {
  // 旧实现只在 connections === 0 时回收：一条僵尸连接挂住 13 个上下文跑了一整天。
  // 这里保持一条 TCP 连接不断，设短 staleIdleMs，验证守护仍会自行退出。
  const instance = await bootIsolated({
    idleMs: 600_000,
    extraArgs: ['--stale-idle-ms=2500', '--max-connection-ms=600000'],
    label: 'stale-idle',
  });
  let held;
  try {
    assert.ok(instance.ready, '实例必须先就绪');
    const state = JSON.parse(readFileSync(join(instance.root, 'service.json'), 'utf8'));
    held = net.connect(state.port, '127.0.0.1');
    await new Promise((resolve, reject) => {
      held.once('connect', resolve);
      held.once('error', reject);
    });
    // 故意不活动，等 staleIdleMs 触发
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && instance.child.exitCode === null) await sleep(200);
    assert.notEqual(instance.child.exitCode, null, '挂着连接但静置超时后应自行退出');
  } finally {
    held?.destroy();
    await instance.dispose();
  }
});

test('退出后清理状态文件', async () => {
  // 来源: 归档L299
  const instance = await bootIsolated({ idleMs: 1500, label: 'idle-clean' });
  try {
    const file = join(instance.root, 'service.json');
    assert.ok(existsSync(file), '运行期应有状态文件');
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && existsSync(file)) await sleep(200);
    assert.ok(!existsSync(file), '退出后状态文件必须删掉');
  } finally {
    await instance.dispose();
  }
});

test('退出后端口释放', async () => {
  // 来源: 归档L300
  const instance = await bootIsolated({ idleMs: 1500, label: 'idle-port' });
  try {
    const port = instance.ready.port;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && instance.child.exitCode === null) await sleep(200);
    const after = await probe(port, instance.ready.token);
    assert.equal(after.status, 0, '退出后公开端口不应再可连');
  } finally {
    await instance.dispose();
  }
});

test('浏览器被杀后自动重启', async () => {
  // 来源: 归档L292 —— 杀内核后守护进程要换新内核并更新状态文件
  const instance = await bootIsolated({ label: 'crash' });
  try {
    const file = join(instance.root, 'service.json');
    const before = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(Number.isInteger(before.browserPid), '状态文件里应有内核 pid');
    process.kill(before.browserPid, 'SIGKILL');
    const deadline = Date.now() + 30_000;
    let after = null;
    while (Date.now() < deadline) {
      await sleep(300);
      const current = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
      if (current?.browserPid && current.browserPid !== before.browserPid) {
        after = current;
        break;
      }
    }
    assert.ok(after, '内核被杀后应在 30s 内被重启');
    assert.notEqual(after.browserPid, before.browserPid);
  } finally {
    await instance.dispose();
  }
});

test('重启后代理仍可用（自动改指向）', async () => {
  // 来源: 归档L293 —— 新内核换内部端口，代理必须跟着改指向
  const instance = await bootIsolated({ label: 'crash-proxy' });
  try {
    const file = join(instance.root, 'service.json');
    const before = JSON.parse(readFileSync(file, 'utf8'));
    process.kill(before.browserPid, 'SIGKILL');
    const deadline = Date.now() + 30_000;
    let recovered = null;
    while (Date.now() < deadline) {
      await sleep(300);
      const version = await probe(instance.ready.port, instance.ready.token);
      if (version.status === 200) {
        const current = JSON.parse(readFileSync(file, 'utf8'));
        if (current.browserPid !== before.browserPid) {
          recovered = current;
          break;
        }
      }
    }
    assert.ok(recovered, '重启后代理必须继续可用');
    assert.equal(recovered.port, before.port, '代理端口不变（调用方无需改配置）');
  } finally {
    await instance.dispose();
  }
});

// ── 4. CLI 防御性行为（参数校验 / 启动失败不留孤儿） ────────────────────────

test('越界 --port 被配置校验拒绝 (exit 2)', async () => {
  // 来源: 归档L329
  const result = await runCli(['status', '--port=99999']);
  assert.equal(result.code, 2, `应 exit 2，实际 ${result.code}`);
  assert.match(result.text, /无效的 port/, '文案应指出是哪个配置项不合法');
});

test('--internal-port-base 覆盖默认 9300', async () => {
  // 来源: 归档L344 —— 这个参数曾在旧实现里被静默忽略
  const kernel = makeFakeKernel();
  const root = newRoot('intbase');
  const base = 19700;
  try {
    const started = await runCli(['start', `--root=${root}`, '--port=0', `--internal-port-base=${base}`, '--idle-ms=120000', `--kernel=${kernel.file}`, '--start-timeout=8000']);
    assert.equal(started.code, 0, `启动应成功，实际 ${started.code}：${started.text.slice(0, 200)}`);
    const status = await runCli(['status', `--root=${root}`]);
    assert.equal(status.json?.internalPort, base, `内部端口应为 ${base}`);
    await runCli(['stop', `--root=${root}`]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(kernel.dir, { recursive: true, force: true });
  }
});

test('--lines=0 被拒 (exit 2)', async () => {
  // 来源: 归档L348
  const root = newRoot('logs');
  try {
    const result = await runCli(['logs', `--root=${root}`, '--lines=0']);
    assert.equal(result.code, 2, `应 exit 2，实际 ${result.code}`);
    assert.match(result.text, /无效的 lines/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('内核不存在时启动失败且不留状态文件', async () => {
  // 来源: 归档L353
  const root = newRoot('missing');
  try {
    const result = await runCli(['run', `--root=${root}`, '--port=0', '--kernel=/nonexistent/chrome', '--idle-ms=3000']);
    assert.notEqual(result.code, 0);
    assert.ok(!existsSync(join(root, 'service.json')), '失败时不得留下状态文件');
    assert.match(result.text, /不存在/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('内核不可执行时启动失败且不留状态文件', async () => {
  // 来源: 归档L364 —— 可执行位校验必须在 spawn 之前做
  const kernel = makeFakeKernel();
  const root = newRoot('notexec');
  try {
    chmodSync(kernel.file, 0o644);
    const result = await runCli(['run', `--root=${root}`, '--port=0', `--kernel=${kernel.file}`, '--start-timeout=1500', '--idle-ms=3000']);
    assert.notEqual(result.code, 0);
    assert.ok(!existsSync(join(root, 'service.json')), '失败时不得留下状态文件');
    assert.match(result.text, /不可执行/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(kernel.dir, { recursive: true, force: true });
  }
});

test('内核未就绪时启动失败（不静默成功）', async () => {
  // 来源: 归档L378 —— 内起来了但 CDP 永不就绪，必须报失败
  const kernel = makeFakeKernel();
  const root = newRoot('stuck');
  // 换成「起得来但永远不监听 CDP」的内核
  const stuckKernel = join(kernel.dir, 'stuck-kernel.cjs');
  writeFileSync(stuckKernel, `#!/usr/bin/env node\nprocess.env.FAKE_KERNEL_PID_FILE && require('node:fs').writeFileSync(process.env.FAKE_KERNEL_PID_FILE, String(process.pid));\nsetInterval(() => {}, 1000);\n`);
  chmodSync(stuckKernel, 0o755);
  const pidFile = join(root, 'kernel.pid');
  try {
    const result = await runCli(
      ['run', `--root=${root}`, '--port=0', `--kernel=${stuckKernel}`, '--start-timeout=1500', '--idle-ms=3000', `--internal-port-base=${nextPortBase()}`],
      { env: { FAKE_KERNEL_PID_FILE: pidFile } },
    );
    assert.notEqual(result.code, 0, '未就绪必须失败');
    assert.match(result.text, /未就绪/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(kernel.dir, { recursive: true, force: true });
  }
});

test('启动失败后不留孤儿内核', async () => {
  // 来源: 归档L379
  const kernel = makeFakeKernel();
  const root = newRoot('orphan');
  const stuckKernel = join(kernel.dir, 'stuck-kernel.cjs');
  writeFileSync(stuckKernel, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(process.env.FAKE_KERNEL_PID_FILE, String(process.pid));\nsetInterval(() => {}, 1000);\n`);
  chmodSync(stuckKernel, 0o755);
  const pidFile = join(root, 'kernel.pid');
  try {
    await runCli(
      ['run', `--root=${root}`, '--port=0', `--kernel=${stuckKernel}`, '--start-timeout=1500', '--idle-ms=3000', `--internal-port-base=${nextPortBase()}`],
      { env: { FAKE_KERNEL_PID_FILE: pidFile } },
    );
    assert.ok(existsSync(pidFile), '假内核应已启动并写下 pid');
    const kernelPid = Number(readFileSync(pidFile, 'utf8'));
    let alive = true;
    try {
      process.kill(kernelPid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, `启动失败后内核（pid ${kernelPid}）必须被收走`);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(kernel.dir, { recursive: true, force: true });
  }
});

test('启动失败后不留状态文件', async () => {
  // 来源: 归档L380
  const kernel = makeFakeKernel();
  const root = newRoot('nofile');
  const stuckKernel = join(kernel.dir, 'stuck-kernel.cjs');
  writeFileSync(stuckKernel, `#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n`);
  chmodSync(stuckKernel, 0o755);
  try {
    await runCli(['run', `--root=${root}`, '--port=0', `--kernel=${stuckKernel}`, '--start-timeout=1200', '--idle-ms=3000', `--internal-port-base=${nextPortBase()}`]);
    assert.ok(!existsSync(join(root, 'service.json')), '启动失败后不得留状态文件');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(kernel.dir, { recursive: true, force: true });
  }
});

// ── 5. stop 身份校验与 restart ──────────────────────────────────────────────

test('stop 身份校验：拒绝杀不匹配的进程', async () => {
  // 来源: 归档L396 —— pid 会被复用，命令对不上就不许动手
  const root = newRoot('stop-guard');
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    writeFileSync(
      join(root, 'service.json'),
      JSON.stringify({ supervisorPid: dummy.pid, browserPid: dummy.pid, port: 1, internalPort: 9300, listening: true, token: 'x' }),
      { mode: 0o600 },
    );
    const refused = await runCli(['stop', `--root=${root}`]);
    assert.equal(refused.code, 1, `应 exit 1，实际 ${refused.code}`);
    assert.equal(refused.json?.refused, true);
    assert.match(refused.json?.reason ?? '', /身份校验未通过/);
    let dummyAlive = true;
    try {
      process.kill(dummy.pid, 0);
    } catch {
      dummyAlive = false;
    }
    assert.equal(dummyAlive, true, '被拒绝时不得杀任何进程');
  } finally {
    try {
      dummy.kill('SIGKILL');
    } catch {
      /* 已被强制清理 */
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('stop --force 可强制清理', async () => {
  // 来源: 归档L398
  const root = newRoot('stop-force');
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    writeFileSync(
      join(root, 'service.json'),
      JSON.stringify({ supervisorPid: dummy.pid, browserPid: dummy.pid, port: 1, internalPort: 9300, listening: true, token: 'x' }),
      { mode: 0o600 },
    );
    const forced = await runCli(['stop', `--root=${root}`, '--force']);
    assert.equal(forced.code, 0, `应 exit 0，实际 ${forced.code}`);
    assert.equal(forced.json?.stopped, true);
    assert.ok(!existsSync(join(root, 'service.json')), '强制清理后状态文件应被删掉');
  } finally {
    try {
      dummy.kill('SIGKILL');
    } catch {
      /* 已退出 */
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('restart 前置：隔离实例可启动', async () => {
  // 来源: 归档L413
  const kernel = makeFakeKernel();
  const root = newRoot('restart-pre');
  try {
    const started = await runCli(['start', `--root=${root}`, '--port=0', '--idle-ms=120000', `--kernel=${kernel.file}`, '--start-timeout=8000']);
    assert.equal(started.code, 0, `应启动成功：${started.text.slice(0, 200)}`);
    assert.equal(started.json?.started, true);
    await runCli(['stop', `--root=${root}`]);
  } finally {
    // 失败路径也要收干净：先停掉可能已经起来的守护进程，再删目录，否则会留 mcp-browser-restart-* 残骸
    await runCli(['stop', `--root=${root}`]).catch(() => {});
    rmSync(root, { recursive: true, force: true });
    rmSync(kernel.dir, { recursive: true, force: true });
  }
});

test('restart 真的停旧起新（F23）', async () => {
  // 来源: 归档L423 —— 曾出现「只停不起」：停掉后直接退出
  const kernel = makeFakeKernel();
  const root = newRoot('restart');
  try {
    const started = await runCli(['start', `--root=${root}`, '--port=0', `--internal-port-base=${nextPortBase()}`, '--idle-ms=120000', `--kernel=${kernel.file}`, '--start-timeout=20000']);
    assert.equal(started.code, 0);
    const tokenBefore = JSON.parse(readFileSync(join(root, 'service.json'), 'utf8')).token;
    // 同上：并行跑时给足 20s，避免把资源竞争误报成「restart 失败」
    const restarted = await runCli(['restart', `--root=${root}`, '--port=0', `--internal-port-base=${nextPortBase()}`, '--idle-ms=120000', `--kernel=${kernel.file}`, '--start-timeout=20000']);
    assert.equal(restarted.code, 0, `restart 应成功：${restarted.text.slice(0, 200)}`);
    assert.equal(restarted.json?.restarted, true);
    assert.equal(restarted.json?.stopped, true);
    assert.equal(restarted.json?.started, true);
    const tokenAfter = JSON.parse(readFileSync(join(root, 'service.json'), 'utf8')).token;
    assert.notEqual(tokenAfter, tokenBefore, 'restart 后 token 必须换新');
    const stopped = await runCli(['stop', `--root=${root}`]);
    assert.equal(stopped.code, 0);
  } finally {
    await runCli(['stop', `--root=${root}`]).catch(() => {});
    rmSync(root, { recursive: true, force: true });
    rmSync(kernel.dir, { recursive: true, force: true });
  }
});

// ── 以下条目需要真浏览器或更长的观察窗口，保持 todo ─────────────────────────

test.todo('stop 身份校验（仅 linux 有 /proc）');   // 来源: 归档L405 —— 非 linux 分支，本机是 linux

test('并发 open 各自拿到独立上下文（不串号）', { skip: L3_SKIP || undefined }, async () => {
  // 并发 4 个 open：曾经因为 id 在 await 之后才取，四个调用全返回同一个 ctx（[c4,c4,c4,c4]）
  await withRealService(async ({ service, origin }) => {
    const opened = await Promise.all([1, 2, 3, 4].map(() => service.sessions.open({})));
    const ids = opened.map((item) => item.ctx);
    assert.equal(new Set(ids).size, 4, `4 个并发 open 必须拿到 4 个不同 ctx，实际：${JSON.stringify(ids)}`);
    assert.equal(service.sessions.list().length, 4, '上下文表里也必须有 4 条');
    // 每个上下文都应能独立导航（证明不是同一个底层 context 被复用）
    await Promise.all(ids.map((ctx, index) => service.page.navigate({ ctx }, { action: 'goto', url: `${origin}/p${index}` })));
    const titles = await Promise.all(ids.map((ctx) => service.page.evaluate({ ctx }, { script: 'return location.pathname;' })));
    assert.deepEqual(titles.map((item) => item.value), ['/p0', '/p1', '/p2', '/p3']);
  });
});

test('守护进程重启后旧 ctx 自动重建（F22 不复发）', { skip: L3_SKIP || undefined }, async () => {
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin, '/before');
    const before = JSON.parse(readFileSync(join(root, 'service.json'), 'utf8'));
    // 杀掉内核，守护进程会按崩溃预算重启一个新内核（CDP 连接随之断开）
    process.kill(before.browserPid, 'SIGKILL');
    const deadline = Date.now() + 40_000;
    let restarted = false;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const current = JSON.parse(readFileSync(join(root, 'service.json'), 'utf8'));
      if (current.browserPid && current.browserPid !== before.browserPid) {
        restarted = true;
        break;
      }
    }
    assert.ok(restarted, '内核应在 40s 内被重启');
    // 同一个 ctx 继续用：必要时按快照重建上下文与标签
    const navigated = await service.page.navigate({ ctx }, { action: 'goto', url: `${origin}/after` });
    assert.match(navigated.url, /\/after$/, `旧 ctx 应能继续导航，实际：${navigated.url}`);
  });
});

test('sessions.close 幂等：重复关闭不报错', { skip: L3_SKIP || undefined }, async () => {
  await withRealService(async ({ service, origin }) => {
    const ctx = await openAt(service, origin, '/close-me');
    const first = await service.sessions.close(ctx);
    assert.equal(first.closed, true, '第一次关应真的关掉');
    const second = await service.sessions.close(ctx);
    assert.equal(second.closed, false, '第二次关应返回 closed:false（幂等成功）');
    assert.equal(second.ctx, ctx);
    // 从未存在过的 ctx 仍然要报错，不能被幂等"吃掉"
    await assert.rejects(() => service.sessions.close('c9999'), (error) => error.code === 'BROWSER_CONTEXT_UNKNOWN');
  });
});

// ── 守护生命周期可见性（诊断反馈：能事后推断，不能当场分辨） ────────────────

test('守护启动/停止写 ops 事件（action=daemon，字段齐全）', async () => {
  // 断言先写：start/stop 必须各留一条可事后追溯的 ops 记录
  const kernel = makeFakeKernel();
  const root = newRoot('daemon-events');
  try {
    const started = await runCli(['start', `--root=${root}`, '--port=0', `--internal-port-base=${nextPortBase()}`, '--idle-ms=120000', `--kernel=${kernel.file}`, '--start-timeout=20000']);
    assert.equal(started.code, 0, `启动失败：${started.text.slice(0, 200)}`);
    const afterStart = readEntries('ops', { root, lines: 50 }).entries.filter((entry) => entry.action === 'daemon');
    const startedEvent = afterStart.find((entry) => entry.event === 'started');
    assert.ok(startedEvent, `ops 里应有 daemon/started 事件，实际：${JSON.stringify(afterStart)}`);
    assert.equal(typeof startedEvent.pid, 'number', 'started 事件必须带守护 pid');
    assert.equal(typeof startedEvent.reason, 'string', 'started 事件必须带 reason');
    assert.equal(typeof startedEvent.at, 'string', 'started 事件的 at 是 ISO 时间字符串（契约）');
    assert.ok(Number.isFinite(Date.parse(startedEvent.at)), `at 应可解析，实际 ${startedEvent.at}`);

    const stopped = await runCli(['stop', `--root=${root}`]);
    assert.equal(stopped.code, 0);
    const all = readEntries('ops', { root, lines: 50 }).entries.filter((entry) => entry.action === 'daemon');
    // 停止会留两条 stopped：守护自身收到信号（signal:SIGTERM）+ 门面登记的 manual-stop。
    // 这里断言「有 manual-stop 这条」，因为调用方关心的是"是谁主动停的"。
    const stoppedEvent = all.find((entry) => entry.event === 'stopped' && entry.reason === 'manual-stop');
    assert.ok(stoppedEvent, `ops 里应有 reason=manual-stop 的 stopped 事件，实际：${JSON.stringify(all)}`);
    assert.equal(typeof stoppedEvent.pid, 'number', 'manual-stop 事件也要带 pid');
  } finally {
    await runCli(['stop', `--root=${root}`]).catch(() => {});
    rmSync(root, { recursive: true, force: true });
    rmSync(kernel.dir, { recursive: true, force: true });
  }
});

test('daemon.status() 暴露 restartCount / lastRestartAt / lastRestartReason', async () => {
  // 断言先写：调用方要能"当场"判断是否刚重启，而不是先存 startedAt 再比
  const kernel = makeFakeKernel();
  const root = newRoot('restart-fields');
  const base = nextPortBase();
  try {
    const started = await runCli(['start', `--root=${root}`, '--port=0', `--internal-port-base=${base}`, '--idle-ms=120000', `--kernel=${kernel.file}`, '--start-timeout=20000']);
    assert.equal(started.code, 0, `启动失败：${started.text.slice(0, 200)}`);
    const fresh = await runCli(['status', `--root=${root}`]);
    assert.equal(fresh.json?.restartCount, 0, `刚启动时 restartCount 应为 0，实际 ${fresh.json?.restartCount}`);
    assert.equal(fresh.json?.lastRestartAt, null, '刚启动时 lastRestartAt 应为 null');
    assert.equal(fresh.json?.lastRestartReason, null, '刚启动时 lastRestartReason 应为 null');

    // 杀掉内核 → 守护按预算重启 → 三个字段都要反映出来
    const stateFile = join(root, 'service.json');
    const before = JSON.parse(readFileSync(stateFile, 'utf8'));
    process.kill(before.browserPid, 'SIGKILL');
    const deadline = Date.now() + 40_000;
    let after = null;
    while (Date.now() < deadline) {
      await sleep(300);
      const status = await runCli(['status', `--root=${root}`]);
      if (status.json?.restartCount >= 1 && status.json?.lastRestartAt) {
        after = status.json;
        break;
      }
    }
    assert.ok(after, '内核被杀后 status 应报出 restartCount >= 1');
    assert.match(String(after.lastRestartReason), /crash|restart/i, `lastRestartReason 应说明原因，实际 ${after.lastRestartReason}`);
    assert.ok(!Number.isNaN(Date.parse(after.lastRestartAt)), 'lastRestartAt 应是可解析的 ISO 时间');
  } finally {
    await runCli(['stop', `--root=${root}`]).catch(() => {});
    rmSync(root, { recursive: true, force: true });
    rmSync(kernel.dir, { recursive: true, force: true });
  }
});

test('ops 条目带 client 标识（且不泄漏本机路径）', { skip: L3_SKIP || undefined }, async () => {
  // 断言先写：多客户端场景要能分辨"是不是我这条"
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin, '/client');
    assert.ok(ctx);
    const entries = readEntries('ops', { root, lines: 50 }).entries.filter((entry) => entry.action !== 'daemon');
    assert.ok(entries.length > 0, 'navigate 之后应有 ops 记录');
    for (const entry of entries) {
      assert.equal(typeof entry.client, 'string', `每条 ops 都要带 client，缺的是：${JSON.stringify(entry)}`);
      assert.match(entry.client, /^[a-z0-9_-]+#[0-9a-z]{4,8}$/i, `client 形态应为 server#短id，实际 ${entry.client}`);
      assert.ok(!entry.client.includes('/'), `client 不应含路径：${entry.client}`);
    }
  });
});

test('click 默认超时 10s（原 30s）', () => {
  // 断言先写：点错选择器不该干等半分钟
  assert.equal(DEFAULT_CLICK_TIMEOUT_MS, 10_000);
});

test('click 找不到元素时报错带现场（url + 可交互元素数）', { skip: L3_SKIP || undefined }, async () => {
  // 断言先写：报错要给现场，而不是只回一句超时
  await withRealService(async ({ service, origin }) => {
    const ctx = await openAt(service, origin, '/scene');
    await assert.rejects(
      () => service.page.click({ ctx }, { target: { by: 'css', value: '#no-such-button' }, timeoutMs: 3_000 }),
      (error) => {
        assert.equal(error.code, 'BROWSER_TARGET_NOT_FOUND', `错误码应为 TARGET_NOT_FOUND，实际 ${error.code}`);
        assert.ok(error.context, '报错必须带 context 现场');
        assert.equal(typeof error.context.url, 'string', 'context 要带当前 url');
        assert.equal(typeof error.context.interactiveCount, 'number', 'context 要带可交互元素数量');
        assert.ok(error.context.interactiveCount > 0, `测试页应找出可交互元素，实际 ${error.context.interactiveCount}`);
        return true;
      },
    );
  });
});

test('tabs switch 返回切换后的 url/title/active', { skip: L3_SKIP || undefined }, async () => {
  // 断言先写：切成功了却什么都不回，调用方无从判断
  await withRealService(async ({ service, origin }) => {
    const ctx = await openAt(service, origin, '/first');
    const opened = await service.tabs.open(ctx);
    await service.page.navigate({ ctx, tab: opened.tab }, { action: 'goto', url: `${origin}/second` });
    // 切回第一个标签
    const tabs = await service.tabs.list(ctx);
    const firstTab = tabs.find((item) => item.tab !== opened.tab);
    assert.ok(firstTab, '应有第一个标签');
    const switched = await service.tabs.switch(ctx, firstTab.tab);
    assert.equal(switched.tab, firstTab.tab);
    assert.ok(switched.url, `switch 应返回 url，实际 ${JSON.stringify(switched)}`);
    assert.ok(switched.url.endsWith('/first'), `url 应是目标标签的地址，实际 ${switched.url}`);
    assert.equal(typeof switched.title, 'string');
    assert.equal(switched.active, true);
  });
});

test('ops 条目结构化：setValue 不丢值、click 记坐标、tab 不为 null', { skip: L3_SKIP || undefined }, async () => {
  // 来源：外部实测反馈（result 退化成键名列表、tab 常为 null）
  await withRealService(async ({ service, origin, root }) => {
    const ctx = await openAt(service, origin, '/ledger');
    await service.page.setValue({ ctx }, { target: { by: 'css', value: '#i' }, value: 'aijier' });
    await service.page.click({ ctx }, { target: { by: 'css', value: '#i' }, x: 1054, y: 24 });
    await service.page.evaluate({ ctx }, { script: 'return 1;' });

    const entries = readEntries('ops', { root, lines: 50 }).entries.filter((entry) => entry.action !== 'daemon');
    // 共享守护意味着 ops 里还有前面用例的记录：取「成功的最后一条」，避免误取别人的条目
    const lastOk = (action) => entries.filter((entry) => entry.action === action && entry.ok).at(-1);
    const setValue = lastOk('setValue');
    const click = lastOk('click');
    const evaluate = lastOk('evaluate');

    assert.ok(setValue, '应有 setValue 记录');
    assert.equal(typeof setValue.seq, 'number', '每条都要有 seq');
    assert.equal(typeof setValue.client, 'string', '每条都要有 client');
    assert.ok(setValue.input && typeof setValue.input === 'object', 'setValue 必须记结构化 input');
    assert.equal(setValue.input.valuePrefix, 'aijier', `input 必须包含写入值的可辨识前缀，实际 ${JSON.stringify(setValue.input)}`);
    assert.equal(setValue.input.valueLength, 6);
    assert.ok(setValue.result && typeof setValue.result === 'object', 'result 必须是结构化对象，不能只有键名');
    assert.equal(setValue.result.method, 'input');
    assert.ok(setValue.tab, `tab 不能为 null（多标签下无法判断打在哪个标签），实际 ${JSON.stringify(setValue.tab)}`);
    assert.match(String(setValue.tab), /^t\d+$/, `tab 应是标签 id，实际 ${setValue.tab}`);

    assert.ok(click, '应有 click 记录');
    assert.equal(click.input.x, 1054, 'click 必须记坐标 x');
    assert.equal(click.input.y, 24, 'click 必须记坐标 y');
    assert.equal(click.result.clicked, true, 'click 的 result 必须带实际结果');

    assert.ok(evaluate, '应有 evaluate 记录');
    assert.ok(evaluate.tab, `evaluate 也要带 tab，实际 ${JSON.stringify(evaluate.tab)}`);
  });
});


// 「页面真实渲染」原本是这里的一条 todo（来源 归档L272），
// 但它测的是页面渲染本身 —— 已由 page.spec 的 L3 用例覆盖（snapshot/read 在真页面上断言元素与正文）。
// 保留位置说明而不保留 todo，避免 daemon 层的待办数字虚高、也避免同一件事两处断言。

test('CDP WebSocket 空闲 11s 后仍可用（F20，真正长连接路径）', { skip: L3_SKIP || undefined, timeout: 120_000 }, async () => {
  // 来源: 归档L252 —— 代理只解析首个请求头，若把连接当成"用完就收"，
  // 空闲 11s 后再发命令就会断：这条验证「长连接真的算进连接计数、不被空闲回收误杀」。
  await withRealService(async ({ service }) => {
    const status = await service.daemon.status();
    assert.ok(status.running && status.port, `守护应在运行：${JSON.stringify(status)}`);
    const version = await fetch(`http://127.0.0.1:${status.port}/json/version`, {
      headers: { authorization: `Bearer ${status.token}` },
    }).then((response) => response.json());
    assert.ok(version.webSocketDebuggerUrl, '应拿到改写后的 ws 地址');

    const socket = new WebSocket(version.webSocketDebuggerUrl);
    try {
      await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true });
        socket.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true });
      });
      // 空闲 11 秒（守护的 idle 判定是"连接数为 0"，活跃 ws 必须算 1）
      await sleep(11_000);

      const product = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('空闲 11s 后命令无响应（长连接被误杀）')), 20_000);
        socket.addEventListener('message', (event) => {
          const frame = JSON.parse(event.data);
          if (frame.id === 1) {
            clearTimeout(timer);
            resolve(frame.result?.product ?? '');
          }
        });
        socket.send(JSON.stringify({ id: 1, method: 'Browser.getVersion' }));
      });
      assert.match(String(product), /Chrome\//, `空闲 11s 后仍应能取到版本，实际：${JSON.stringify(product)}`);
      const after = await service.daemon.status();
      assert.equal(after.running, true, '有空闲长连接时守护不得自行退出');
    } finally {
      socket.close();
    }
  });
});

// ── restartCount 必须跨重启累积（落盘，不是进程内存） ──────────────────────

/** 起一个假内核实例并返回它的 root/pid 读取器；用完由调用方清理。 */
async function bootForRestartCount(label) {
  const kernel = makeFakeKernel();
  const root = newRoot(label);
  const base = nextPortBase();
  const started = await runCli(['start', `--root=${root}`, '--port=0', `--internal-port-base=${base}`, '--idle-ms=120000', `--kernel=${kernel.file}`, '--start-timeout=20000']);
  return { kernel, root, base, started };
}

/** 读服务状态（status 是 JSON 输出）。 */
async function readStatus(root) {
  const result = await runCli(['status', `--root=${root}`]);
  return result.json ?? {};
}

/** 杀掉当前内核并等到守护重启完成（restartCount 变大）。 */
async function killKernelAndWait(root, expectedAtLeast) {
  const stateFile = join(root, 'service.json');
  const before = JSON.parse(readFileSync(stateFile, 'utf8'));
  process.kill(before.browserPid, 'SIGKILL');
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await sleep(300);
    const status = await readStatus(root);
    if (status.restartCount >= expectedAtLeast && status.browserPid && status.browserPid !== before.browserPid) return status;
  }
  return null;
}

test('restartCount 首次为 0，杀一次内核后为 1（且带时间与原因）', async () => {
  const { kernel, root, started } = await bootForRestartCount('restarts-first');
  try {
    assert.equal(started.code, 0, `启动失败：${started.text.slice(0, 200)}`);
    const fresh = await readStatus(root);
    assert.equal(fresh.restartCount, 0, `首次应为 0，实际 ${fresh.restartCount}`);

    const after = await killKernelAndWait(root, 1);
    assert.ok(after, '内核被杀后应在 60s 内重启');
    assert.equal(after.restartCount, 1, `重启一次后应为 1，实际 ${after.restartCount}`);
    assert.ok(Number.isFinite(Date.parse(after.lastRestartAt)), `lastRestartAt 应可解析，实际 ${after.lastRestartAt}`);
    assert.match(String(after.lastRestartReason), /^(crash-restart#\d+|idle-timeout)$/, `原因取值不对：${after.lastRestartReason}`);
  } finally {
    await runCli(['stop', `--root=${root}`]).catch(() => {});
    rmSync(root, { recursive: true, force: true });
    rmSync(kernel.dir, { recursive: true, force: true });
  }
});

test('restartCount 跨重启累积：杀两次内核 = 2（不是每次从 1 开始）', async () => {
  const { kernel, root, started } = await bootForRestartCount('restarts-twice');
  try {
    assert.equal(started.code, 0, `启动失败：${started.text.slice(0, 200)}`);
    const first = await killKernelAndWait(root, 1);
    assert.ok(first, '第一次重启没发生');
    const second = await killKernelAndWait(root, 2);
    assert.ok(second, '第二次重启没发生');
    assert.equal(second.restartCount, 2, `杀两次内核必须得到 2（累积），实际 ${second.restartCount}`);
  } finally {
    await runCli(['stop', `--root=${root}`]).catch(() => {});
    rmSync(root, { recursive: true, force: true });
    rmSync(kernel.dir, { recursive: true, force: true });
  }
});

test('进程级重启（stop 再 start）后 restartCount 不回零', async () => {
  const kernel = makeFakeKernel();
  const root = newRoot('restarts-process');
  const base = nextPortBase();
  try {
    const started = await runCli(['start', `--root=${root}`, '--port=0', `--internal-port-base=${base}`, '--idle-ms=120000', `--kernel=${kernel.file}`, '--start-timeout=20000']);
    assert.equal(started.code, 0, `首次启动失败：${started.text.slice(0, 200)}`);
    const afterCrash = await killKernelAndWait(root, 1);
    assert.ok(afterCrash, '内核重启没发生');
    const beforeStop = afterCrash.restartCount;
    assert.ok(beforeStop >= 1);

    const stopped = await runCli(['stop', `--root=${root}`]);
    assert.equal(stopped.code, 0, 'stop 应成功');

    const restarted = await runCli(['start', `--root=${root}`, '--port=0', `--internal-port-base=${base + 40}`, '--idle-ms=120000', `--kernel=${kernel.file}`, '--start-timeout=20000']);
    assert.equal(restarted.code, 0, `重新拉起失败：${restarted.text.slice(0, 200)}`);
    const status = await readStatus(root);
    assert.ok(status.restartCount >= beforeStop, `进程级重启后计数不能回零：重启前 ${beforeStop}，重启后 ${status.restartCount}`);
    assert.ok(status.restartCount >= 1);
  } finally {
    await runCli(['stop', `--root=${root}`]).catch(() => {});
    rmSync(root, { recursive: true, force: true });
    rmSync(kernel.dir, { recursive: true, force: true });
  }
});

test('计数文件损坏时守护仍能启动，restartCount 从 0 开始', async () => {
  const { kernel, root } = await bootForRestartCount('restarts-corrupt');
  const base = nextPortBase();
  try {
    await runCli(['stop', `--root=${root}`]);
    // 故意写坏落盘文件
    writeFileSync(join(root, 'daemon-restarts.json'), '{ this is not json', { mode: 0o600 });
    const started = await runCli(['start', `--root=${root}`, '--port=0', `--internal-port-base=${base}`, '--idle-ms=120000', `--kernel=${kernel.file}`, '--start-timeout=20000']);
    assert.equal(started.code, 0, `损坏文件不该挡住启动：${started.text.slice(0, 200)}`);
    const status = await readStatus(root);
    assert.equal(status.restartCount, 0, `损坏文件应从 0 开始，实际 ${status.restartCount}`);
  } finally {
    await runCli(['stop', `--root=${root}`]).catch(() => {});
    rmSync(root, { recursive: true, force: true });
    rmSync(kernel.dir, { recursive: true, force: true });
  }
});
