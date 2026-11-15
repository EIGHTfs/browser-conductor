# mcp-browser

自托管的浏览器 MCP server，同时也是 DSH 插件：**同一份工具实现，两种形态发布**。

- **MCP 形态**：`npx mcp-browser`（stdio）—— Claude Desktop / Cursor / Cline / 任何 MCP 客户端都能用。
- **DSH 插件形态**：装进 DSH 后多一个浮动面板（实时画面可点可打字）与随包技能。

设计文档见 [`docs/redesign-proposal.md`](docs/redesign-proposal.md) 与 [`docs/contract-proposal.md`](docs/contract-proposal.md)。

## 当前状态

**规格先行阶段**：16 个工具与协议层的契约已经写成可执行规格（`test/spec/`，全部是 `test.todo`），实现尚未开始。

```bash
npm test           # 跑规格（当前应全为 todo，0 失败）
npm run spec:count # 统计规格条数与已实现比例
```

## 为什么不用现成的 MCP 浏览器

| 差异点 | 说明 |
|---|---|
| 自托管、无云依赖 | 单例 CDP 守护进程只绑回环，对外经带 Bearer token 的回环代理；不开远程端口、不依赖托管服务 |
| 观测面进工具 | `browser_observe` 可读/可清 ops、console、network 三类日志——出问题不用猜 |
| 一种实现两种形态 | DSH 里带面板，别处走 MCP；工具 schema 只有一份 |
| 16 个按任务切的工具 | 不是把几十个细粒度工具堆给模型，一次任务通常 1–2 次调用 |

## 目录

```
bin/        MCP server 入口（stdio / --http）
lib/mcp/    MCP 协议壳（tools/list、tools/call）
lib/dsh/    DSH 插件壳（注册到 ctx.tools）
lib/tools/  16 个工具声明（薄壳，参数 schema + run）
lib/core/   守护进程、代理、驱动适配、页面能力、观测
lib/shared/ 复制级复用（日志尾部读、坐标换算）
shared/     前后端共享契约
ui/         面板（DSH 形态专有；client-parts 源码 + 构建产物）
test/spec/  可执行规格（来自参考实现的断言翻译 + MCP 协议规格）
scripts/    构建与迁移脚本
```

## 许可

MIT。设计参考了一份已下架实现的公开结论（原作者 MIT 许可），未复制其代码。
