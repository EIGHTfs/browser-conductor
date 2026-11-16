# 竞争分析：与官方 chrome-devtools-mcp 的实测对比

> 实测日期：2026-11-17。目的：用真实使用数据决定本项目的开发方向与价值定位。
> 对比对象：[chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp)（Google Chrome DevTools 团队官方，npm `chrome-devtools-mcp@1.13.0`）。

## 一、结论摘要（先看这个）

| 结论 | 依据 |
|---|---|
| **能力面我们差 4.7 倍** | 官方 33 工具 vs 我们 7 工具；性能 trace、堆快照、网络 mock、Lighthouse、PWA/扩展我们完全没有 |
| **官方在我们这类环境开箱用不了** | 它要求系统安装 Chrome（`/opt/google/chrome/chrome`）；我们用用户态 chrome-headless-shell，必须 `--executablePath`；指定后又因缺 `LD_LIBRARY_PATH` 起不来；最终只能靠 `--browserUrl` 连我们已起的 chrome |
| **我们的返回值明显更省 token** | 快照：官方 5285 字 vs 我们 85 字（差 62 倍）；控制台：1033 vs 62；网络：603 vs 62 |
| **我们的参数更省心** | 官方所有工具**强制 `pageId`**（必填），首次调用必错；我们 `ctx`/`tab` 可选（有隐式默认） |
| **我们有一个真缺陷** | 按文本定位点击失败（`BROWSER_TARGET_NOT_FOUND`），同一按钮用坐标点击成功 |
| **不该正面竞争** | 官方是 Google 官方、66 个版本、高度活跃；补齐性能/内存/网络 mock 不可能赢 |

**方向建议**：不与官方竞争「浏览器能力面」，转向「**AI 浏览器操作的管控层**」——多客户端共享、租户隔离、操作审计、非标准环境部署。

## 二、测试条件（公平性）

| 项 | 设置 |
|---|---|
| 目标页 | `http://127.0.0.1:8804/`（真实复杂页面：canvas + 双侧栏 + 面板 + 47 个可交互元素） |
| 内核 | **同一个** chrome-headless-shell（官方经 `--browserUrl` 连我们已起的 chrome 实例） |
| 环境 | 同一台机器、同一时段、用户态库 `LD_LIBRARY_PATH` 相同 |
| 官方启动 | `--browserUrl http://127.0.0.1:9300`（连我们的 CDP 内部端口） |
| 我方启动 | `node bin/mcp-browser.mjs --http --port 4399`（独立 root，全套走 HTTP 面） |
| 计时口径 | 客户端发起 → 收到响应的墙钟时间（含协议往返） |

**测试项不完全对应**：官方侧按它的工具语义测 17 项，我方按我们的工具语义测 21 项。字符数只作量级参考，不作精确比值。

## 三、能力面对比（工具清单）

| 类别 | 官方（33） | 我们（7 工具 / 10 action） |
|---|---|---|
| 页面/标签 | `list_pages` `new_page` `close_page` `select_page` `navigate_page` `resize_page` `wait_for` | `conductor{open,navigate,wait,tabs}` |
| 交互 | `click` `fill` `fill_form` `hover` `drag` `press_key` `upload_file` `handle_dialog` | `conductor{click,type,set_value}` |
| 观测 | `take_snapshot` `take_screenshot` `screencast_start/stop` `get_css_styles` `evaluate_script` | `snapshot` `a11y` `read` `conductor{eval,screenshot}` |
| 控制台/网络 | `list_console_messages` `get_console_message` `list_network_requests` `get_network_request` | `observe{logs}` |
| **性能** | `performance_start_trace` `performance_stop_trace` `performance_analyze_insight` | ❌ 无 |
| **内存** | `take_heapsnapshot` `set_logpoints` | ❌ 无 |
| **审计/设备/扩展** | `lighthouse_audit` `emulate` `install_pwa` `install_extension` 等 | 仅 `setViewport` |
| **能力独占** | — | `observe{history,replay}`、`auth{export,import}`、`status{restartCount,defaultCtx}`、多上下文隔离 |

## 四、实测数据

