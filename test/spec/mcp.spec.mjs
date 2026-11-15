/**
 * 规格：MCP 协议层（本项目新增，参考实现里没有对应断言）
 *
 * 这里写的是「MCP 壳必须满足什么」。上一份参考实现只做 DSH 插件，
 * 所以下面这些条目没有历史断言可抄，是按 MCP 协议与我们的取舍新写的。
 */
import { test } from 'node:test';

// ── tools/list ──

test.todo('tools/list 返回 16 个工具，名字与 lib/tools/ 目录一一对应');
test.todo('每个工具都有 name / description / inputSchema 三项且均非空');
test.todo('inputSchema 与 DSH 形态复用同一份（不维护第二份参数定义）');
test.todo('工具名统一带 browser_ 前缀，避免多 server 并存时撞名');

// ── tools/call ──

test.todo('tools/call 成功时返回 content 数组，首项为 text 且内容是 JSON 字符串');
test.todo('tools/call 失败时返回 isError=true，且文本里带 code 与 hint');
test.todo('未知工具名返回协议错误，而不是抛异常终止连接');
test.todo('参数不符合 inputSchema 时返回 isError=true，并指出哪个字段不合法');
test.todo('空参数对象可以调用（所有参数都有默认值或可省略）');
test.todo('browser_screenshot 未给 savePath 时返回 image content（data + mimeType）');
test.todo('耗时工具（browser_wait）在支持 progress 的客户端上推送通知，不支持时静默降级');

// ── 传输 ──

test.todo('stdio 传输：子进程启动后能完成 initialize 握手并响应 tools/list');
test.todo('stdio 传输：客户端关闭 stdin 后子进程自行退出，不留孤儿');
test.todo('stdio 传输：stderr 不混入协议帧（只用于日志）');
test.todo('--http 传输：默认只绑 127.0.0.1，非回环地址拒绝');
test.todo('--http 传输：缺少或错误 Bearer token 时返回 401');

// ── 与守护进程的关系 ──

test.todo('MCP 壳与 DSH 插件壳同时连着同一守护进程时，各自会话互不干扰');
test.todo('browser_status 的 connections 计数能反映两个壳各自的连接数');
test.todo('MCP 壳退出后守护进程的连接计数回落（不残留计数导致永不空闲回收）');
