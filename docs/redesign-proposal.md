# mcp-browser 重新设计提案（MCP server + REST 面，UI 外置）

> 状态：**设计稿，待评审**。本文档只描述「要建成什么」，不含实施代码。
> 包名：**mcp-browser**（已查重：npm 未占用、GitHub 无精确同名仓库、`EIGHTfs/mcp-browser` 未占用）
> 形态：**三块解耦**——`core+tools`（纯能力）/ `mcp`（AI 侧协议壳）/ `http`（**客户端协议面**：人与外部工具都经它访问能力）。
> **客户端不进主包**：网页、移动 app、桌面壳、编辑器插件、脚本都只是 HTTP 协议的消费方，另包另仓、可后置、可换技术栈；主包不背任何前端构建链。
> **DSH 插件壳降级为可选便利层**（只做「替你把 MCP server 配进 DSH + 注册随包技能」，不含任何客户端），后置。
> 参考基线：现有 `dsh-browser-service`（原作者 lyp88997，MIT；其 GitHub 仓库已下架，npm 包仍在）。
> **不继承其代码与提交历史**，只继承两样东西：**已验证的设计结论**与**缺陷回归断言**。

---

## 一、目标与非目标

### 目标

1. **一套实现、两张协议面**：能力层（`lib/core/` + `lib/tools/`）与协议无关；`lib/mcp/` 把它暴露给 AI（任何 MCP 客户端），`lib/http/` 暴露给人类 UI 与外部脚本。两者都是薄适配，改一处能力两边同时生效。
2. **自持工具层**（DSH 侧）：不再依赖 `dsh-builtin-browser` 的 `ctx.browser` 接缝与 33 个工具；自己向宿主 `tools` 服务注册（范式与 `dsh-useful-tools` 一致）。
3. **依赖可替换**：驱动先继续用 `playwright-core`，但关在 `lib/core/driver/` 一层薄适配后面；将来换成自研 CDP 客户端时只改这一层。
4. **从第一行起合规**：分片源码 + 构建产物门禁、无写死路径、无 `eval`、无持久豁免标记，单函数起点 ≤ 50 行。
5. **验收口径可执行**：纯逻辑 / 协议契约（MCP 与 HTTP）/ 渲染三层分开，只有像素与事件链路才起真浏览器。

### 非目标

1. 不复刻 33 个工具（工具集重新设计，见第四节），也不保证与旧插件行为逐条兼容；差异写成显式映射表。
2. 不做多内核/多实例编排（单例守护足够）。
3. 不做远程浏览器（只绑回环）。

---

## 二、架构分层

```
dsh-browser/
├── lib/
│   ├── index.js                  # 库入口：只导出「构建 16 个工具的 run 表」这一件事
│   ├── mcp/                      # MCP 壳：tools/list 与 tools/call 的协议适配（stdio / streamable-http）
│   ├── http/                     # REST 面：/api/v1/*（正式对外契约；人类 UI 与外部脚本都走它）
│   ├── tools/                    # 工具声明层：一个目录一个工具（薄壳，import core/）
│   │   ├── browser_status/index.js
│   │   ├── browser_open/index.js
│   │   └── …                     # 每目录导出 description / parameters / run
│   ├── shared/                   # 复制级复用：零本项目 import，整份拷走也能跑
│   │   ├── opslog-tail.mjs       # 日志尾部读 + total 增量计数（旧实现已验证）
│   │   └── geometry.mjs          # 坐标换算与夹取（纯函数）
│   └── core/
│       ├── daemon/               # 守护进程：内核 spawn、健康检查、空闲自杀、崩溃重启预算
│       ├── proxy/                # 回环 TCP 代理：Bearer token 门 + 每连接只认首个请求
│       ├── driver/               # 驱动适配层（当前 playwright → 将来 CDP 原生）
│       ├── session/              # 浏览器上下文与标签页生命周期（上限、回收、卡死恢复）
│       ├── page/                 # 页面能力：导航/快照/内容/点击/输入/求值/等待/下载
│       └── observe/              # 观测：ops/console/network 追加与清理
├── bin/
│   ├── mcp-browser.mjs           # MCP server 入口：缺省 stdio；`--http` 起 streamable-http
│   └── browsersvc.mjs            # 守护进程 CLI：start/stop/status/restart/logs/skills
├── scripts/                      # 本项目自己的构建/运维脚本（冒烟、迁移、基准）
├── tools/                        # 外部二进制或别人的脚本副本（用户态 chromium wrapper 等）
├── docs/                         # 架构、契约、验收、本提案
└── test/                         # 分层测试（见第七节）
```