### 官方（17 项，成功 13）

| 项 | 耗时 | 返回字符 | 结果 |
|---|---|---|---|
| 列页面 | 148ms | 108 | ✓ 能看到我们的 `isolatedContext=isolated-context-1` |
| 导航 | 3021ms | 158 | ✓ |
| 等待文本 | 32ms | 113 | ✗ 参数格式（`text` 要数组） |
| **快照** | **82ms** | **5285** | ✓ a11y 树，含 uid/role/description/expandable/expanded/pressed |
| 截图 | 159ms | 49 | ✓ 1 张图 |
| 取 CSS 样式 | 6ms | 152 | ✗ 参数（要 `uid` 不是 `selector`） |
| 执行 JS | 221ms | 76 | ✓ |
| 点击（uid） | 380ms | 35 | ✓ |
| 填表 | — | — | ✗ 未从快照解析出输入框 uid |
| 按键 | 218ms | 32 | ✓ |
| 悬停 | 282ms | 37 | ✓ |
| 改分辨率 | 18ms | 108 | ✓ |
| 设备模拟 | 2ms | 86 | ✗ 参数（`device` 键不被识别） |
| 控制台消息 | 8ms | 1033 | ✓ |
| 网络请求列表 | 14ms | 603 | ✓ |
| **性能 trace 开始** | **14967ms** | **8274** | ✓（我们没有这个能力） |
| 性能 trace 结束 | 3ms | 53 | ✓ |

汇总：成功 13/17，总返回 **16202 字**，平均耗时（成功项）1502ms。
**4 个失败全是参数格式错误**（schema 严格），不是功能缺陷——但说明首次使用成本高。

### 我方（21 项，成功 20）

| 项 | 耗时 | 返回字符 | 结果 |
|---|---|---|---|
| GET /state | 138ms | 378 | ✓ |
| GET /health | 7ms | 11 | ✓ |
| POST /contexts | 2830ms | 22 | ✓（含冷启动守护 + chrome） |
| GET .../tabs | 35ms | 88 | ✓ |
| **conductor: open（含元素摘要）** | **3619ms** | **3979** | ✓ 一次拿 47 元素 + 200 字文本预览 |
| **snapshot** | **58ms** | **85** | ✓ |
| a11y（json） | 57ms | 61 | ✓ |
| a11y（line 紧凑） | 55ms | 61 | ✓ |
| read（markdown） | 98ms | 53 | ✓ |
| read（extract 列表） | 55ms | 33 | ✓ 声明式提取，不写 JS |
| 截图 | 96ms | 22 | ✓ |
| **点击（文本定位）** | 63ms | 0 | ✗ **`BROWSER_TARGET_NOT_FOUND`** |
| 填表（set_value） | 309ms | 236 | ✓ |
| 执行 JS | 63ms | 184 | ✓ |
| 等待 | 12ms | 186 | ✓ |
| 坐标点击（HTTP input） | 18ms | 31 | ✓ |
| 改分辨率 | 61ms | 192 | ✓ |
| observe ops | 6ms | 2694 | ✓ |
| observe console | 3ms | 62 | ✓ |
| observe network | 2ms | 62 | ✓ |
| observe history | 4ms | 2617 | ✓ |

汇总：成功 20/21，总返回 **11057 字**，平均耗时（成功项）**376ms**。

## 五、体验差异（实测踩出来的，不是清单）

### 1. 部署依赖：这是我们的**真实优势**

| 步骤 | 官方 | 我们 |
|---|---|---|
| 找 Chrome | `Could not find Google Chrome executable for channel 'stable' at /opt/google/chrome/chrome` | 自动探测（环境变量 → 配置 → 从 node 位置推导 → PATH） |
| 指定内核 | 需 `--executablePath` | 自动 |
| 用户态库 | 缺 `LD_LIBRARY_PATH` → chrome 起不来（`Target closed`） | 内置注入（我们的 wrapper/launch 负责） |
| 字体 | 无处理（中文页面方块） | 内置 `FONTCONFIG_FILE` |
| 结果 | **三个问题逐个修才能跑起来** | 开箱即用 |

