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

## 运行内核

需要 chrome-headless-shell（或 Chrome/Chromium）。探测顺序：环境变量 → 配置文件 → 从 node 安装位置推导 → `PATH`。不可用时启动报错并给出安装建议，不降级。

```bash
export MCP_BROWSER_CHROME=/path/to/chrome-headless-shell   # 指定内核
export MCP_BROWSER_ROOT=/path/to/data                     # 数据根（状态、日志、profile）
export MCP_BROWSER_PORT=9333                              # 代理端口
```

## 测试

```bash
npm test          # 默认并行（无内核时最快）
npm run test:l3   # 串行，带内核跑 L3 必须用这个
```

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
