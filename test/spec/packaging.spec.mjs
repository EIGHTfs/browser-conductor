/**
 * 规格：对外发布形态（npm 包）
 *
 * 目的：发出去的包长什么样，不能靠"我记得 files 里写了"——用 `npm pack --dry-run`
 * 的真实产出验，避免哪天新增了目录忘了排除，把测试夹具或备份文件一起发出去。
 *
 * 全部 L1：只需要读 package.json 与 npm 的打包清单，不需要浏览器、不需要内核。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PACKAGE_JSON = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));

/** 打进包的绝对不该出现的东西：测试、临时删除物、前端源码、备份。 */
const FORBIDDEN_PATH_PATTERNS = [
  /^(test|ui|shared|scripts|\.trash|node_modules)\//,
  /\.bak(\.|$)/,
  /\.spec\.mjs$/,
  /\.part$/,
];

/**
 * 包里允许出现的顶层条目（与 package.json 的 files 白名单一致）。
 * `cordis.patch.yml` 从 0.0.2 起是**必须在包里**的（本包同时是 DSH bundle），所以它进白名单而不是黑名单。
 */
const ALLOWED_TOP_LEVEL = new Set(['README.md', 'LICENSE', 'CHANGELOG.md', 'package.json', 'bin', 'lib', 'cordis.patch.yml']);

let packResult;

before(() => {
  // --dry-run 不落盘：只让 npm 算清单与体积
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  });
  packResult = JSON.parse(raw)[0];
});

test('package.json 的 files 白名单只含运行必需项（含 bundle 的 patch）', () => {
  const files = PACKAGE_JSON.files ?? [];
  assertDeepEqualSet(files, ['bin', 'lib', 'README.md', 'LICENSE', 'CHANGELOG.md', 'cordis.patch.yml']);
});