**结论**：在「非标准 Chrome 环境」（用户态内核、缺系统库、无 root）里，官方包开箱不可用，我们开箱可用。这是**最实的一条差异化**。

### 2. 参数心智负担：我们更省心

| 项 | 官方 | 我们 |
|---|---|---|
| 页面标识 | **所有工具强制 `pageId`**（必填）。首次调用必报 `pageId: expected number, received undefined` | `ctx`/`tab` 可选，有隐式默认（`defaultCtx`） |
| 元素定位 | 用 `uid`（从 `take_snapshot` 的 `uid=1_7` 里取） | `target{by:css|text|xpath}` 或坐标 |
| 首次使用成本 | 必须先 `list_pages`/`new_page` 拿 id | 直接调即可 |

### 3. 返回信息量 vs token 成本：核心矛盾

| 操作 | 官方 | 我们 | 倍数 |
|---|---|---|---|
| 页面快照 | 5285 字 | 85 字 | 62× |
| 控制台 | 1033 字 | 62 字 | 17× |
| 网络 | 603 字 | 62 字 | 10× |
| open 带摘要 | （需 2 次调用） | 3979 字（含 47 元素） | — |

**这不是谁强**：官方给全（适合人看、精细调试），我们给够（适合 AI 省上下文）。**同一个矛盾的两端**。

### 4. 兼容性：官方在我们内核上有问题

`new_page` 在我们起的 chrome 上 **超时 10s**（`Navigation timeout of 10000 ms exceeded`）。同一 chrome 用 `--browserUrl` 连能正常 `list_pages`/`take_snapshot`/`take_screenshot`，但新建页失败。

推测与 headless-shell 的参数差异有关（未深究）。

## 六、发现的真缺陷（必须修）

**按文本定位点击失败**：

```
conductor{steps:[{action:'click', target:{by:'text', value:'模型库（显示/隐藏左栏）'}}]}
→ BROWSER_TARGET_NOT_FOUND 「按文本定位不到元素」

同一按钮用坐标点击（POST input x=1694,y=24）→ 成功（18ms）
官方 take_snapshot 能正确读出 `uid=1_7 button "模型库（显示/隐藏左栏）"`
```

**说明**：元素确实存在（官方 a11y 与我们的坐标点击都证明），是我们的**文本匹配逻辑**有问题。可能原因（待查）：

1. 文本含全角括号，匹配时被规范化掉
2. 该按钮的可见文本由多个子节点组成，`textContent` 与预期不一致
3. 文本匹配只在「叶子节点」上做，而这个按钮有嵌套结构

→ 这是**能力缺陷**，与本次对比无关但被本次对比发现，优先级最高。

## 七、价值定位（结论）

| 场景 | 该用谁 | 理由 |
|---|---|---|
| 精细调试：网络瀑布、性能 trace、内存泄漏、Lighthouse | **官方** | 我们完全没有这些能力 |
| 部署在非标准环境（用户态 chrome、缺库、无 root） | **我们** | 官方开箱起不来（实测三个障碍） |
| 多 AI 客户端共享一个浏览器 + 要审计 | **我们** | 官方是 stdio（一进程一浏览器）；无操作账本 |
| AI 日常操作（省 token） | **我们** | 快照 85 字 vs 5285 字 |
| 需要 `pageId` 精确控制多页面 | **官方** | 它的显式模型更严谨 |
| 标准桌面 Chrome 上的深度调试 | **官方** | 官方设计目标就是这个 |

## 八、开发方向建议

### 不做（明确放弃）

| 方向 | 理由 |
|---|---|
| 补齐性能 trace / 堆快照 / 网络 mock | 官方 33 工具、Google 官方维护、66 个版本；补不可能赢 |
| 与官方争「浏览器能力面」 | 起点差 4.7 倍，且它在快速演进 |
| 自建 UI 去对标 DevTools 面板 | DevTools 免费且更好 |

### 要做（差异化方向，按优先级）

