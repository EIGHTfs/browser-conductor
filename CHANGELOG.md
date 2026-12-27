# 版本记录

## [0.1.2] — 2026-12-27

- 修复：viewport 启动参数校验表下限从 640×360 降到 320×240（与运行时兜底一致），且越界自动夹取而非拒绝启动（自愈）

## [0.1.1] — 2026-12-27

### 修正

- **僵尸连接钉住守护导致 CPU 长期空转**：旧实现只在 `connections === 0` 时回收（`idleMs`），只要有一条半开/僵尸连接挂住，哪怕所有上下文无人使用、已运行一天多也不会退出。实测 13 个上下文 + 1 条连接跑了一天，chrome 子进程空转 80%+。
  - `proxy` 层新增单条连接最大寿命 `maxConnectionMs`（默认 10 分钟），到点主动收连接；
  - `supervisor` 空闲回收新增 `staleIdleMs` 兜底（默认 15 分钟）：连接数非 0 但长时间无工具活动也回收，停止原因 `idle-stale` 映射为 `idle-timeout`；
  - 两者均可通过 CLI / env / 配置文件覆盖，CLI 新增 `--stale-idle-ms` / `--max-connection-ms`。
- 测试：新增 `test/spec/idle-reclaim.spec.mjs`（3 条）与 `daemon.spec` 端到端用例（保持一条 TCP 连接不断、静置 2.5s 后守护自行退出）。全量 379 tests / 378 pass / 0 fail。

## [0.1.0] — 2026-12-20
## [0.1.0] — 2026-12-20

### 新增

- **启动时自愈 profile 配置**（`lib/dsh/self-heal-config.mjs`）：DSH 壳注册工具后异步检查 profile 里的旧版本路径（`mcp.json` 的 `MCP_BROWSER_*` 与 `cordis.patch.yml` 的浏览器字段），版本不一致就自动修、留备份。解决「每次升级 DSH 都要重新配置浏览器服务」。可用 `config.selfHealConfig: false` 关掉；测试环境永不跑；失败只记日志不影响注册。4 条单测。
- **`scripts/fix-profile-paths.mjs`**：手动检查/修复入口（不进 npm 包，在仓库里跑），实现抽到 `lib/shared/profile-paths.mjs` 供自愈模块复用。

### 说明

- `package.json` 的 `files` 白名单保持不变（scripts/ 不进包），避免测试断言与包体约定冲突。

## [0.0.10] — 2026-12-20
## [0.0.10] — 2026-12-20

### 新增

- **升级 DSH 后自动修配置**（`scripts/fix-profile-paths.mjs`）：从宿主 node 路径动态推导当前版本，把 profile 配置（`mcp.json` + `cordis.patch.yml`）里写死的旧版本路径（浏览器相关的 `MCP_BROWSER_ROOT` / `MCP_BROWSER_DOWNLOAD_DIR` / `root` / `wrapper` / `downloadDir`）改成当前版本。只改浏览器相关行，不动其它插件（如 sub2api）的路径；幂等；`--apply` 才真改并自动备份。默认只检查。9 条单测。

### 变更

- npm 包 `files` 加 `scripts/`，让修复脚本随包分发。

## [0.0.9] — 2026-12-13
## [0.0.9] — 2026-12-13

### 新增

- **MCP 客户端版本自动跟随**（`lib/dsh/sync-mcp-client.mjs`）：注册工具后异步检查 profile 里的 `@deepseek-ai/dsh-mcp-client` 版本是否与宿主一致，不一致就 `pnpm add ...@<宿主版本>`。该包的 `peerDependencies` 精确锁死十余个宿主核心包，宿主一升级就被整行禁用（表现：`mcp__browser_conductor__*` 全消失、`browser_conductor__*` 照常）。只在版本不一致时动手、只动这一个包、加锁防并发、失败只记日志不阻塞启动。可用 `config.syncMcpClient: false` 关掉。

### 修正