### 目录归属判据（按目录结构约定逐条对照，避免放错层）

| 目录 | 落这里的判据 | 本项目对应内容 |
|---|---|---|
| `lib/` | 免构建、被 import 装载的源码 | 插件全部服务端代码（纯 ESM，无编译步骤） |
| `lib/shared/` | **别人拷走这一个文件还能跑** | 只有真正自包含的两块：日志尾部读、坐标换算 |
| `lib/tools/` | 工具声明薄壳（依赖本项目 core） | 16 个工具各自的 `description/parameters/run` |
| `lib/http/` | 对外协议面（依赖 core，被外部消费） | `/api/v1/*` 路由、认证与参数校验 |
| `scripts/` | **自己写**、且只有配上本项目源码才有意义 | 冒烟、迁移、基准脚本 |
| `tools/` | **别人写的**、升级时只换文件 | chromium wrapper、外部 CLI 副本 |
| `test/` | 跑它是验证代码，不产出交付物 | 三层测试与 fixtures |

> 说明一处刻意不照抄：`dsh-useful-tools` 把工具薄壳放在 `lib/shared/<tool>/`，但那些薄壳 `import ../../core/…`，**拷走就跑不起来**，与该目录「复制级复用」的判据相反。本项目把工具声明放 `lib/tools/`，把 `lib/shared/` 留给真正自包含的块。

### 入口注册范式（与 useful-tools 完全一致）

```js
// lib/index.js
export const inject = ['tools'];   // 只声明真正需要的服务

function registerToolSpec(ctx, spec, name, log) {
  ctx.inject(['tools'], (tc) => {
    const registry = tc?.get?.('tools');
    if (!registry?.register) { log.warn(`browser: tools 服务不可用，跳过 ${name}`); return undefined; }
    // 必须把 disposer 交回 cordis：inject 回调是子 fiber，
    // 不返回则热重载后旧注册不释放、同名重注册被拒，工具会一直指向旧闭包（实测过）
    return registry.register(registry.defineTool ? registry.defineTool(spec) : spec);
  });
}
```

工具模块约定（每个 `lib/tools/<name>/index.js`）：

```js
export const description = '…';                 // 面向模型的一句话说明
export const parameters = { type: 'object', properties: { … } };   // JSON Schema

export async function run(args, { ctx, config, log }) {
  return { ok: true, … };                        // 返回对象，由入口 JSON 序列化
}
```

---

## 二·五、MCP 壳（对外第二种形态）

### 为什么值得做

宿主自带 `@deepseek-ai/dsh-mcp-client`（职责原文：connects to MCP servers and registers their tools on `ctx.tools`），支持 `stdio` 与 `streamable-http` 两种传输。这意味着：**同一份工具实现，既能被 DSH 用（插件壳），也能被 Claude Desktop / Cursor / Cline / 任何 MCP 客户端用（MCP 壳）**，受众从"一个宿主"扩到"整个 MCP 生态"。

### 传输与入口

| 场景 | 启动方式 | 说明 |
|---|---|---|
| 本机客户端拉起 | `npx mcp-browser`（stdio） | MCP 的默认形态：客户端 spawn 子进程，走 stdin/stdout，**没有网络面** |
| 常驻服务 | `mcp-browser --http --port <n>`（streamable-http） | 只绑回环；复用守护进程的 Bearer token 校验 |
| DSH 内使用 | 配 `dsh-mcp-client` 的 stdio 指向 `bin/mcp-browser.mjs`（一行配置，无需插件壳） | 16 个工具直接出现在 DSH 工具面 |

### 协议映射

- `tools/list`：16 个工具 → `{ name, description, inputSchema }`，`inputSchema` 直接用 `lib/tools/*/parameters`（与 DSH 侧同一份 JSON Schema，不维护两份）。
- `tools/call`：执行 `run(args)`，把返回对象映射成 MCP content：
  - 普通结果 → `{ type: 'text', text: JSON.stringify(payload) }`（结构化文本，任何客户端都能读）
  - 截图且未给 `savePath` → `{ type: 'image', data: <base64>, mimeType }`
  - 失败 → `{ content: [...], isError: true }`，并在文本里带 `code` 与 `hint`
