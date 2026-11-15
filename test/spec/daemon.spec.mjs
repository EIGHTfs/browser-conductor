/**
 * 规格：守护进程与回环代理
 *
 * 全部来自参考实现的 verify-daemon.mjs（共 35 条断言）。
 * 现在是 test.todo：实现到哪条，就把那条改成真断言并删掉 todo。
 * 判定标准请照抄原断言的语义，不要"差不多就行"——这些是历史缺陷换来的。
 */
import { test } from 'node:test';

test.todo('守护进程启动');   // 来源: verify-daemon.mjs:L184
test.todo('守护进程启动');   // 来源: verify-daemon.mjs:L188
test.todo('状态文件含 token 且不对外开放');   // 来源: verify-daemon.mjs:L195
test.todo('无 token 访问公开端口被拒 (401)');   // 来源: verify-daemon.mjs:L197
test.todo('白名单外的路径被拒 (403)');   // 来源: verify-daemon.mjs:L199
test.todo('CDP /json/version');   // 来源: verify-daemon.mjs:L202
test.todo('元数据 ws 地址被改写为走代理并带 token');   // 来源: verify-daemon.mjs:L203
test.todo('首个请求正常 200（同一条连接复用前的基线）');   // 来源: verify-daemon.mjs:L230
test.todo('代理在响应后主动收掉非升级连接（不悬挂、不占连接计数）');   // 来源: verify-daemon.mjs:L237
test.todo('CDP WebSocket 空闲 11s 后仍可用（F20，真正长连接路径）');   // 来源: verify-daemon.mjs:L252
test.todo('两个隔离上下文（不同 browserContextId）');   // 来源: verify-daemon.mjs:L266
test.todo('上下文 A 能写 cookie');   // 来源: verify-daemon.mjs:L269
test.todo('上下文 B 看不到 A 的 cookie（隔离生效）');   // 来源: verify-daemon.mjs:L270
test.todo('页面真实渲染');   // 来源: verify-daemon.mjs:L272
test.todo('隔离上下文测试');   // 来源: verify-daemon.mjs:L275
test.todo('浏览器被杀后自动重启');   // 来源: verify-daemon.mjs:L292
test.todo('重启后代理仍可用（自动改指向）');   // 来源: verify-daemon.mjs:L293
test.todo('空闲后自动退出');   // 来源: verify-daemon.mjs:L298
test.todo('退出后清理状态文件');   // 来源: verify-daemon.mjs:L299
test.todo('退出后端口释放');   // 来源: verify-daemon.mjs:L300
test.todo('越界 --port 被配置校验拒绝 (exit 2)');   // 来源: verify-daemon.mjs:L329
test.todo('--internal-port-base 覆盖默认 9300');   // 来源: verify-daemon.mjs:L344
test.todo('--lines=0 被拒 (exit 2)');   // 来源: verify-daemon.mjs:L348
test.todo('内核不存在时启动失败且不留状态文件');   // 来源: verify-daemon.mjs:L353
test.todo('内核不可执行时启动失败且不留状态文件');   // 来源: verify-daemon.mjs:L364
test.todo('内核未就绪时启动失败（不静默成功）');   // 来源: verify-daemon.mjs:L378
test.todo('启动失败后不留孤儿内核');   // 来源: verify-daemon.mjs:L379
test.todo('启动失败后不留状态文件');   // 来源: verify-daemon.mjs:L380
test.todo('stop 身份校验：拒绝杀不匹配的进程');   // 来源: verify-daemon.mjs:L396
test.todo('stop --force 可强制清理');   // 来源: verify-daemon.mjs:L398
test.todo('stop 身份校验（仅 linux 有 /proc）');   // 来源: verify-daemon.mjs:L405
test.todo('restart 前置：隔离实例可启动');   // 来源: verify-daemon.mjs:L413
test.todo('restart 真的停旧起新（F23）');   // 来源: verify-daemon.mjs:L423
test.todo('restart 后 token 换新');   // 来源: verify-daemon.mjs:L424
test.todo('restart 后的实例可正常 stop');   // 来源: verify-daemon.mjs:L426