| # | 方向 | 为什么有市场 | 需要做什么 |
|---|---|---|---|
| **1** | **非标准环境部署能力** | 实测官方三步障碍；容器/精简系统/无 root 场景普遍 | 保持并强化：内核自动探测、用户态库注入、字体处理；把这些写成卖点 |
| **2** | **多客户端共享 + 租户隔离** | 官方 stdio 一进程一浏览器；我们有单例守护 + 每客户端默认 ctx | 补完 `task-14`（隐式 ctx）+ HTTP 面 per-client 隔离 |
| **3** | **操作审计 / 可回放** | 官方无账本；我们有 ops + history + replay | 强化：`replay` 补更多动作、账本可导出、按会话/时间检索 |
| **4** | **AI 友好的精简返回** | 62 倍 token 差异是真实成本 | 保持；把 `a11y format:line`、`read compact`、`brief` 这类省 token 的设计当卖点 |
| **5** | **安全边界** | 官方连 CDP 无鉴权概念 | 保持 Bearer + 回环 + 非回环 403；补 HTTP per-client 鉴权 |

### 立即要做（本次实测发现的）

1. **修「按文本定位」缺陷**（P0，真 bug）
2. **task-20~23（通用 UI）冻结**：既然 UI 的价值定位需要重想（见 `docs/ui-design-notes.md`），先不投入
3. **把「非标准环境部署」写进 README 第一屏**：这是最实的差异化，现在埋在第 54 行

## 九、官方没有 UI —— 这才是可争的方向（2026-11-17 决策）

实测确认：`chrome-devtools-mcp` **33 个工具，零界面**。它的使用方式是「AI 调用，人看不到」。

| 事实 | 含义 |
|---|---|
| 官方只有 MCP 工具，没有客户端 UI | 「**通用远程浏览器 UI**」是它覆盖不到的空白 |
| DevTools 面板是**本地**的（且要人开窗口） | 「手机/远程/多实例看到一个浏览器」它做不到 |
| 官方工具强制 `pageId`、无上下文隔离概念 | 「多客户端共享 + 租户隔离」它没有 |

### 架构决策：方向反转

| 原设想（已废弃） | 现方向（2026-11-17 定） |
|---|---|
| UI 作为本项目的附属界面，**客户端适配我们的 MCP** | **UI 作为独立通用项目**；将来**我们的 MCP 适配 UI 客户端** |
| UI 消费我方 `/api/v1/*` | UI 定义自己的协议；我们实现它的后端要求（也可通过标准 CDP 兼容） |

**为什么反转**：附属界面永远是附庸（价值上限 = 本包的 UI）；独立通用 UI 才有自己的受众（`browser-conductor` 只是它支持的**后端之一**）。

### 本项目因此冻结的部分

- `task-19` ~ `task-23`（通用 UI 的 5 个阶段任务）**全部冻结**，不在本仓库推进
- `docs/ui-design-notes.md` 与 `docs/client-protocol.md` **保留**（作为独立项目的设计输入与协议参考）
- 本包只保留「能被 UI 消费的后端能力」：HTTP 面、帧长轮询、输入转发、多上下文、操作账本

### 对我们的要求（将来适配 UI 时要做的）

1. 协议**可被 UI 定义方裁剪**：UI 需要什么接口，我们补什么，而不是让 UI 迁就现有路由
2. 保持**标准兼容性**：UI 若走 CDP，我们的守护要能对外提供标准 CDP 端点（现在 CDP 只在回环内部）
3. **帧与输入**是最小公约数：任何远程浏览器 UI 都只需要「看到画面 + 发操作」，这两条必须最稳

## 十、复现方法

```bash
# 官方（需先下载包；连我们已起的 chrome）
PROBE_ARGS="--browserUrl http://127.0.0.1:9300" node /tmp/cdt-full.mjs <chrome-devtools-mcp bin>

# 我方（HTTP 面独立实例）
MCP_BROWSER_ROOT=/tmp/x node bin/mcp-browser.mjs --http --port 4399 --token t
MCPB_STATE=/tmp/x/service.json node /tmp/mcpb-full.mjs http://127.0.0.1:4399 t
```

（探针脚本是一次性的，未入库；如需长期复跑应整理进 `test/` 或 `scripts/`。）