- **不提供 `prompts`**：各家客户端支持度不一，技能内容改放 `docs/` 与 README，避免"在 DSH 能用、在别处不能用"的假承诺。
- `notifications/progress`：只对 `browser_wait` 与 `browser_download` 报进度（可选，客户端不支持就忽略）。

### MCP 壳必然丢掉的 DSH 能力（明确边界）

| 能力 | MCP 壳（AI 侧） | 外置 UI（人侧，走 HTTP） |
|---|---|---|
| 浮动面板 / 实时画面 | ❌（协议无界面概念） | ✅（HTTP 面的消费者，不进主包） |
| 工具行结构化 UI（`output.render`） | ✅ | ❌（只有 text/image/resource content） |
| 随包技能注册进技能中心 | ✅ | ❌（改放 docs） |
| 改代码免重启（HMR） | ✅（部署在 local-plugins 时） | ❌（server 进程需重启） |
| 被任意 MCP 客户端使用 | ❌ | ✅ |

### 差异化定位（赛道现状，必须正视）

GitHub 上已有成熟竞品：`AgentDeskAI/browser-tools-mcp`（7344★）、`stealth-browser-mcp`（3363★）、`browserbase/mcp-server-browserbase`（3399★ 托管型）、`BrowserMCP`（171★）。它们的共同形态是**扩展/托管 + 少量工具**。本项目的差异点只能落在：

1. **自托管单例守护 + 回环代理 + Bearer token**（不依赖云服务、不开远程端口）；
2. **观测面进工具**（ops/console/network 可读、可清，`browser_observe`）——竞品普遍没有；
3. **同一实现两张协议面**（AI 走 MCP、人走 HTTP），**UI 外置不拖累主包**；
4. **16 个工具按任务切**（不是几十个细粒度工具堆给模型）。

如果这四点守不住，做一个"MCP 浏览器"只是在红海里加一个同类项——评审时值得先问自己这一条。

---

## 二·六、HTTP 面（解耦的唯一接缝，正式对外契约）

**为什么它必须是契约而不是内部实现**：人类 UI 不进主包，它只能经由 HTTP 访问能力；外部脚本、测试、调试也走同一条路。一旦把它当"内部实现"，UI 就会反向 import core 内部模块，解耦立刻失效。

### 路由设计（`/api/v1`，版本号进路径）

| 方法 | 路径 | 用途 | 备注 |
|---|---|---|---|
| GET | `/api/v1/health` | 存活探针 | 唯一不要求 token 的路由，只回 `{ok:true}` |
| GET | `/api/v1/state` | 守护/内核/上下文/标签/空闲倒计时/版本 | 与 `browser_status` 同源数据 |
| POST | `/api/v1/contexts` | 新建上下文（可带 viewport） | 返回 ctx id |
| DELETE | `/api/v1/contexts/{ctx}` | 关闭上下文（cookie 一起丢） | |
| GET | `/api/v1/contexts/{ctx}/tabs` | 列标签 | |
| POST | `/api/v1/contexts/{ctx}/tabs/{tab}/input` | 输入转发（down/up/move/wheel/text/key） | 受控写：同源 + token |
| GET | `/api/v1/contexts/{ctx}/tabs/{tab}/screenshot?since=&quality=&max=` | 截帧（长轮询，无新帧 204） | UI 实时画面用；`since` 语义与旧实现一致 |
| GET | `/api/v1/logs/{kind}?lines=` | 观测日志（ops/console/network） | 尾部读 + `total` 全量计数 |
| POST | `/api/v1/logs/{kind}/clear` | 清理日志（`keep` 可带） | |

### 三条硬约束

1. **认证**：除 `/health` 外全部要求 `Authorization: Bearer <token>`；token 每次守护启动随机生成、落在 0600 状态文件；**非回环来源一律 403**。
2. **版本兼容**：路径带 `/v1`；新增字段向后兼容，UI 遇未知字段应忽略；破坏性改动升 `/v2` 且 `/v1` 至少保留一个版本周期。
3. **不泄漏本机路径**：`/state` 里只回下载目录的**目录名**，不回绝对路径；错误信息里也不带内部路径。

### 与 MCP 的关系

`--http` 模式的 MCP **直接挂在这套 HTTP 面上**（同进程、同认证），不再单独实现一套传输层——两条协议面共用同一条能力调用路径，避免行为分叉。

### 客户端形态（不在主包内，共用同一协议）

协议定了，客户端形态就自由了——**只要走 `/api/v1/*`，用什么技术栈、跑在什么设备上都与主包无关**：

