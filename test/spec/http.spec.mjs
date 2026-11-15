/**
 * 规格：HTTP 面（`/api/v1/*`）—— 正式对外契约
 *
 * 为什么它单列一份：人类 UI 不进主包，只能经 HTTP 访问能力；外部脚本与测试也走同一条路。
 * 把它当内部实现，UI 就会反向 import core，解耦立刻失效。
 */
import { test } from 'node:test';

// ── 认证与来源闸 ──

test.todo('GET /api/v1/health 不要求 token，返回 { ok: true }');
test.todo('除 /health 外，缺 Authorization 或 token 错误一律 401');
test.todo('非回环来源（如局域网 IP 直连）一律 403，即使 token 正确');
test.todo('响应头带 cache-control: no-store（状态与截图都不可缓存）');

// ── 状态与上下文 ──

test.todo('GET /api/v1/state 返回守护 pid/端口/内核版本/contexts[]/idleMs/maxTabs/版本号');
test.todo('state 里每个 context 含 id、标签数与活动标签 id');
test.todo('state 的下载目录只回目录名，不回绝对路径');
test.todo('POST /api/v1/contexts 返回新 ctx id，且 state 里能查到它');
test.todo('DELETE /api/v1/contexts/{ctx} 关闭上下文后，该 ctx 的 cookie 不再可见（新上下文隔离）');
test.todo('不存在的 ctx id 返回 404（不是 500）');

// ── 标签与输入 ──

test.todo('GET /api/v1/contexts/{ctx}/tabs 返回 id/url/title/active');
test.todo('POST .../tabs/{tab}/input 转发 down/up/move/wheel/text/key 各一次都能生效');
test.todo('input 的未知 kind 返回 400，响应体带 code 与 message');
test.todo('input 请求体超过上限（64KB）被拒绝，且连接不悬挂');

// ── 截图帧 ──

test.todo('有更新帧时 GET .../screenshot?since=N 返回 200 与 image/png 或 image/jpeg');
test.todo('无新帧时返回 204（长轮询到点就回，不用 500 也不吊住连接）');
test.todo('响应头带 x-frame-seq / x-frame-w / x-frame-h，且 seq 单调递增');
test.todo('quality / max 越界被夹到安全范围（与工具同一套夹取逻辑）');

// ── 观测日志 ──

test.todo('GET /api/v1/logs/{kind}?lines=N 返回 { total, entries }，total 是全量行数而非返回条数');
test.todo('lines 超上限被夹到 200；kind 未知返回 400');
test.todo('POST /api/v1/logs/{kind}/clear 支持 keep=N（保留尾部 N 条），返回 cleared/kept');

// ── 错误与信息泄漏 ──

test.todo('未知路由返回 404，且响应体不含任何绝对路径或内部文件信息');
test.todo('错误响应统一形如 { ok:false, error:{ code, message } }（GET 也用同一形状）');

// ── 与 MCP 的关系 ──

test.todo('--http 模式的 MCP 与 HTTP 面共用同一认证与调用路径（同一 token、同一错误码）');
test.todo('同一进程同时服务 MCP 与 HTTP 时，两侧看到的 state 一致（不是两份缓存）');
