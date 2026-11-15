# mcp-browser

自托管浏览器能力包：一份实现，两张协议面，客户端形态自由。

- **MCP 面**（给 AI）：`npx mcp-browser`，stdio。任何 MCP 客户端可用。
- **HTTP 面**（给客户端）：本地 `/api/v1/*`，回环 + Bearer token。网页、移动端、桌面壳、脚本都走它。

完整契约见 `docs/contract-proposal.md`（16 个工具的 schema 与 HTTP 路由）；包内分层见 `docs/internal-api.md`。

## 工具

16 个，按任务切，一次任务通常 1–2 次调用。

| 工具 | 做什么 | 关键参数（省略说明） |
|---|---|---|
| `browser_status` | 只读状态与控制面 | `action`：state / challenge |
| `browser_open` | 开上下文、开标签 | `url`：省略则开空白页 |
| `browser_navigate` | 导航与视口内移动 | `action`：goto / back / forward / refresh / scroll |
| `browser_wait` | 条件等待 | `selector` / `url` / `loaded` / `timeoutMs` |
| `browser_snapshot` | 可交互元素与坐标 | — |
| `browser_a11y` | 无障碍树 | `maxNodes` |
| `browser_read` | 读内容（content / markdown / extract / value 四合一） | `mode`；`maxChars` |
| `browser_click` | 点击 | `target`（语义定位）或 `x`+`y` |
| `browser_type` | 文本与按键 | `text` 或 `key` |
| `browser_set_value` | 表单写入（五合一） | `target`；`value` / `checked` / `fields` |
| `browser_eval` | 页面内求值 | `script`；`args` |
| `browser_tabs` | 标签管理 | `action`：list / switch / close / reset |
| `browser_screenshot` | 截图 | `format`；`savePath`（省略则回内联图） |
| `browser_download` | 下载 | `url`；`savePath`（必须在下载目录内） |
| `browser_observe` | 观测与回放 | `action`：logs / clear |
| `browser_auth` | 登录态存取 | `action`：export / import；`path` |

## 接进客户端

MCP（任意客户端，以 stdio 为例）：

```json
{ "mcpServers": { "mcp-browser": { "command": "npx", "args": ["mcp-browser"] } } }
```

HTTP 面直接调（token 在守护进程状态文件里，0600）：

```bash
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:9333/api/v1/state
```

客户端形态不限：协议一致即可，不做形态分支。默认只绑回环；要接远程客户端需显式放开监听并自备 TLS 反代。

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

| 文件 | 内容 |
|---|---|
| `docs/contract-proposal.md` | 16 个工具 schema、HTTP 路由、错误码 |
| `docs/internal-api.md` | 包内分层、service 门面、返回结构 |
| `docs/redesign-proposal.md` | 架构取舍与阶段 |
| `docs/history-lessons.md` | 参考实现踩过的坑与我们的覆盖状态 |
| `docs/audit-notes.md` | 静态审计误报的判定标准 |
| `docs/team-roles.md` | 分工与边界 |

## 许可

MIT。
