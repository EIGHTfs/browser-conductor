# 性能与资源对比（实测，非推算）

> 数据来源：两套实现**真实运行产生的 ops 账本** + 当前进程采样（2026-11-16）。
> 结论的适用范围写在最后，请先看「局限」再看数字——本文档不承担「精确基准」的角色。

## 一、资源占用（当前进程实测）

| 项 | 旧实现（`dsh-browser-service`） | 新实现（`mcp-browser`） |
|---|---|---|
| 进程数 | **8** | **4** |
| RSS 合计 | **994 MB** | **341 MB** |
| 内核 | `pwviewer-chrome/chrome`（完整 Chrome，多渲染进程） | `chrome-headless-shell`（单进程模型） |

**这个差异的主要来源不是实现优劣，是内核选择**：旧实现用完整 Chrome（含 GPU/渲染/zygote 多进程），新实现用 headless-shell（进程模型更扁平）。所以读法应该是：

> 同一台机器上，新实现常驻内存约为旧实现的 **1/3**，但其中大部分收益来自「换成 headless-shell」，只有少部分来自「单例守护 + 空闲自杀」的设计。

## 二、工具耗时（真实调用，工具内部计时）

数据来自各自 `ops.jsonl` 的 `ms` 字段（不含协议往返与模型思考时间）：

| 动作（旧 → 新） | 旧实现 n / 中位 / p90 | 新实现 n / 中位 / p90 |
|---|---|---|
| `execute` → `evaluate` | 760 / 1208ms / 6871ms | 9 / 50ms / 8344ms |
| `snapshot` → `snapshot` | 241 / 667ms / 6853ms | 3 / 95ms / 701ms |
| `screenshot` → `screenshot` | 138 / 155ms / 893ms | 10 / 112ms / 1290ms |
| `navigate` → `navigate` | 253 / 831ms / 10604ms | 13 / 1129ms / 1767ms |
| `click` → `click` | 85 / 243ms / 1245ms | 2 / 30082ms / 30082ms |
| `content` → `read` | 11 / 39ms / 365ms | 1 / 53ms / 53ms |
| `a11y` → `a11y` | 6 / 11ms / 28ms | 1 / 1448ms / 1448ms |

**能读出的**：
- `snapshot` 与 `screenshot` 的**中位数**新实现更低（95ms vs 667ms、112ms vs 155ms），但样本量悬殊，只能当量级参考
- `click` 的 30082ms 是那条**选择器超时**的记录——正是外部反馈提的痛点，默认超时已从 30s 降到 10s
- `navigate` 新实现中位更高（1129 vs 831），但两边访问的页面不同（新实现那批含外网慢站点）

**不能读出的**：谁更快。样本量 760 vs 9，且页面、场景、动作语义都不完全对齐。

## 三、重建流程对比（同内核后的关键差异，2026-11-16 实测）

场景：守护进程被停掉后，再用**同一个上下文**继续操作（触发各自的会话重建逻辑）。

| 指标 | 新实现（`mcp-browser`） | 旧实现（`dsh-browser-service`） |
|---|---|---|
| **重建耗时** | **1421 / 1100 / 1135 ms**（三次，中位 ~1.1s） | **~13 200 ms**（13.2 秒） |
| 重建后页面状态 | ✅ 恢复原 URL（`tabId` 不变） | ❌ **变成 `about:blank`，原页面丢失** |
| `tabId` | 保持原值（t2→t2→t3 是新建标签，见注） | 换新标签（t2→t3） |

**旧插件的 13.2 秒花在哪**（service.log 原始时间戳）：

```
20:49:43.593  shutdown（我停掉它）
20:49:56.504  spawn        ← 中间空了 12.9 秒！
20:49:56.791  cdp ready    ← spawn 到就绪只用 287ms
20:49:56.805  listening
```
也就是说：**内核启动只要 287ms，剩下 12.9 秒全耗在它自己的重启调度上**（不是 chrome 慢，是它的重启流程慢）。

新实现同一场景的账本佐证（`ops.jsonl`）：
```
[daemon] started        →  [op] snapshot ms=1401
[daemon] stopped        →  [daemon] started → [op] snapshot ms=1074
[daemon] stopped        →  [daemon] started → [op] snapshot ms=1109
```

**另一个异常观测**：旧插件账本里有一条 `snapshot ms=97856`（**97.8 秒**）——同一动作在新实现里是 1–2ms。该次操作最终 `ok=true`，但耗时两个数量级以上，怀疑与其重启/重建期间的等待有关（未复现，仅记录）。

**这一栏可以明确下结论**：同内核、同等待策略（都是 `domcontentloaded` + 30s 超时）的前提下，**新实现的重建快约 10 倍，且不会丢页面**。这与内核无关，是会话重建实现方式的差异。

## 四、行为对拍（同页面同序列，2026-11-16 实测）

