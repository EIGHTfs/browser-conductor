/**
 * 规格：观测、登录态与面板路由
 *
 * 全部来自参考实现的 verify-data.mjs（共 79 条断言）。
 * 现在是 test.todo：实现到哪条，就把那条改成真断言并删掉 todo。
 * 判定标准请照抄原断言的语义，不要"差不多就行"——这些是历史缺陷换来的。
 */
import { test } from 'node:test';

test.todo('ops.jsonl 记下了 navigate 与 execute');   // 来源: verify-data.mjs:L163
test.todo('ops 每条带耗时/成败/会话与标签');   // 来源: verify-data.mjs:L164
test.todo('ops 记录了目标 URL 与结果摘要');   // 来源: verify-data.mjs:L165
test.todo('open 不记入 ops（会话创建不是一次操作）');   // 来源: verify-data.mjs:L166
test.todo('ops 人话表格带汇总行');   // 来源: verify-data.mjs:L168
test.todo('ops --lines 生效');   // 来源: verify-data.mjs:L169
test.todo('通用追踪覆盖 snapshot/content/screenshot/listTabs');   // 来源: verify-data.mjs:L181
test.todo('追踪条目也带耗时/会话/标签');   // 来源: verify-data.mjs:L183
test.todo('失败操作记为 ok:false 并带错误原因');   // 来源: verify-data.mjs:L185
test.todo('console.jsonl 抓到页面 log 与 error');   // 来源: verify-data.mjs:L190
test.todo('console 记录带 URL 与所属标签');   // 来源: verify-data.mjs:L191
test.todo('network.jsonl 记下 request/response 两个阶段');   // 来源: verify-data.mjs:L196
test.todo('response 带状态码与耗时');   // 来源: verify-data.mjs:L197
test.todo('抓到页面发起的 /api 请求');   // 来源: verify-data.mjs:L198
test.todo('network 不记请求头与响应体（只记元数据）');   // 来源: verify-data.mjs:L199
test.todo('读到页面 cookie（probe=1）');   // 来源: verify-data.mjs:L204
test.todo('httpOnly cookie 也能读到（document.cookie 读不到）');   // 来源: verify-data.mjs:L205
test.todo('读到 localStorage origin 快照');   // 来源: verify-data.mjs:L206
test.todo('cookie 只带稳定字段');   // 来源: verify-data.mjs:L207
test.todo('--url 过滤命中本站');   // 来源: verify-data.mjs:L208
test.todo('--url 过滤不含本站时导出为空（--json 仍退出 0）');   // 来源: verify-data.mjs:L210
test.todo('--export 写文件并回报条数');   // 来源: verify-data.mjs:L212
test.todo('导出文件权限 0600');   // 来源: verify-data.mjs:L213
test.todo('--export 拒绝覆盖已有文件');   // 来源: verify-data.mjs:L214
test.todo('会话关闭后写出 HAR');   // 来源: verify-data.mjs:L225
test.todo('har 命令报出路径与字节');   // 来源: verify-data.mjs:L227
test.todo('HAR 里含本次请求');   // 来源: verify-data.mjs:L229
test.todo('har --out 复制到指定文件');   // 来源: verify-data.mjs:L231
test.todo('har --out 拒绝覆盖已有文件');   // 来源: verify-data.mjs:L232
test.todo('har --session 能按会话挑文件');   // 来源: verify-data.mjs:L233
test.todo('新会话起始是干净的');   // 来源: verify-data.mjs:L242
test.todo('--import 把 cookie 写进活会话上下文');   // 来源: verify-data.mjs:L244
test.todo('--import 恢复 localStorage');   // 来源: verify-data.mjs:L245
test.todo('页面 document.cookie 看到注入的普通 cookie');   // 来源: verify-data.mjs:L248
test.todo('页面 localStorage 看到注入的键');   // 来源: verify-data.mjs:L249
test.todo('httpOnly cookie 注入到 Storage 层');   // 来源: verify-data.mjs:L250
test.todo('路由注册成 exact + PANEL_PATH');   // 来源: verify-data.mjs:L271
test.todo('面板实例一次挂上六条路由（面板 + 实时窗口三条 + 日志清理 + 分辨率）');   // 来源: verify-data.mjs:L272
test.todo('GET 返回 ops/console/network 三份');   // 来源: verify-data.mjs:L277
test.todo('--lines 生效（?lines=1 只回 1 条）');   // 来源: verify-data.mjs:L278
test.todo('面板条目就是观测到的真实操作');   // 来源: verify-data.mjs:L279
test.todo('面板载荷不含本机绝对路径');   // 来源: verify-data.mjs:L280
test.todo('非 GET 报 405');   // 来源: verify-data.mjs:L283
test.todo('dispose 后路由被摘掉');   // 来源: verify-data.mjs:L286
test.todo('live.json 报出会话与页面状态');   // 来源: verify-data.mjs:L387
test.todo('推流开始后 live.json 变 live:true');   // 来源: verify-data.mjs:L397
test.todo('没有新帧时回 204（客户端不会收到重复画面）');   // 来源: verify-data.mjs:L401
test.todo('打字转发给页面');   // 来源: verify-data.mjs:L448
test.todo('点击坐标原样转发');   // 来源: verify-data.mjs:L452
test.todo('地址栏跳转走 provider 的导航通道');   // 来源: verify-data.mjs:L456
test.todo('视图不认识的动作回 400');   // 来源: verify-data.mjs:L460
test.todo('跨站 POST 被拒（403）');   // 来源: verify-data.mjs:L464
test.todo('取帧路由只收 GET（POST 回 405）');   // 来源: verify-data.mjs:L468
test.todo('非本机来源被拒（403）');   // 来源: verify-data.mjs:L472
test.todo('DELETE 停流（视图收到 stop）');   // 来源: verify-data.mjs:L476
test.todo('没有 provider 时实时接口回 503');   // 来源: verify-data.mjs:L482
test.todo('dispose 后六条路由一起摘掉');   // 来源: verify-data.mjs:L487
test.todo('没有会话时 live.json 仍回 200 并给出可操作提示');   // 来源: verify-data.mjs:L525
test.todo('没有会话时地址栏跳转自动开会话、并补上 https');   // 来源: verify-data.mjs:L531
test.todo('空网址回 400（不拿空串去导航）');   // 来源: verify-data.mjs:L540
test.todo('没有画面时非跳转动作回 409 且带「先开页面」提示');   // 来源: verify-data.mjs:L544
test.todo('日志清理 trim 只留最近 N 条');   // 来源: verify-data.mjs:L549
test.todo('日志清理 clear 一次清空全部分类');   // 来源: verify-data.mjs:L555
test.todo('清理未知日志类型回 400');   // 来源: verify-data.mjs:L562
test.todo('清理路由只收 POST（GET 回 405）');   // 来源: verify-data.mjs:L568
test.todo('清理路由拒绝跨站请求（403）');   // 来源: verify-data.mjs:L572
test.todo('清理路由非本机来源被拒（403）');   // 来源: verify-data.mjs:L576
test.todo('dispose 后日志清理路由也摘掉');   // 来源: verify-data.mjs:L580
test.todo('panel.json 的服务信息带出当前生效分辨率');   // 来源: verify-data.mjs:L620
test.todo('改分辨率回 200 并带出已应用的页面数');   // 来源: verify-data.mjs:L626
test.todo('非法分辨率回 400（provider 的校验错误原样透出）');   // 来源: verify-data.mjs:L633
test.todo('分辨率路由只收 POST（GET 回 405）');   // 来源: verify-data.mjs:L639
test.todo('分辨率路由拒绝跨站请求（403）');   // 来源: verify-data.mjs:L643
test.todo('分辨率路由非本机来源被拒（403）');   // 来源: verify-data.mjs:L647
test.todo('没有 provider 时改分辨率回 503');   // 来源: verify-data.mjs:L653
test.todo('dispose 后分辨率路由也摘掉');   // 来源: verify-data.mjs:L658
test.todo('写不进去时 appendOp 返回 false（不抛）');   // 来源: verify-data.mjs:L663
test.todo('没有记录时 readOps 给空列表');   // 来源: verify-data.mjs:L664
test.todo('验收脚本自身未抛异常');   // 来源: verify-data.mjs:L667
