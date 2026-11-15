# mcp-browser

自托管浏览器能力包：**一份实现，两张协议面，UI 外置**。

- **MCP 面**（给 AI）：`npx mcp-browser`（stdio）—— Claude Desktop / Cursor / Cline / DSH 等任何 MCP 客户端直接可用。
- **HTTP 面**（给人）：本地 REST `/api/v1/*`，回环 + Bearer token；外置 UI 与外部脚本都走它。

主包**不含 UI、不含构建链**：人的界面只是 HTTP 面的一个消费方，另包另仓、可后置、可换框架。

设计文档见 [`docs/redesign-proposal.md`](docs/redesign-proposal.md)（架构与阶段）、[`docs/contract-proposal.md`](docs/contract-proposal.md)（16 个工具契约）。

## 当前状态

**规格先行**：16 个工具与两张协议面的契约已写成可执行规格（`test/spec/`，全部 `test.todo`），实现尚未开始。

```bash
npm test           # 跑规格（当前应全为 todo，0 失败）
npm run spec:count # 规格条数与已实现比例
```

## 为什么不用现成的 MCP 浏览器

| 差异点 | 说明 |
|---|---|
| 自托管、无云依赖 | 单例 CDP 守护只绑回环，对外经带 Bearer token 的回环代理；不开远程端口、不依赖托管服务 |
| 观测面进工具 | `browser_observe` 可读/可清 ops、console、network 三类日志——出问题不用猜 |
| 两张协议面共用一条调用路径 | AI 走 MCP、人走 HTTP，工具 schema 只有一份，行为不分叉 |
| 16 个按任务切的工具 | 不是把几十个细粒度工具堆给模型，一次任务通常 1–2 次调用 |

## 目录

```
bin/        MCP server 入口（stdio / --http）
lib/mcp/    MCP 协议壳（tools/list、tools/call）
lib/http/   REST 面 /api/v1/*（正式对外契约）
lib/tools/  16 个工具声明（薄壳：参数 schema + run）
lib/core/   守护进程、代理、驱动适配、会话、页面能力、观测
lib/shared/ 复制级复用（日志尾部读、坐标换算）
test/spec/  可执行规格（工具契约 + MCP 协议 + HTTP 契约）
scripts/    冒烟、迁移、基准脚本
tools/      外部二进制或别人的脚本副本
docs/       架构、契约
```

## 许可

MIT。设计参考了一份已下架实现的公开结论（原作者 MIT 许可），未复制其代码。
