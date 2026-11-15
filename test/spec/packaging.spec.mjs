/**
 * 规格：对外发布形态（npm 包）
 *
 * 替代原先照 DSH 插件翻译的 assembly.spec —— 那 76 条测的是「插件怎么装进宿主 +
 * 客户端半边怎么注册」，而本包已改为纯 npm 包（MCP 面 + REST 面，UI 外置），
 * 所以只保留「发出去的包长什么样」这一层契约。
 */
import { test } from 'node:test';

// ── 包内容 ──

test.todo('package.json 的 files 白名单只含运行必需项（bin、lib、docs、README、LICENSE、CHANGELOG）');
test.todo('tarball 里不含 ui/、shared/、test/、scripts/、.trash/、node_modules/');
test.todo('tarball 里不含 cordis.patch.yml（主包不是 DSH 插件）');
test.todo('tarball 里不含任何测试夹具、临时文件或 .bak 备份');

// ── 入口与可执行位 ──

test.todo('bin/ 下两个入口在 tarball 里保留可执行位');
test.todo('package.json 的 exports 只有 . / ./mcp / ./http / ./package.json 四个键');
test.todo('装到干净目录后 node_modules/.bin/mcp-browser --version 可用（不依赖 devDependencies）');

// ── 依赖与体积 ──

test.todo('dependencies 为空；驱动依赖（playwright-core）走 optionalDependencies 或 peerDependencies');
test.todo('npm pack --dry-run 的 unpackedSize < 2MB（不含 node_modules）');

// ── 版本一致性 ──

test.todo('package.json 的 version 与 bin/mcp-browser.mjs --version 输出一致');
test.todo('CHANGELOG 最新条目版本与 package.json version 一致');
