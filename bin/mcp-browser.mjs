#!/usr/bin/env node
/**
 * browser-conductor 入口（文件名沿用 bin/mcp-browser.mjs）：默认 stdio（MCP 的标准形态，没有网络面）；`--http` 起常驻服务（REST + MCP）。
 *
 * 两种形态为什么共用一份工具表：`tools/list` 的 inputSchema 与 REST 的报文体都来自 `lib/tools/*`，
 * 若这里再组装一次，两边就会各有一份「参数定义」——契约 §2 明确要求不维护第二份。
 *
 * stdout 纪律：stdio 形态下 stdout **只准出现协议帧**（MCP 客户端按行解析），
 * 所有日志一律 stderr。这一条写在这里，因为它是本文件最容易踩的坑。
 */

import { readFileSync } from 'node:fs';

const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const USAGE = `browser-conductor ${PACKAGE.version} —— 自托管浏览器 MCP server

用法：
  browser-conductor               以 stdio 起 MCP server（默认，无网络面）
  browser-conductor --http [--port N]   起常驻服务：REST /api/v1/* 与 POST /api/v1/mcp（只绑 127.0.0.1）

选项：
  --http            启用 HTTP 形态（REST + MCP over HTTP）
  --port <n>        HTTP 端口（默认 0 = 由系统分配）
  --host <addr>     绑定地址（默认 127.0.0.1；非回环来源在处理器里仍会被 403）
  --token <value>   覆盖 Bearer 校验用的 token（默认取 daemon.status().token）
  --version, -v     打印版本
  --help, -h        打印本帮助

退出码：0 正常；1 运行失败（含能力层未就绪）；2 参数错误。
`;

/** 日志只写 stderr：stdout 留给协议帧。 */
function makeLog(prefix = 'browser-conductor') {
  return (message) => process.stderr.write(`[${prefix}] ${message}\n`);
}

/** 极简参数解析：不引第三方库，未知参数直接报错（静默忽略是配置类 bug 的温床）。 */
export function parseArgs(argv) {
  const options = { mode: 'stdio', port: 0, host: '127.0.0.1', token: '', help: false, version: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--http') options.mode = 'http';
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--version' || arg === '-v') options.version = true;
    else if (arg === '--port') options.port = Number(argv[(index += 1)]);
    else if (arg.startsWith('--port=')) options.port = Number(arg.slice('--port='.length));
    else if (arg === '--host') options.host = String(argv[(index += 1)] ?? options.host);
    else if (arg.startsWith('--host=')) options.host = arg.slice('--host='.length);
    else if (arg === '--token') options.token = String(argv[(index += 1)] ?? '');
    else if (arg.startsWith('--token=')) options.token = arg.slice('--token='.length);
    else throw new Error(`未知参数：${arg}`);
  }
  if (!Number.isFinite(options.port) || options.port < 0 || options.port > 65535) throw new Error(`端口不合法：${options.port}`);
  return options;
}

/**
 * 创建能力层门面。
 * 用动态 import：core 是对等实现分支（impl-core 的域），这里只要它导出 createService 即可，
 * 缺了就给一条能照着做的错误，而不是把模块加载期的 SyntaxError 直接甩给用户。
 */
async function createService(log) {
  let core;
  try {
    core = await import('../lib/core/index.js');
  } catch (error) {
    throw new Error(`能力层未就绪（lib/core/index.js 加载失败）：${error?.message ?? error}`);
  }
  if (typeof core?.createService !== 'function') {
    throw new Error('能力层未就绪：lib/core/index.js 未导出 createService');
  }
  // config 的解析归属能力层（lib/core/config.mjs 的 resolveConfig 读 CLI/env/配置文件）。
  // 这里**不传 config**：传 {} 会顶掉它的默认解析，root 变 undefined ⇒ status() 直接报路径错误（实测踩过）。
  return core.createService({ log });
}

async function main() {
  const log = makeLog();
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (options.version) {
    process.stdout.write(`${PACKAGE.version}\n`);
    return;
  }

  let service;
  try {
    service = await createService(log);
  } catch (error) {
    log(error?.message ?? String(error));
    process.exitCode = 1;
    return;
  }

  const { buildToolTable } = await import('../lib/index.js');
  const tools = await buildToolTable(service, { log });
  const serverInfo = { name: 'browser-conductor', version: PACKAGE.version };
  if (options.mode === 'stdio') {
    const { serveStdio } = await import('../lib/mcp/server.mjs');
    log(`stdio 就绪（${tools.length} 个工具），等待客户端请求`);
    // stdin 关闭即返回：不留孤儿进程（mcp.spec 有此断言）。
    // 传 service：stdio 壳要用它给自己的客户端会话开一个隐式默认 ctx（漏传 ctx 时不再落到别人的上下文）
    await serveStdio({ tools, serverInfo, log, service });
    await service?.close?.().catch?.(() => {});
    log('stdin 已关闭，退出');
    return;
  }

  const { startHttpServer, resolveToken } = await import('../lib/http/server.mjs');
  let token = await resolveToken(service, options.token);
  if (!token) {
    // 没有 token 就没法校验 Bearer。先尝试把守护拉起来（它才会生成 token），失败也照样对外服务：
    // /health 要给存活探针用，其余路由明确回 401 让人知道「缺凭据」而不是「服务不存在」。
    log('拿不到 Bearer token，尝试启动守护进程…');
    try {
      await service.daemon.ensure();
      token = await resolveToken(service, options.token);
    } catch (error) {
      log(`守护进程未就绪：${error?.message ?? error}`);
    }
  }

  const http = await startHttpServer({ service, log, token, host: options.host, port: options.port, mcp: { tools, serverInfo } });
  // 监听地址写到 stderr：宿主/脚本据此拿端口（stdout 仍留给协议帧）。
  log(`HTTP 面就绪：http://${options.host}:${http.port} （REST /api/v1/*，MCP POST /api/v1/mcp）${token ? '' : '；当前无 token，除 /health 外会 401'}`);

  const shutdown = async (signal) => {
    log(`收到 ${signal}，正在关闭`);
    await http.close().catch(() => {});
    await service?.close?.().catch?.(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  process.stderr.write(`[browser-conductor] 启动失败：${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
