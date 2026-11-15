# 归档：旧插件观测/面板规格（原 test/spec/observe.spec.mjs 的 todo）

归档日期：2026-11-16
来源：参考实现 `verify-data.mjs`（旧 DSH 插件形态，含面板、实时画面、CLI 子命令、HAR）。
归档原因：这些面在当前包（三块解耦、UI 外置）里**没有对应实现**，留在能力包的规格里等于把不存在的形态写成契约。

保留在本包 observe.spec 的：能力层观测面（ops/console/network 的写入、读取、清理、上限）＋ 12 条需真浏览器/浏览器侧登录态的条目（下一轮转 L3）。

## 归档清单（49 条）

| 规格 | 溯源 | 去向 |
|---|---|---|
| ops 人话表格带汇总行 | verify-data.mjs:L168 | 旧 CLI 子命令（新包不存在；登录态归 `service.auth`，表格渲染归工具层/UI） |
| --url 过滤命中本站 | verify-data.mjs:L208 | 旧 CLI 子命令（新包不存在；登录态归 `service.auth`，表格渲染归工具层/UI） |
| --url 过滤不含本站时导出为空（--json 仍退出 0） | verify-data.mjs:L210 | 旧 CLI 子命令（新包不存在；登录态归 `service.auth`，表格渲染归工具层/UI） |
| --export 写文件并回报条数 | verify-data.mjs:L212 | 旧 CLI 子命令（新包不存在；登录态归 `service.auth`，表格渲染归工具层/UI） |
| --export 拒绝覆盖已有文件 | verify-data.mjs:L214 | 旧 CLI 子命令（新包不存在；登录态归 `service.auth`，表格渲染归工具层/UI） |
| 会话关闭后写出 HAR | verify-data.mjs:L225 | 旧 CLI 子命令（新包不存在；登录态归 `service.auth`，表格渲染归工具层/UI） |
| har 命令报出路径与字节 | verify-data.mjs:L227 | 旧 CLI 子命令（新包不存在；登录态归 `service.auth`，表格渲染归工具层/UI） |
| HAR 里含本次请求 | verify-data.mjs:L229 | 旧 CLI 子命令（新包不存在；登录态归 `service.auth`，表格渲染归工具层/UI） |
| har --out 复制到指定文件 | verify-data.mjs:L231 | 旧 CLI 子命令（新包不存在；登录态归 `service.auth`，表格渲染归工具层/UI） |
| har --out 拒绝覆盖已有文件 | verify-data.mjs:L232 | 旧 CLI 子命令（新包不存在；登录态归 `service.auth`，表格渲染归工具层/UI） |
| har --session 能按会话挑文件 | verify-data.mjs:L233 | 旧 CLI 子命令（新包不存在；登录态归 `service.auth`，表格渲染归工具层/UI） |
| 路由注册成 exact + PANEL_PATH | verify-data.mjs:L271 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 面板实例一次挂上六条路由（面板 + 实时窗口三条 + 日志清理 + 分辨率） | verify-data.mjs:L272 | 外置 UI（面板/实时画面已后置，不进能力包） |
| GET 返回 ops/console/network 三份 | verify-data.mjs:L277 | HTTP `/api/v1/logs`（已完成：`test/spec/http.spec.mjs`，impl-surface 域） |
| --lines 生效（?lines=1 只回 1 条） | verify-data.mjs:L278 | HTTP `/api/v1/logs`（已完成：`test/spec/http.spec.mjs`，impl-surface 域） |
| 面板条目就是观测到的真实操作 | verify-data.mjs:L279 | 待定 |
| 面板载荷不含本机绝对路径 | verify-data.mjs:L280 | 待定 |
| 非 GET 报 405 | verify-data.mjs:L283 | HTTP `/api/v1/logs`（已完成：`test/spec/http.spec.mjs`，impl-surface 域） |
| dispose 后路由被摘掉 | verify-data.mjs:L286 | 外置 UI（面板/实时画面已后置，不进能力包） |
| live.json 报出会话与页面状态 | verify-data.mjs:L387 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 推流开始后 live.json 变 live:true | verify-data.mjs:L397 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 没有新帧时回 204（客户端不会收到重复画面） | verify-data.mjs:L401 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 打字转发给页面 | verify-data.mjs:L448 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 点击坐标原样转发 | verify-data.mjs:L452 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 地址栏跳转走 provider 的导航通道 | verify-data.mjs:L456 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 视图不认识的动作回 400 | verify-data.mjs:L460 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 跨站 POST 被拒（403） | verify-data.mjs:L464 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 取帧路由只收 GET（POST 回 405） | verify-data.mjs:L468 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 非本机来源被拒（403） | verify-data.mjs:L472 | 外置 UI（面板/实时画面已后置，不进能力包） |
| DELETE 停流（视图收到 stop） | verify-data.mjs:L476 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 没有 provider 时实时接口回 503 | verify-data.mjs:L482 | 外置 UI（面板/实时画面已后置，不进能力包） |
| dispose 后六条路由一起摘掉 | verify-data.mjs:L487 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 没有会话时 live.json 仍回 200 并给出可操作提示 | verify-data.mjs:L525 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 没有会话时地址栏跳转自动开会话、并补上 https | verify-data.mjs:L531 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 空网址回 400（不拿空串去导航） | verify-data.mjs:L540 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 没有画面时非跳转动作回 409 且带「先开页面」提示 | verify-data.mjs:L544 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 清理路由只收 POST（GET 回 405） | verify-data.mjs:L568 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 清理路由拒绝跨站请求（403） | verify-data.mjs:L572 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 清理路由非本机来源被拒（403） | verify-data.mjs:L576 | 外置 UI（面板/实时画面已后置，不进能力包） |
| dispose 后日志清理路由也摘掉 | verify-data.mjs:L580 | 外置 UI（面板/实时画面已后置，不进能力包） |
| panel.json 的服务信息带出当前生效分辨率 | verify-data.mjs:L620 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 改分辨率回 200 并带出已应用的页面数 | verify-data.mjs:L626 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 非法分辨率回 400（provider 的校验错误原样透出） | verify-data.mjs:L633 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 分辨率路由只收 POST（GET 回 405） | verify-data.mjs:L639 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 分辨率路由拒绝跨站请求（403） | verify-data.mjs:L643 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 分辨率路由非本机来源被拒（403） | verify-data.mjs:L647 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 没有 provider 时改分辨率回 503 | verify-data.mjs:L653 | 外置 UI（面板/实时画面已后置，不进能力包） |
| dispose 后分辨率路由也摘掉 | verify-data.mjs:L658 | 外置 UI（面板/实时画面已后置，不进能力包） |
| 验收脚本自身未抛异常 | verify-data.mjs:L667 | 旧验收脚本自检（对新测试无意义） |
