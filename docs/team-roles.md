# 团队分工（长期有效，Lead 维护）

> 分工在开工前一次定死，之后所有任务按本表派发，**不再重新划界**。
> 新成员加入先读本文件 + `docs/internal-api.md`，再认领任务。

## 一、角色与域

| 角色 | 成员 | 长期职责 | 写作用域（只改这些） | 不做什么 |
|---|---|---|---|---|
| **Lead（契约与验收）** | `lead` | 定内部契约、拆任务、**自主验收**、用插件提交推送、跨域裁决 | `docs/**`、`test/spec/**`、`package.json`、`README.md` | 不写实现代码（例外：验收中发现的明确小 bug，且对应成员不可用时） |
| **能力层** | `impl-core` | 守护进程、回环代理、驱动适配、会话与标签、页面能力、观测、`browsersvc` CLI | `lib/core/**`、`bin/browsersvc.mjs` | 不碰工具声明与两张协议壳；不 commit / 不 push |
| **协议面** | `impl-surface` | 16 个工具声明（schema + run 薄壳）、MCP server（stdio / `--http`）、HTTP `/api/v1/*`、`buildToolTable` | `lib/tools/**`、`lib/mcp/**`、`lib/http/**`、`lib/index.js`、`bin/mcp-browser.mjs` | 不碰 core 与 `browsersvc`；不 commit / 不 push |
| **共享件（Lead 把关）** | 由 Lead 指派实现、Lead 验收 | `lib/shared/**`：复制级复用（单文件自包含、零本项目 import、拷走能跑） | 当前只有 `detect-browser-kernel.mjs`（内核探测）与后续 `opslog-tail`、`geometry` | 实现成员要改这里先报 Lead；**一旦引入本项目 import 就不合格** |

## 二、预留角色（不现在派，触发条件写明）

| 角色 | 触发条件 | 写作用域 | 约束 |
|---|---|---|---|
| **客户端实现** | 主包功能重构完成且协议稳定之后 | 独立包（`mcp-browser-*` 任一形态：网页/移动/桌面） | **只经 HTTP `/api/v1/*` 访问能力，禁止 import 主包 `lib/`**（用 CI 静态规则钉死）；协议对所有客户端一致，不做形态分支 |
| **回归验收** | 主包实现完成、需要第三方视角跑全套时 | 只读 + 报告 | 不改代码，只在任务板上写结论 |

## 三、边界规则（冲突预防，出事先看这五条）

1. **跨域改动**：不直接改对方文件。在自己任务里写清「需要谁改什么」，由 Lead 派给对应成员。
2. **接口变更**：`docs/internal-api.md` 只有 Lead 能改。成员发现接口不够用 → 报 Lead，Lead 改契约后双方再各自实现。
3. **共享文件**：`package.json`、`README.md`、`docs/**`、`test/spec/**` 属 Lead 域；成员需要动，先报 Lead。
4. **提交推送**：一律 Lead 用插件执行（本机 https 直连不通，走 SSH 通道 + 插件凭据）；成员改动留在工作树。
5. **规格即验收**：`test/spec/*.spec.mjs` 的 `test.todo` 是验收清单。成员把对应 todo 改成真断言；**不得删 todo、不得放宽断言**，要改先说明理由并经 Lead 同意。

## 四、任务板约定

- 开工：`team_task_get <id>` 取最新 revision → `team_task_update` 认领（claim）。
- 进行中：跨域需求、契约缺口、卡住的判断，直接在任务描述里追加或报 Lead。
- 完成：任务 `complete` + `send_message` 给 lead 报告。报告必须带证据：改动文件清单、执行的命令、真实输出关键行、未完成项。

## 五、交接约定（成员会话可能被回收或换模型）

状态只有三处，**不依赖任何成员的会话记忆**：

1. 工作树里的代码与文档；
2. 共享任务板（task 的 status / description / write_scopes）；
3. 本文件 + `docs/internal-api.md`（契约）。

新人接手顺序：读本文件 → 读内部契约 → 读对应 `test/spec/*.spec.mjs` → 取任务 → 继续。