| 客户端形态 | 状态 | 说明 |
|---|---|---|
| 网页（本机浏览器打开） | 可后置，最先做 | 只经 HTTP + WebSocket/长轮询取帧 |
| 移动 app（手机/平板） | 同协议即可，不专门为它改造 | 需显式放开非回环访问（见下） |
| 桌面壳 / 编辑器插件 | 同协议即可 | 无特殊要求 |
| 脚本 / CI / 第三方工具 | 同协议即可 | 天然可用，`curl` 就能操作 |

**部署边界与协议边界要分开**（这一条不能混）：

- **协议**（路径、字段、错误码、版本号）对所有客户端一致，不做形态分支。
- **默认部署**：只绑回环（`127.0.0.1`）+ Bearer token + 非回环来源 403 —— 这是安全默认，任何人拿到 token 就等于能完全操控浏览器，不能默认暴露。
- **要接移动端等远程客户端**：必须**显式配置**放开监听地址（如 `--host 0.0.0.0`）+ 强制 token + 建议前置 TLS 反代；这条属于部署决策，不进默认值。
- 客户端不得假设"能连上"，也不得把 token 写进代码或 URL 查询串。

| 件 | 状态 | 与主包的关系 |
|---|---|---|
| 客户端（网页/移动/桌面/脚本） | **不做进主包**，另包另仓、可后置 | 只经 HTTP 访问能力，不 import 任何内部模块 |
| 随包技能（给 AI 看的用法文档） | 随 DSH 便利壳一起后置 | 纯文档，不影响能力层 |
| DSH 便利壳（把 MCP 配进 DSH + 注册技能） | 可选，后置 | 薄配置层，不含客户端、不含能力实现 |

---

## 三、驱动适配层（playwright 先留、后换）

`core/driver/` 定义本插件自己的最小接口，playwright 只是第一个实现：

```js
// core/driver/contract.mjs —— 只有这 8 个原语，页面能力由 core/page/ 组合它们
export const DRIVER_OPS = [
  'launchArgs',       // 返回内核启动参数（--remote-debugging-port 等）
  'connect',          // 连 CDP 端点（带 Bearer token）
  'newContext',       // 新建隔离上下文（视口、HAR 录制开关）
  'newPage',
  'goto',
  'evaluate',         // 在页面内求值（见下方说明，唯一需要 driver 参与的能力）
  'screenshot',
  'close',
];
```

**为什么值得先留 playwright**：它替我们处理了 CDP 会话重连、等待条件、返回值序列化、异常文本映射；这些是「自研 CDP 客户端」的主要工时。换掉它的收益是安装体积与静态可分析性（当前全量审计的分析覆盖率只有 45.6%，未解析调用集中在 playwright 链式调用上）。

**换掉时的唯一硬点**：`evaluate`。现在用「拼字符串 + 页面内 eval」实现表达式与语句两种语义；换 CDP 时应改为 `Runtime.evaluate`（原生求值通道，不是换名字），入参通过 `Runtime.callFunctionOn` 或把参数注入全局后包装调用，并注意每页一条 CDPSession、用完必 `detach`。

---

## 四、工具集重新设计（最需要评审的部分）

旧集 33 个工具是按「能力点」切的，粒度细但调用链长（一次任务常要 3–5 次调用）。新集按「一次任务一段代码」切，目标 **16 个**：

| # | 新工具 | 合并了哪些旧能力 | 说明 |
|---|---|---|---|
| 1 | `browser_status` | status / daemon 状态 | 守护进程、内核版本、会话数与标签数、空闲倒计时（只读） |
| 2 | `browser_open` | open / open{newTab} | 开会话或新标签，返回 sessionId / tabId |
| 3 | `browser_navigate` | navigate / reload / back / forward | 导航类合并为一个（带 `action` 参数） |
| 4 | `browser_snapshot` | snapshot | 可交互元素 + 坐标 + css 路径（核心工具） |
| 5 | `browser_a11y` | a11y | 无障碍树（role/name/state/坐标） |
| 6 | `browser_read` | content / read_url 语义 | 正文：`html` / `markdown` / `txt` / `json`，支持 selector 作用域 |
| 7 | `browser_click` | click | `target` 或坐标二选一 |
| 8 | `browser_type` | type / key / press | 文本输入与按键 |
| 9 | `browser_set_value` | set_value / check / select / fill | 表单类合并：赋值、勾选、下拉、批量填表 |
| 10 | `browser_eval` | execute | 页面内求值（CDP `Runtime.evaluate` 语义） |
| 11 | `browser_wait` | wait | 条件等待（选择器/URL/网络空闲/自定义偏函数） |
| 12 | `browser_tabs` | listTabs / switchTab / closeTab | 标签管理合并 |
| 13 | `browser_screenshot` | screenshot | 落盘（只允许写进配置的下载目录） |
| 14 | `browser_download` | download | 下载并返回落盘路径 |
| 15 | `browser_observe` | ops / console / network / logs 清理 | 观测读取与清理（`kind` + `lines` + `action`） |
| 16 | `browser_auth` | cookies 导出/恢复 | 登录态存取（0600 文件） |