test('tarball 里不含 ui/ shared/ test/ scripts/ .trash/ node_modules/', () => {
  const offenders = packResult.files
    .map((entry) => entry.path)
    .filter((path) => /^(ui|shared|test|scripts|\.trash|node_modules)\//.test(path));
  assertEmpty(offenders);
});

test('tarball 里不含 docs/（仓库文档不进包，用户只看 README）', () => {
  const offenders = packResult.files
    .map((entry) => entry.path)
    .filter((path) => /^docs\//.test(path));
  assertEmpty(offenders, 'docs/ 是仓库文档，不该随包发布——解释性内容留在仓库，包内只保留 README');
});

test('tarball 里必须含 cordis.patch.yml（本包同时是 DSH bundle），且是顶层 insert 方言', () => {
  const found = packResult.files.map((entry) => entry.path).filter((path) => /^cordis\.patch\.ya?ml$/.test(path));
  assertEqual(found.length, 1, `包里应恰好有 1 个 cordis.patch.yml，实际 ${JSON.stringify(found)}`);
  const text = readFileSync(join(REPO_ROOT, 'cordis.patch.yml'), 'utf8');
  const meaningful = text.split('\n').filter((line) => line.trim().length > 0 && !line.trim().startsWith('#'));
  assertEqual(meaningful[0].trim().startsWith('- insert:'), true, `patch 顶层必须是 - insert:，实际首行：${meaningful[0]}`);
});

test('tarball 里不含测试夹具、临时文件或 .bak 备份', () => {
  const offenders = packResult.files
    .map((entry) => entry.path)
    .filter((path) => /\.spec\.mjs$|\.bak(\.|$)|\.part$|^test\//.test(path));
  assertEmpty(offenders);
});

test('tarball 的顶层条目都在白名单内（没有意外新增的目录被打进来）', () => {
  const unexpected = [...new Set(packResult.files.map((entry) => entry.path.split('/')[0]))]
    .filter((top) => !ALLOWED_TOP_LEVEL.has(top));
  assertEmpty(unexpected);
});

test('bin/ 下两个入口在 tarball 里保留可执行位', () => {
  const entries = packResult.files.filter((entry) => entry.path.startsWith('bin/'));
  assertEqual(entries.length, 2, `bin/ 下应有 2 个入口文件，实际 ${entries.length}`);
  for (const entry of entries) {
    // npm 清单的 mode 是权限位；0644 会让 npm 全局 shim（符号链接）失效
    const mode = entry.mode & 0o777;
    assertEqual(mode, 0o755, `${entry.path} 的权限位应为 0755，实际 0${mode.toString(8)}`);
  }
});

test('package.json 的 exports 只有 . / ./mcp / ./http / ./dsh / ./package.json 五个键', () => {
  assertDeepEqualSet(Object.keys(PACKAGE_JSON.exports ?? {}), ['.', './mcp', './http', './dsh', './package.json']);
});

test('dependencies 为空；驱动依赖走 optionalDependencies 或 peerDependencies', () => {
  assertEqual(Object.keys(PACKAGE_JSON.dependencies ?? {}).length, 0, 'dependencies 必须为空（驱动不应是强依赖）');
  const optional = Object.keys(PACKAGE_JSON.optionalDependencies ?? {});
  const peer = Object.keys(PACKAGE_JSON.peerDependencies ?? {});
  const driverDeclared = [...optional, ...peer].some((name) => /playwright/.test(name));
  assertEqual(driverDeclared, true, 'playwright 类驱动应声明在 optionalDependencies 或 peerDependencies');
});

test('npm pack 的 unpackedSize < 2MB（不含 node_modules，字体按需下载不内置）', () => {
  const megabytes = packResult.unpackedSize / (1024 * 1024);
  assertEqual(megabytes < 2, true, `unpackedSize 应 < 2MB，实际 ${megabytes.toFixed(2)}MB`);
});

test('package.json 的 version 与 mcp-browser --version 输出一致', () => {
  const output = execFileSync(process.execPath, [join(REPO_ROOT, 'bin', 'mcp-browser.mjs'), '--version'], {
    encoding: 'utf8',
    timeout: 30_000,
  }).trim();
  assertEqual(output, PACKAGE_JSON.version, `--version 输出「${output}」应等于 package.json 的 ${PACKAGE_JSON.version}`);
});

test('CHANGELOG 最新条目版本与 package.json version 一致', () => {
  const changelogPath = join(REPO_ROOT, 'CHANGELOG.md');
  assertEqual(existsSync(changelogPath), true, 'CHANGELOG.md 必须存在（files 白名单里有它）');
  const changelog = readFileSync(changelogPath, 'utf8');
  const firstVersion = changelog.match(/^##\s*\[?([0-9]+\.[0-9]+\.[0-9]+[^\]]*)\]?/m);
  assertEqual(Boolean(firstVersion), true, 'CHANGELOG 里应有形如 "## [0.0.1] — 日期" 的条目');
  assertEqual(firstVersion[1].trim(), PACKAGE_JSON.version, `CHANGELOG 最新版本「${firstVersion[1]}」应等于 ${PACKAGE_JSON.version}`);
});

test('LICENSE 文件存在且是 MIT', () => {
  const licensePath = join(REPO_ROOT, 'LICENSE');
  assertEqual(existsSync(licensePath), true, 'LICENSE 必须存在（files 白名单里有它）');
  const license = readFileSync(licensePath, 'utf8');
  assertEqual(/MIT License/.test(license), true, 'LICENSE 应为 MIT');
  assertEqual(license.length > 200, true, 'LICENSE 内容看起来过短');
});

// ── 断言辅助：只依赖 node:assert 会引入额外 import，这里用最小实现，失败信息更直白 ──

function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message ?? '断言失败'}（实际：${JSON.stringify(actual)}，期望：${JSON.stringify(expected)}）`);
}

function assertEmpty(items, message) {
  if (items.length > 0) throw new Error(`${message ?? '不应有内容'}，实际：${items.join(', ')}`);
}

function assertDeepEqualSet(actual, expected) {
  const missing = expected.filter((item) => !actual.includes(item));
  const extra = actual.filter((item) => !expected.includes(item));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(`集合不一致（缺少：${missing.join(', ') || '无'}；多出：${extra.join(', ') || '无'}）`);
  }
}

// 未被直接使用的导入保留给未来的权限位检查扩展
void statSync;
void FORBIDDEN_PATH_PATTERNS;
