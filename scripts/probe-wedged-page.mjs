#!/usr/bin/env node
/**
 * 探针：能不能造出一个「真死」的页面（渲染主线程被同步死循环占死）？
 *
 * 这是**可行性探针，不是测试**。
 * 之前失败的做法：直接在 Runtime.evaluate 里跑 while(true) —— evaluate 自己会超时并被
 * terminateExecution 打断，页面又活过来，触发不到「卡死重建」分支。
 *
 * 本探针试的做法：先让 evaluate 立刻返回，再用 setTimeout(…, 0) 在下一个任务里启动死循环
 * —— 死循环在渲染主线程上跑，之后所有 evaluate 都回不来。
 *
 * 用法（需要真内核）：
 *   MCP_BROWSER_CHROME=… LD_LIBRARY_PATH=… FONTCONFIG_FILE=… \
 *   node scripts/probe-wedged-page.mjs
 *
 * 输出：第一行给出 WEDGED=yes|no，随后是详细证据（后续 evaluate 是否超时、耗时）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 项目根：本文件在 scripts/ 下，父目录就是仓库根
const REPO = new URL('../', import.meta.url);
const { createService } = await import(new URL('lib/core/index.js', REPO).href);
const { resolveConfig } = await import(new URL('lib/core/config.mjs', REPO).href);
const { detectKernels } = await import(new URL('lib/shared/detect-browser-kernel.mjs', REPO).href);
const { existsSync } = await import('node:fs');

const kernel = detectKernels(process.env, existsSync)[0] ?? null;
if (!kernel) {
  console.error('WEDGED=unknown 原因=本机没有可用内核（设 MCP_BROWSER_CHROME）');
  process.exit(2);
}

const server = createServer((request, response) => {
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.end(`<!doctype html><title>probe${request.url}</title><h1>probe</h1><button id="b">按钮</button>`);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const root = mkdtempSync(join(tmpdir(), 'mcpb-probe-wedged-'));
const service = await createService({
  config: resolveConfig({ root, kernel: kernel.path, port: 0, idleMs: 60_000, startTimeoutMs: 30_000 }, process.env),
});

let verdict = 'no';
const evidence = [];
/** 即时输出：卡死路径很可能把进程拖到被杀，攒到最后打印会全丢。 */
const say = (line) => {
  evidence.push(line);
  console.log(`- ${line}`);
};
try {
  await service.daemon.ensure();
  const { ctx } = await service.sessions.open({});
  await service.page.navigate({ ctx }, { action: 'goto', url: `${origin}/` });
  say(`导航成功：${origin}/`);

  // 关键：evaluate 立刻返回，死循环延迟 500ms 启动。
  // 实测 delay=0 不行：CDP 的 evaluate 响应会被紧接着的死循环挡住，调用方永远等不到返回。
  await service.page.evaluate({ ctx }, { script: 'setTimeout(() => { while (true) {} }, 0); return "armed";' });
  say('死循环已注入（setTimeout 0）');
  // 等死循环真的把渲染主线程占住（delay 500ms + 余量）
  await new Promise((resolve) => setTimeout(resolve, 2_500));

  // 后续 evaluate 应该回不来
  const startedAt = Date.now();
  let timedOut = false;
  try {
    await service.page.evaluate({ ctx }, { script: 'return 1 + 1;', timeoutMs: 1_500 });
  } catch (error) {
    timedOut = true;
    say(`后续 evaluate 抛错：code=${error?.code} message=${String(error?.message).slice(0, 120)}`);
  }
  const elapsed = Date.now() - startedAt;
  say(`后续 evaluate 耗时 ${elapsed}ms，超时=${timedOut}`);

  // 再确认一次：短探针也不响应（证明是"页面真死"而不是单次超时）
  let probeTimedOut = false;
  try {
    await service.page.evaluate({ ctx }, { script: 'return 1;', timeoutMs: 600 });
  } catch (error) {
    probeTimedOut = true;
    say(`短探针也失败：code=${error?.code}`);
  }
  if (!probeTimedOut) say('短探针仍成功 —— 说明页面没死（方案不可行）');

  verdict = timedOut && probeTimedOut ? 'yes' : 'no';

  // 若页面真死，触发一次卡死恢复路径，看是否重建（只观测，不改实现）
  if (verdict === 'yes') {
    const tabsBefore = await service.tabs.list(ctx).catch(() => []);
    const startedRecover = Date.now();
    try {
      await service.page.evaluate({ ctx }, { script: 'return 1;', timeoutMs: 600 });
    } catch (error) {
      say(`恢复入口返回错误：code=${error?.code}（期望 BROWSER_PAGE_WEDGED）`);
    }
    const tabsAfter = await service.tabs.list(ctx).catch(() => []);
    say(`恢复耗时 ${Date.now() - startedRecover}ms；标签 ${tabsBefore.length} → ${tabsAfter.length}`);
    const usable = await service.page.evaluate({ ctx }, { script: 'return 2 + 2;', timeoutMs: 3_000 }).catch((error) => ({ __error: error?.code }));
    say(`恢复后求值：${JSON.stringify(usable)}`);
  }
} catch (error) {
  say(`探针异常：${error?.code ?? ''} ${String(error?.message).slice(0, 200)}`);
} finally {
  console.log(`WEDGED=${verdict}`);
  // 自清：卡死页面可能让 stop/close 挂住，给 8s 上限；超时就强杀守护进程并继续删目录
  const cleanup = (async () => {
    await service.daemon.stop().catch(() => {});
    await service.close().catch(() => {});
  })();
  await Promise.race([cleanup, new Promise((resolve) => setTimeout(resolve, 8_000))]);
  try {
    const state = JSON.parse((await import('node:fs')).readFileSync(join(root, 'service.json'), 'utf8'));
    if (Number.isInteger(state.supervisorPid)) process.kill(state.supervisorPid, 'SIGKILL');
    if (Number.isInteger(state.browserPid)) process.kill(state.browserPid, 'SIGKILL');
  } catch {
    /* 已经没有守护在跑了 */
  }
  server.close();
  rmSync(root, { recursive: true, force: true });
}

process.exit(verdict === 'yes' ? 0 : 1);