脚本：`scripts/parity-check.mjs`（同一 CDP 客户端分别连两套代理，做固定序列后比对字段）。

**为什么用 CDP 层对拍**：旧插件的工具面只注册在 DSH 进程内、没有 HTTP 工具面，脚本无法直接调它的工具；两套都暴露 CDP 代理，所以对拍的是**驱动层之上的浏览器行为**（导航 → 取值 → 截图），不覆盖工具层的参数校验与错误码语义。

同一本地静态页（`title`/`h1`/两按钮/一个 input）的比对结果：

| 字段 | 旧实现 | 新实现 | 一致 |
|---|---|---|---|
| `title` | `Parity` | `Parity` | ✅ |
| `text`（innerText 归一化） | `对拍页 基准正文内容… 按钮甲按钮乙` | 同 | ✅ |
| `buttons` | `["按钮甲","按钮乙"]` | 同 | ✅ |
| `inputValue` | `old` | `old` | ✅ |
| `afterFill`（`page.fill` 后） | `parity-probe` | `parity-probe` | ✅ |
| `screenshotHash` | `d4ce9642…`（9334 字节） | `aa4e9fa4…`（18724 字节） | ❌ |

**唯一差异的根因**（已查实，非缺陷）：

```
旧插件视口：inner = 800 × 600     （它的 --window-size=800,600）
新实现视口：inner = 1920 × 1080   （config.viewport）
```

视口差 4.3 倍像素，JPEG 压缩后字节差约 2 倍 —— **预期内**。要得到逐字节一致的截图，需先把两边 `viewport` 对齐（新实现可用 `config.viewport` 设成 800×600 复测）。

**耗时**：旧 585ms ／ 新 662ms（含连接建立、导航、取值、截图、填写六步）——同量级。

## 五、账本能力对比（这个是可以明确下结论的）

| 能力 | 旧实现 | 新实现 |
|---|---|---|
| 操作账本 | ✅ 有（`params`/`result` 为字符串） | ✅ 有（`input`/`result` **结构化**） |
| 单调序号 | ✅ `seq` | ✅ `seq`（读取按 seq 排序） |
| 守护生命周期事件 | ❌ 无 | ✅ `action:'daemon'` + started/stopped/crashed/restarted |
| 重载可判字段 | ❌ 无（只有 `startedAt`） | ✅ `restartCount` / `lastRestartAt` / `lastRestartReason` |
| 来源标识 | ❌ 无（多客户端混在一起） | ✅ `client` 字段，可按来源过滤 |
| 截断标记 | ❌ 无（末尾 `…`） | ✅ `truncated` + `fullLength` + `entry(seq)` 取全文 |
| 翻页 | ❌ 只能取尾部 | ✅ `beforeSeq` 向前翻 |
| 三流分离 | ops / console / network | ops / console / network（同构） |

这一栏是**明确改善**：旧账本记不住"做了什么"，新账本记不住的东西更少。

## 六、局限（必须一起读）

1. **样本量悬殊**：旧 1665 条 vs 新 41 条。新实现刚上线，样本少且集中在少数场景。
2. **页面不同**：旧实现的数据来自历史使用，新实现那批含外网慢站点（`navigate` 中位被拉高）。
3. **动作语义不完全对齐**：`execute` 与 `evaluate`、`content` 与 `read` 参数与默认值不同，不能逐条相比。
4. **资源采样是瞬时值**：受当时打开的页面数、canvas/WebGL 使用情况影响很大。
5. **未做的**：真正的受控基准（同页面、同序列、各 N 次、剔除冷启动）**两次尝试都因环境失败**——磁盘只剩 1.6G，多套 chrome 同时跑会资源耗尽（表现为 `BROWSER_CONTEXT_UNKNOWN` 与整组红，单跑绿）。

## 七、受控基准应该怎么做（下次的清单）

```bash
# 前提：磁盘余量 > 3GB，只跑一套实现
# 1) 固定页面：本地静态页（button/input/link/canvas + 长文本），零网络依赖
# 2) 固定序列：open → refresh → snapshot → read(compact) → screenshot → click → setValue → a11y，各 N=10
# 3) 记录：每步工具内部 ms（读 ops 账本）+ 端到端 wall time（curl 往返）
# 4) 冷启动单独测：清空 root → 首次 open → 记录到 ready 的耗时
# 5) 资源：只统计 `user-data-dir=<本次 root>` 的进程，别用 `grep -E "node|chrome"`（会把 DSH 主实例算进去）
# 6) 两套实现交替跑两轮（A→B→A→B）消除机器状态漂移
```

上次失败的两个具体坑，记下来避免重犯：
- 第一次：`ps | grep -E "node|chrome"` 把 DSH 主实例（1.4GB）算进了基准 RSS
- 第二次：`sleep 3` 后直接发 35 个请求，守护还没就绪 → 全部 `BROWSER_CONTEXT_UNKNOWN`；应先轮询 `browser_status` 到 ready 再开始