- **CLI 从 DSH 的 mcp.json 反查服务 root**（`lib/core/config.mjs`）：宿主按 `$DSH_HOME/mcp.json` 里的 env 拉起守护进程，普通 shell 里的 CLI 拿不到那份 env，原先按临时目录推导会指向空目录、永远报「未运行」。新增反查 `mcpServers.*.env.MCP_BROWSER_ROOT`，推导顺序为：显式 env → mcp.json → `<DSH_HOME>/mcp-browser-service` → XDG → 系统临时目录；配置损坏静默退回，不让 CLI 崩。

### 测试

- 新增 `test/spec/sync-mcp-client.spec.mjs`（15 条，含门禁自证）
- 新增 `test/spec/config-root.spec.mjs`（12 条，含门禁自证）
- 全量（带 L3）：362 tests / 361 pass / 0 fail / 1 todo

## [0.0.8] — 2026-12-02

### 变更

- **全部动作统一收紧参数校验**：0.0.7 只给 `screenshot` 加了 `additionalProperties: false`，这一版补齐**所有 10 个动作 + 6 个独立工具**（共 14 处新增，3 处原本已有）。现在任何动作传错参数名都会报错并列出允许的参数，不再静默忽略。
- 补 `download` 缺失的 `tab` 声明 —— 收紧校验后会把它误判成未知参数。

### 测试

- 新增 `test/spec/params-contract.spec.mjs`（3 条纯逻辑断言）：每个动作都声明 `additionalProperties: false` / 都声明了 `ctx` / 契约里不含 `__index`、`__step` 这类内部透传字段。这三条以前靠人工看，新增动作时很容易漏（`screenshot` 之外的动作就漏了很久）。

## [0.0.7] — 2026-12-02

### 新增

- **截图打码**：`screenshot` 步新增 `redact`（别名 `mask`），传一组 `{by, value}` 目标，截图前临时遮盖、截完立刻还原页面。
  - `redactMode`：`blur`（默认，背景模糊保留轮廓）/ `solid`（纯黑色块）。
  - **目标定位失败直接报错**，不静默跳过 —— 漏打一个就是把隐私截进图里，而且调用方看不出来。
  - 覆盖层用 `position:absolute`（文档坐标），整页截图时后面几屏也能盖到；截图抛错时也会在 `finally` 里摘掉。

### 变更

- **取消落盘目录限制**：`savePath` 默认允许任意绝对路径。需要限制时用配置 `restrictSavePath: true` 或单次调用传同名参数；开启后越界报错并**直接给出允许的绝对目录**（此前只报「超出允许的下载目录」，调用方得去翻进程环境变量才知道真值）。覆盖保护始终生效，与路径约束无关。
- **视口下限放宽到契约区间**：`setViewport` 不再把低于 640×360 的值抬到 640×360，改为按契约下限 320×240。此前要截 560px 宽的面板只能「截整页再裁」或「页面加 zoom 绕」。
- **未知参数现在直接报错**：各动作的 `parameters` 声明 `additionalProperties: false`，`schema.mjs` 支持该关键字并在报错里列出允许的参数名。此前参数名写错（如把元素定位写成 `selector` 而不是 `target`）会被静默忽略并「成功」返回整页图 —— 错的图比报错更难发现。
- **大图提示**：不给 `savePath` 且图片 >100KB 时，结果附 `hint` 建议改用 `savePath` 只拿路径（内联 base64 会显著占用调用方上下文）。

## [0.0.6] — 2026-12-02

### 新增

- **按元素截图**：`conductor` 的 `screenshot` 步新增 `target`（`{by:'css'|'text'|'xpath', value}`），裁到元素边界。定位失败直接报错，不退回整页。
- **圆角透明**：新增 `transparent: true`，把元素圆角之外的像素变成透明。读元素**真实** `border-radius`（百分比按宽高分别换算，支持 `50% / 20%` 椭圆角与四值语法），在页面内用 canvas `roundRect` + `clip` 做遮罩，导出 PNG 保留 alpha。
  - `omitBackground` 不能替代：它只让默认白底透明，页面/容器有显式背景色时圆角外仍是那个背景色（实测 alpha 仍为 255）。
  - `format:'jpeg'` + `transparent:true` 会自动改 PNG（JPEG 无 alpha 通道），结果的 `format` 如实回报实际格式。
  - 元素读不到/遮罩失败时**降级返回原图**，不让这层增强把截图主功能带崩。
  - 结果新增 `element` / `transparent` / `clip` 三个字段，便于调用方确认实际发生了什么。

