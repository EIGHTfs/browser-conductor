# browser-conductor

自托管浏览器能力包：一份实现，两张协议面，客户端形态自由。

- **MCP 面**（给 AI）：`npx browser-conductor`，stdio。任何 MCP 客户端可用。
- **HTTP 面**（给客户端）：本地 `/api/v1/*`，回环 + Bearer token。网页、移动端、桌面壳、脚本都走它。

**部署不挑环境**：内核自动探测（环境变量 → 配置文件 → 从 node 安装位置推导 → `PATH`）、用户态库自动注入、CJK 字体处理。不需要系统预装 Chrome、不需要 root、不需要用包管理器装库。

**多客户端共享一个浏览器**：单例守护进程服务多个客户端，每个客户端有自己的默认上下文（独立 cookie 池），显式 `ctx` 可跨客户端操作。

**操作可回放**：每个动作记结构化账本（耗时 / 成败 / 入参 / 结果），支持按上下文检索与动作重放。

**安全边界**：默认只绑回环；除 `/health` 外全部要求 Bearer token；非回环来源一律 403。

完整契约见 `docs/contract-proposal.md`（7 个工具的 schema 与 HTTP 路由）；包内分层见 `docs/internal-api.md`。

## 工具

7 个：1 个流程工具 + 6 个读工具。

| 工具 | 做什么 | 关键参数（省略说明） |
|---|---|---|
| `conductor` | 按 `steps` 顺序执行多步写操作 | `steps`（数组或单对象）；`onError`：stop / continue；`ctx` |
| `status` | 状态与控制面 | `action`：state / challenge / setViewport |
| `snapshot` | 可交互元素与坐标 | `maxElements` |
| `a11y` | 无障碍树 | `maxNodes` |
| `read` | 读内容（content / markdown / extract / value 四合一） | `mode`；`maxChars`；`compact` |
| `observe` | 观测与回放 | `action`：logs / entry / history / replay / clear |
| `auth` | 登录态存取 | `action`：export / import；`path` |

`conductor` 的 `steps[].action` 支持 10 种：`open` / `navigate` / `wait` / `click` / `type` / `set_value` / `eval` / `tabs` / `screenshot` / `download`，参数与各自原本的工具一致。

**未知参数会直接报错**（不会静默忽略），并列出该动作允许的参数名。

`screenshot` 的参数（其它动作见 `docs/contract-proposal.md` 第 2 节）：

| 参数 | 说明 |
|---|---|
| `format` | `png`（默认）/ `jpeg` |
| `fullPage` | 整页还是当前视口（默认视口） |
| `target` | 按元素截图：`{by:'css'\|'text'\|'xpath', value}`；不给则截整页/整视口 |
| `transparent` | 配合 `target`：把元素圆角之外的像素变透明（输出强制 png） |
| `redact`（别名 `mask`） | 要打码的目标列表 `[{by, value}]`，截图前临时遮盖、截完还原 |
| `redactMode` | `blur`（默认，背景模糊）/ `solid`（纯黑色块） |
| `savePath` | 绝对路径；默认不限制目录 |
| `restrictSavePath` | 把 `savePath` 限制在下载目录内（不传则按配置，配置默认也不限制） |
| `maxWidth` / `maxHeight` | 整页截图的等比缩小上限 |

不给 `savePath` 时返回内联 base64；图片较大（>100KB）会附 `hint` 提示改用 `savePath` 只拿路径。

```jsonc
{ "steps": [
  { "action": "open", "url": "https://example.com" },
  { "action": "wait", "selector": "#form" },
  { "action": "click", "target": { "by": "css", "value": "#submit" } }
] }
```

返回 `{ ok, steps:[{index,action,ok,ms,result|error}], stopped, summary, ctx }`；失败时顶层另有 `error`，且已完成步骤的结果保留。

## 接进客户端

MCP（任意客户端，以 stdio 为例）：

```json
{ "mcpServers": { "browser-conductor": { "command": "npx", "args": ["browser-conductor"] } } }
```

HTTP 面直接调（token 在守护进程状态文件里，0600）：

```bash
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:9333/api/v1/state
```

客户端形态不限：协议一致即可，不做形态分支。默认只绑回环；要接远程客户端需显式放开监听并自备 TLS 反代。

## 在 DSH 里直接用

```bash
dsh plugin add browser-conductor
```

工具名 `browser_conductor__{conductor,status,snapshot,a11y,read,observe,auth}`，不经 MCP client。

装好后宿主日志里应出现一行：`[browser-conductor] DSH 壳已注册 7 个工具：browser_conductor__conductor, __status, …`（没这行说明没生效）。

```bash
browser_conductor__conductor  steps=[{"action":"open","url":"https://example.com"}]
browser_conductor__status     action=state
browser_conductor__read       mode=extract selector="div.card" fields={"title":".t","href":"a@href"}
```

### MCP 客户端版本自动跟随

