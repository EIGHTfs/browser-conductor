#!/usr/bin/env node
/**
 * 部署自检：把「装上了但用不了」的四类原因一次性照出来。
 *
 * 为什么需要它：插件在 DSH 里有两种失败长相——一种是 bundle 解析不到（宿主只报
 * 「包不可用」，指不到根因，常见于 link: 依赖指向的目录被改名/移动），另一种是
 * 能力层起来了但守护起不来（缺内核、缺共享库、端口被别的 root 占着）。
 * 这两种都在日志深处，命令行走一遍比翻日志快。
 *
 * 用法：
 *   node scripts/selfcheck.mjs                       # 全部检查
 *   node scripts/selfcheck.mjs --root <目录>          # 指定 root（默认取 env 或临时目录）
 *   node scripts/selfcheck.mjs --kernel <可执行文件>   # 指定内核（默认取 env）
 *
 * 退出码：0 全部通过；1 有失败项。
 */
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const PACKAGE = JSON.parse(readFileSync(join(SELF_DIR, 'package.json'), 'utf8'));

/** 检查结果收集：最后统一打印，避免中途失败看不到全貌。 */
const results = [];
const record = (name, ok, detail, hint) => results.push({ name, ok, detail, hint });

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index > -1 ? process.argv[index + 1] : undefined;
}

function canExecute(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function canWriteDir(dir) {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.selfcheck-${process.pid}`);
    writeFileSync(probe, 'ok');
    return true;
  } catch {
    return false;
  } finally {
    try {
      accessSync(dir, constants.W_OK);
    } catch {
      /* 上面的写入结果已经说明问题 */
    }
  }
}

// ① 包本身能不能被解析（改名/移动 link: 目录时，宿主只会说「包不可用」）
record(
  '包入口可加载',
  existsSync(join(SELF_DIR, 'lib', 'index.js')) && Boolean(PACKAGE.exports?.['./dsh']),
  `${PACKAGE.name}@${PACKAGE.version} → ${SELF_DIR}`,
  '入口缺失说明目录不完整；若是 link: 依赖，请确认 profile/package.json 里的路径等于该目录',
);

// ② 内核（wrapper 或 chrome）是否可执行
const kernel = argValue('--kernel') ?? process.env.MCP_BROWSER_WRAPPER ?? process.env.MCP_BROWSER_CHROME;
if (!kernel) {
  record('内核可执行', false, '未指定内核', '设 MCP_BROWSER_CHROME / MCP_BROWSER_WRAPPER，或传 --kernel；DSH 面请配 config.config.kernel 或 wrapper');
} else {
  record(
    '内核可执行',
    canExecute(kernel),
    kernel,
    '不可执行时多半是：路径写错、文件没执行位、或所在挂载是 noexec（换到可执行目录或改用 wrapper）',
  );
}

// ③ root 是否可写（不可写时守护起不来，状态文件也落不下）
const root = resolve(argValue('--root') ?? process.env.MCP_BROWSER_ROOT ?? join(tmpdir(), `mcp-browser-${process.getuid?.() ?? 'user'}`));
record('root 可写', canWriteDir(root), root, '检查目录属主与挂载写权限；DSH 面请配 config.config.root');

// ④ 端口是否被「另一个 root」的守护占着（双面各配各的 root 时最容易撞）
const port = Number(argValue('--port') ?? process.env.MCP_BROWSER_PORT ?? 9333);
const statePath = join(root, 'service.json');
let state = null;
try {
  state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
} catch {
  state = null;
}
if (!state) {
  record('端口归属', true, `本 root 暂无守护状态（端口 ${port} 未由本 root 占用）`, '首次使用会自动起守护');
} else {
  const samePort = Number(state.port) === port;
  record(
    '端口归属',
    samePort,
    `本 root 的守护记录端口 ${state.port}（supervisorPid=${state.supervisorPid}）`,
    '若端口不一致，说明同一台机器上有另一个 root 在跑：两张面请把 root 与 port 配成同一组值',
  );
}

// 打印
const failed = results.filter((item) => !item.ok);
for (const item of results) {
  console.log(`${item.ok ? '✔' : '✘'} ${item.name}：${item.detail}`);
  if (!item.ok && item.hint) console.log(`   → ${item.hint}`);
}
console.log(failed.length === 0 ? '\n全部通过。' : `\n${failed.length} 项未通过，按上面 → 的提示处理后重跑。`);
process.exitCode = failed.length === 0 ? 0 : 1;