## [0.0.5] — 2026-11-27

### 修正

- **DSH 工具结果不再回吐 base64 截图**：不传 `savePath` 时，工具结果里现在给的是落盘后的**文件路径**，而不是几十万字符的 base64。
  - DSH 的工具结果面不能渲染图片块（`ImageBlock` 需要附件服务引用，当前生产适配器 text-only、只有 user message 可携带图片），原样回吐 base64 等于「AI 看不到图却付全部 token 钱」。
  - 落盘位置 `<downloadDir>/dsh-screenshots/`，同次调用多张图用序号区分；落盘失败也不回吐 base64，改为给出改用 `savePath` 的提示。
  - 只在 DSH 壳里处理，MCP 面保持原样（MCP 的 base64 会被协议映射成 `image` content，可正常渲染）。
- **测试盲区**：`renderToolResult` 原先私有，导致该缺陷在「本机跑一次截图」时看不出来（结果照样是 JSON）。已导出并新增 `test/spec/dsh-render.spec.mjs` 六条断言。

## [0.0.4] — 2026-11-27

### 修正

- **驱动懒加载失败被永久缓存**（`lib/core/driver/playwright.mjs`）：早先用 `pending ??= loadPlaywright()`，加载失败会把 rejected Promise 永久缓存，之后即使依赖补齐（换 wrapper、装好 `playwright-core`），该进程仍一直报「缺少 playwright-core」，只能重启宿主才能恢复。改为**失败不缓存、成功才缓存**（失败后下次调用重新探测依赖）。
- **测试盲区**：`loadPlaywright` 是私有硬编码 import，无法 mock，导致上述缺陷在「本机已装依赖」的环境里跑任何功能测试都测不到。`makeApiLoader` 改为可注入 loader 并导出，新增 `test/spec/driver-loader.spec.mjs` 四条断言（含「失败后能恢复」与「成功后只加载一次」）；把实现改回旧写法时该测试 1 条变红，证明门禁有效。

## [0.0.3] — 2026-11-23

### 修正

- **覆盖配置不推导内核**（`createService`）：覆盖项原先在 `resolveConfig()` 之后 spread 合并，`wrapper` / `kernel` 只写进字段，`kernelKind` / `kernelSource` 的推导被整段跳过——表现为「配了 wrapper 仍报内核未探测到、守护起不来」。改为把覆盖项走 `resolveConfig` 的 cli 通道，推导恢复（验证：`daemon.status().kernelKind = wrapper`）。
- **守护启动失败不吐真因**（`startDaemon`）：失败时只报 `守护进程提前退出（exit 1）`，真正原因（缺内核 / 缺共享库 / 端口被占）只在 `service.log` 里。现在读日志尾行、脱敏后放进错误 hint；脱敏同时修掉「路径紧跟中文冒号时不生效」的漏网写法。

### 新增

- **部署自检** `npm run selfcheck`（`scripts/selfcheck.mjs`）：检查包入口可加载 / 内核可执行 / root 可写 / 端口归属，未通过项给出可照做的修法，退出码 0-1 可直接进 CI。
- **DSH 面配置文档**：README 补「DSH 面怎么配 root / 内核 / 端口」——说明 DSH 面读不到 MCP 子进程那套环境变量、只能用 `config.config`，并列出三个会踩的点。
- **注册日志带生效配置**：DSH 壳注册时打印 root / 内核 / 端口 / 守护状态；失败时补三段自查顺序，避免「装上了但没生效」只能翻文档。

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