如果 profile 里还有一行用 `@deepseek-ai/dsh-mcp-client` 把本包桥成 MCP 工具，那行会受宿主版本影响：该包的 `peerDependencies` 把宿主核心包**精确锁死**在自己那个版本，宿主一升级它就被整行禁用 —— 表现是 `mcp__browser_conductor__*` 全消失，而 `browser_conductor__*` 照常。

本包在注册完工具后会**异步**检查一次：版本不一致就对该 profile 跑 `pnpm add @deepseek-ai/dsh-mcp-client@<宿主版本>`，改完需要重启才生效。版本一致时立即返回，零开销；失败只记一行日志，不影响插件加载。

```yaml
# 关掉这个行为（cordis.patch.yml 的 config 里）
config:
  syncMcpClient: false
```

手动同步等价于：

```bash
cd <profile 目录> && pnpm add @deepseek-ai/dsh-mcp-client@<宿主版本>
```


### 升级 DSH 后自动修配置

DSH 壳在注册工具后会**自动**检查并修复这些路径（异步、失败只记日志），大多数升级不需要手动跑脚本。只有自动修复没覆盖到时才用下面的手动入口。

DSH 升级会新建 `<版本>/.dsh` 目录，但 profile 配置里写死的旧版本路径不会自动更新 —— 表现是「每次升级都要重新配置浏览器服务」。用随包分发的脚本一次修好：

```bash
node scripts/fix-profile-paths.mjs           # 检查，报告要改几处
node scripts/fix-profile-paths.mjs --apply   # 真改（自动备份）
```

脚本从宿主 node 路径推导当前版本，只替换浏览器相关行里的旧版本目录，不动其它插件（如 sub2api）的路径；幂等，改过再跑显示 0 处。改完需要重启 DSH 才生效。
### DSH 面怎么配 root / 内核 / 端口

DSH 面跑在**宿主进程内**，不经过 MCP client 的子进程，所以下一节那套 `MCP_BROWSER_*` 环境变量对这张面**不生效**；它只认 profile 里本模块的 `config.config`：

```yaml
- id: browser-conductor-dsh
  config:
    config:
      root: <dataRoot>/browser-service
      port: 9333
      kernel: <chromeDir>/chrome-headless-shell
      downloadDir: <dataRoot>/browser-service/Downloads
```

键名与 `lib/core/config.mjs` 的 `resolveConfig` 一致：`root` / `port` / `kernel` / `wrapper` / `downloadDir` / `userDataDir` / `viewport` / `maxTabs` / `idleMs`。不配则用默认：`root` 落到 `$XDG_RUNTIME_DIR/mcp-browser` 或系统临时目录，内核按探测顺序找。

几个会踩的点：

- **默认 root 下探不到内核就起不来**，症状是首次调用报 `BROWSER_DAEMON_DOWN`（守护进程提前退出）。此时看 `<root>/service.log` 尾部，或直接看错误详情里附的日志尾行。
- **两张面要共用同一个守护**，就得把 `root` 与 `port` 指向同一个值；各配各的 root 会各自起一个守护抢同一端口。
- 内核所在的库目录需要 `LD_LIBRARY_PATH` 时，用 `wrapper` 写一个注入环境变量的脚本再 exec 内核，比指望宿主进程的 env 可靠。

自查一行：

```bash
browser_conductor__status action=state   # kernelKind 为空 = 没配到内核；port 为 null = 守护没起来
```

## 运行内核

需要 chrome-headless-shell（或 Chrome/Chromium）。探测顺序：环境变量 → 配置文件 → 从 node 安装位置推导 → `PATH`。不可用时启动报错并给出安装建议，不降级。

本节的环境变量作用于 **MCP 面（stdio 子进程）**；DSH 面见上一节 `config.config`。

```bash
export MCP_BROWSER_CHROME=/path/to/chrome-headless-shell   # 指定内核
export MCP_BROWSER_ROOT=/path/to/data                     # 数据根（状态、日志、profile）
export MCP_BROWSER_PORT=9333                              # 代理端口
```

## 测试

```bash
npm test          # 默认并行（无内核时最快）
npm run test:l3   # 串行，带内核跑 L3 必须用这个
npm run selfcheck # 部署自检：包入口 / 内核可执行 / root 可写 / 端口归属
```

`npm run selfcheck` 用于「装上了但用不了」：逐项检查并给出可照做的修法，全通过退出码 0，有失败项退出码 1。可带 `--root` / `--kernel` / `--port` 覆盖。

L3 用例需要真内核；未检测到内核时自动跳过并说明原因。

## 文档

以下文档在仓库 `docs/` 下，**不随 npm 包发布**：

| 文件 | 内容 |
|---|---|
| `docs/contract-proposal.md` | 7 个工具 schema、HTTP 路由、错误码 |
| `docs/internal-api.md` | 包内分层、service 门面、返回结构 |
| `docs/redesign-proposal.md` | 架构取舍 |
| `docs/history-lessons.md` | 历史缺陷与我们的覆盖状态 |
| `docs/audit-notes.md` | 静态审计误报的判定标准 |
| `docs/team-roles.md` | 分工与边界 |

## 许可

MIT