**明确的取舍**：合并会丢失「一个能力一个工具」的细粒度（例如 `browser_check` 的 `checked:false` 语义并进 `set_value` 的 `checked` 字段）。评审时请确认这张表——**这是与旧插件最大的行为差异**，也是技能文档需要同步改写的地方。

---

## 五、关键机制（沿用已验证结论）

这些是上一版用 27 条缺陷换来的结论，新实现直接照做：

1. **单例守护 + 回环代理 + Bearer token**：内核只绑回环；对外端口由代理暴露，token 每次启动随机、存 0600 状态文件；代理只放行 `/json/version|/json/list|/json/protocol` 与 `/devtools/*`，挡掉 `/json/new|close|activate`。
2. **每连接只认首个请求**：代理只在建连时解析一次请求头，非 WebSocket 请求一律按 `connection: close` 转发并立即关闭——否则同连接后续请求就是免检裸管道。
3. **空闲回收用「代理连接数 == 0」判定**：不能用内核活动猜测；且空闲计时器要 `unref()`，否则进程退不出去。
4. **崩溃重启要有预算**：滑动窗口 + 上限，超了就整体退出，避免崩溃循环烧机器。
5. **CDPSession 必须显式 detach**：每次临时会话都要 `finally { detach() }`，否则每触发一次恢复就漏一条。
6. **卡死页恢复**：先短探针确认（例如 400ms 内 `evaluate('1')` 无响应），再重建该标签并回原 URL；不要对普通慢请求误伤。
7. **观测日志尾部读**：`ops/console/network` 三份 JSONL 只读尾部窗口，`total` 用 `{dev,ino,size,lines}` 增量计数（避免每次轮询全量读，实测 2.9MB 日志 12.65ms → 1.03ms）。
8. **标签页上限**：每个标签是一个渲染进程（实测约 +93MB），默认 5，超限报错并列出当前标签。
9. **无会话时主动断开 CDP 连接**：否则守护进程的空闲回收永远不触发，约 600MB 常驻不退。
10. **重启/退出路径**：信号钩子要在拉起内核之前装好，退出时先杀内核再删状态文件，避免孤儿进程。

---

## 六、契约面（必需两处 + 可选三处）

### 必需（主包就要对得起）

| 契约 | 内容 | 校验方式 |
|---|---|---|
| MCP 协议 | `tools/list` 返回 `{name, description, inputSchema}`；`tools/call` 结果走 content 数组，失败用 `isError: true` | MCP 探针：stdio 起 server，各调一次 list 与 call，断言形状 |
| HTTP 面 | `/api/v1/*` 的路径、认证、版本兼容与「不回绝本机路径」三条约束（见二·六） | HTTP 契约测试：起守护进程（临时 root/端口），逐路由断言状态码与字段形状 |

### 可选（真做 DSH 便利壳时才需对得起）

| 契约 | 内容 | 触发条件 |
|---|---|---|
| 工具注册到 `ctx.tools` | `ctx.inject(['tools'])` → `registry.register(spec)`，**返回 disposer** | 仅在实现 DSH 壳时；不实现则整行不适用 |
| 客户端入口 | `exports["./client"]` + `__ModuleLoader__.load` | 仅在做 DSH 内置面板时；**本设计不做 UI，故此项不适用** |
| bundle 装配 | `cordis.patch.yml` 顶层 `- insert:` | 仅在发 DSH 便利壳时 |

> 判断标准：**主包只需要 MCP 与 HTTP 两张面**。DSH 相关三项全部属于"可选便利层"，不做也不影响任何能力可用。

---

## 七、验收分层

