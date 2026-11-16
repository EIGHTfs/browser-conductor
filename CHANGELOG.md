# 版本记录

## [0.0.2] — 2026-11-16

### 新增

- **DSH 命令壳**：7 个工具直接注册进 DSH 工具面，名字 `browser_conductor__{conductor,status,snapshot,a11y,read,observe,auth}`，**不经过 MCP client**；新增 `exports["./dsh"]`、`cordis.patch.yml`（顶层 `- insert:` 新建 loader 行）、`dsh.bundle.patch` 声明
- 打包：`cordis.patch.yml` 进 `files`，可直接作为 bundle 安装

### 修正

- `bin` 只暴露 `browser-conductor` 一个命令（0.0.1 误带 `mcp-browser` 别名与内部工具 `browsersvc`）
- `docs/` 不进包：仓库文档不随包分发，包内只保留 README
- **卡死页面自动重建**：`recoverWedgedPage` 之前"在真死页面上永远触发不到"（`newCDPSession` 会无限挂住），已补外层 deadline 并用延迟死循环真实复现验证（0.0.1 的「造不出稳定死页面」限制解除）

## [0.0.1] — 2026-11-16

首个可用版本。两份协议面、16 个工具、真浏览器验证通过。

### 新增

- 能力层：单例守护进程（spawn / 健康检查 / 空闲自杀 / 崩溃重启预算 / 状态文件 0600）、回环代理（Bearer + 白名单路径 + 每连接只认首个请求 + 连接计数）、driver 适配层（唯一允许 import playwright 的目录）、会话与标签（`maxTabs` 默认 5）、页面能力 13 个方法、观测（三流 JSONL + 尾部窗口读 + total 增量计数 + 上限裁剪）、登录态存取（cookie + origin 级 localStorage）
- MCP 面：stdio 传输、`tools/list` 与 `tools/call`、content 映射（文本 / 图片 / isError）、长任务 progress 通知（白名单工具 + `_meta.progressToken`）
- HTTP 面：`/api/v1/*` 九条路由、回环闸 + Bearer、版本号进路径、帧内容指纹（`x-frame-seq` 为内容版本号）、独立 404/405 错误码
- 16 个工具：status / open / navigate / wait / snapshot / a11y / read / click / type / set_value / eval / tabs / screenshot / download / observe / auth
- 补充能力：`<select>` 选项选择（value/label，value 优先）· 运行时改分辨率（`status{action:'setViewport'}`，夹取 320–1920/240–1200、低于 640×360 兜底）· 上下文操作历史（复用 ops 账本按 ctx 过滤）· 动作重放（白名单 navigate/click/type/evaluate）· 按需下载内核（`lib/shared/fetch-browser.mjs`）· 按需下载 CJK 字体（`lib/shared/fetch-cjk-fonts.mjs`）
- 内核探测：独立自包含模块，env → 配置文件 → 从 node 安装位置推导 → `PATH`，零写死候选，逐个实跑可执行性
- 字体：`lib/shared/fetch-cjk-fonts.mjs` 按需下载 CJK 字体并生成 fontconfig（不内置进包，主包保持 <1MB）

### 修复

- `evaluate` 走 CDP `Runtime.callFunctionOn` 缺 `objectId` → `snapshot` / `read` / `a11y` 全挂
- `set_value` 是"追加"而非"替换"（`abc` + `hello` = `abchello`）
- `maxChars` 截断切裂 emoji 代理对，输出留孤立高位代理（下游 JSON 出 `\ufffd`）
- 并发 `sessions.open()` 全部返回同一 ctx（`[c4,c4,c4,c4]`）
- `page.evaluate` 超时被误映射成 `BROWSER_EVAL_FAILED`（应为 `BROWSER_TIMEOUT`）
- 守护进程重启后旧 context/page 句柄失效且不重建
- `observe.read` 的 `lines` 无上限（可一次把整份 4MB 日志拉进内存）

### 已知限制

- 页面级日文渲染需 Pan-CJK 完整字体（区域子集版缺语言变体字形，chrome 不做按 lang 二次回退）；`lib/shared/fetch-cjk-fonts.mjs --langs pan` 可下载
- **卡死页面自动重建标签页**：`recoverWedgedPage` 已实现，但**造不出稳定复现的死页面**（CDP 的 `Runtime.evaluate` timeout 会把页面救活），无法用断言验证，故保持 todo
- **非 Linux 平台的 `stop` 身份校验**（依赖 `/proc`）未覆盖