| 层 | 验什么 | 是否起浏览器 | 手段 |
|---|---|---|---|
| L1 纯逻辑 | 参数夹取、坐标映射、日志尾部读、工具集 schema、错误码 | 否 | `node --test`，临时目录造数据 |
| L2 契约 | 守护进程 HTTP 面、代理鉴权与放行、工具返回结构 | 起守护进程（不页面交互） | 起 `browsersvc run`（临时 root/端口），断言 HTTP |
| L3 渲染/事件 | UI 渲染与点击链路（**仅当实现外置 UI 时**）、坐标换算、字幕 | 是 | 真浏览器 + 截图断言；主包不含 UI 时这一层只覆盖核心能产出的截图 |

从旧实现移植的断言（当规格用，逐条确认仍然成立）：隔离上下文互不可见、cookie 只在本上下文、token 缺失 401、非回环 403、keep-alive 免检被挡、空闲自杀触发、崩溃后重连自愈、`maxTabs` 超限报错、截图/下载只能在配置目录内、日志清理与自动清理的失败提示、面板三条闸（回环/同源/方法）。

---

## 八、分阶段计划

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| 0 | 评审：16 个工具、三块解耦、HTTP 契约 | 你确认第四节的工具集与二·六的 HTTP 面 |
| 1 | 核心：守护进程 + 回环代理 + driver 适配 + 6 个核心工具的 `run()`（status/open/navigate/snapshot/click/type） | L1+L2 全绿；能对本机任意网页完成「打开→快照→点击→读正文」 |
| 2 | **MCP 壳**：`tools/list` + `tools/call` + stdio 传输 + MCP 探针 | 用任意 MCP 客户端（Claude Desktop / Cursor / 或自写探针）跑通最小闭环 |
| 3 | **HTTP 面 `/api/v1`**（正式契约）+ 契约测试 | 逐路由断言通过；外部脚本能 curl 到状态、截图与日志 |
| 4 | 工具集补齐：读/表单/标签/观测/下载/登录态 | 16 个工具全绿；四套规格从 todo 转成真断言 |
| 5 | 收口 | 全量审计 ≥85（A），零持久豁免 |
| — | （可选、后置、不阻塞发布）外置 UI 包、DSH 便利壳、随包技能 | 各自独立成包，主包不因它们延期 |

---

## 九、风险与待定

**风险**

1. **工具集改名/合并会波及现有用法**：`skills/browser`、README、以及任何按旧工具名写死的脚本都要同步改；建议阶段 3 提供一次性「旧名 → 新名」映射表，不做 shim 层（shim 会让两套语义长期并存）。
2. **重写后的行为微漂**：最易漂的是 text 定位规则（精确优先 → 包含，深层优先）、坐标换算、超时与卡死判定、HAR/cookie 文件格式。对策：这几处的旧断言必须原样搬进 L1/L2。
3. **驱动层泄漏抽象**：若 `core/page/` 直接 import playwright，将来换 CDP 就会牵动全局。对策：CI 里加一条静态规则——`lib/core/page/` 与 `lib/tools/` 不得 import `playwright*`，只允许 `lib/core/driver/`。
4. **UI 与 core 的耦合**：UI 只允许走 HTTP 面（`/api/v1/*`），**禁止 import 任何内部模块**。这条要用 CI 静态规则钉死：外置 UI 包里出现对本包 `lib/` 的 import 就报错——否则解耦会在某次"图省事"里悄悄失效。

**待定（需要你定）**

1. 插件名与包名（影响 `inject` 日志前缀、技能目录、加载器行 id）。
2. 第四节 16 个工具的清单是否照此执行，或先保守保留 33 个再逐步合并。
3. 新仓库是否就从本提案阶段 1 开始建立（当前目录 `dsh-browser-service` 保留作为参考基线，不删）。

---

## 十、与现有实现的关系

- 现有 `dsh-browser-service`（0.8.4，已推送到私有库）**继续作为本机可用版本**，不做破坏性改动。
- 本提案产出的是**新包**：不 import 旧代码，不复制旧文件；只在两处与旧实现发生关系——(a) 把 `scripts/verify-*.mjs` 的断言条件翻译成新测试；(b) HTTP 面与旧的三条 live 路由 / `panel.json` 做语义对照，保证状态与截图语义不漂。
- 旧实现里已经验证过的两处可直接移植的成果：`src/opslog.mjs` 的尾部读 + 增量计数（含半行容错），以及 `plugin/client-parts` 的分片构建脚本（`build-client.mjs` 的 `PART_ORDER` + `--check`）。
