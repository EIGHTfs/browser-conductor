# 内部接口契约（实现成员依据 / Lead 维护）

> 两个实现成员都按本文件写代码。**改本文件必须先经 Lead 同意**——它是防止两套实现分叉的唯一锚点。
> 对外契约：`docs/contract-proposal.md`；架构与阶段：`docs/redesign-proposal.md`；分工：`docs/team-roles.md`。
> 修订：2026-11-15 22:20（定死工具签名、补 3 个 page 方法、定死返回结构、错误码 17 个、帧流临时方案）。

## 0. 本次裁决（实现过程中提出的 6 个缺口）

| 缺口 | 裁决 |
|---|---|
| 规格书只存在于另一个仓库 | 已拷入 `docs/contract-proposal.md`、`docs/redesign-proposal.md`，**本项目以自己 docs 下的为准** |
| `page` 缺 a11y / challenge / input | **补进 §2.2**，core 必须实现。core 就绪前，工具层检测到方法缺失可返回 `BROWSER_INTERNAL` 并说明缺哪个方法——**不得造假数据** |
| 帧流：`screenshot?since=` 的真长轮询需要 screencast | 本阶段用「**单帧抓取 + 内容指纹**」实现，`x-frame-seq` 语义固定为「**内容版本号：内容变化才递增**」。阶段 3 换成 CDP `Page.startScreencast` 后语义不变，因此不是返工 |
| `daemon.status()` / `sessions.*` / `tabs.*` 返回形状未定 | **§2.3 定死单字段名**。禁止再做「`ctx|contextId|id` 兼容窄化」——那是联调事故的高发点 |
| 错误码缺 404 与兜底 | 定名 `BROWSER_ROUTE_NOT_FOUND`（HTTP 404）与 `BROWSER_INTERNAL`（兜底 500），共 **17 个**（见 §3） |
| 工具 `run` 第二参里含宿主 `ctx` | **主包没有宿主上下文**（它不是 DSH 插件）。签名定死 `run(args, { service, config, log })`，**不含 `ctx`**，同名歧义随之消失 |

### 0.1 第二批裁决（2026-11-15 22:45，实现完成后的 6 个新缺口）

| 缺口 | 裁决 |
|---|---|
| `daemon.status()` 缺 `maxTabs`/`downloadDir`/`captureConsole`/`captureNetwork` | **不进 status()**：status 只放运行时状态，配置类字段由新增的 `service.config().snapshot()` 提供（见 §2）。协议层 `/state` 组装时合并两者，**不得在 status 里塞 null 占位** |
| 401/403 没有对应错误码 | 定名 `BROWSER_UNAUTHORIZED`（401）与 `BROWSER_FORBIDDEN`（403） |
| 405 复用 `BROWSER_ROUTE_NOT_FOUND` | **不许复用**（语义不同）。新增 `BROWSER_METHOD_NOT_ALLOWED`（405） |
| `/mcp` 挂在根路径 | **改到 `/api/v1/mcp`**：所有对外端点统一版本前缀，根路径不再有第二套 |
| `page.screenshot` 缺 `quality` 等取帧参数 | **补进 §2.3**：`quality` / `maxWidth` / `maxHeight` / `fullPage` / `format` / `savePath`，与 HTTP query 一一对应 |
| `createService({ config: {} })` 顶掉默认解析 | 语义定死：**`config` 省略或为空对象 ⇒ 能力层自行解析**（`config` 有键才视为覆盖）。实现由 core 负责，调用方（bin、协议壳）不需要先 resolveConfig |
| **内核探测模块的归属** | 抽到 **`lib/shared/detect-browser-kernel.mjs`**（见 §4），`lib/core/daemon/kernel.mjs` 不再保留同名实现 |

## 1. 分层与调用链（硬约束）

```
lib/tools/<name>/run(args, { service, config, log })   ← 工具薄壳：参数校验 + 调 service
        ↓ 只允许调 service 门面
service.<domain>.<op>(...)                             ← lib/core/*：能力层
        ↓
driver                                                 ← lib/core/driver/*：唯一能 import playwright 的地方
```

- `lib/mcp/*`、`lib/http/*`：只做协议适配与结果包装；不得碰 driver、不得自己实现重试/超时。
- `lib/tools/*`：不得 import driver，只能拿 `service`。
- 除 `lib/core/driver/` 外，任何文件不得 import `playwright*`。

## 2. service 门面（`lib/core/index.js`）

```js
export async function createService({ config, log })   // 幂等：重复调用返回同一实例
```

**`log` 的形状（定死）**：是**函数**，签名 `log(message: string, level?: 'info' | 'warn' | 'error')`，默认 `info`。

- 不接受对象形态（`{ info, warn }`）——两种形态并存就是下一个分叉源；
- 调用方（bin、协议壳、测试）一律传函数；不想打日志就传 `() => {}`；
- 借用 `log?.('msg')` 的可选调用也要保持函数语义（不要改成 `log?.info?.('msg')`）。

```js
{
  daemon:  { ensure(), status(), stop() },
  sessions:{ open({ viewport? }), close(ctxId), list(), get(ctxId) },
  tabs:    { list(ctxId), open(ctxId), switch(ctxId, tabId), close(ctxId, tabId), reset(ctxId) },
  page:    { navigate, snapshot, a11y, read, click, type, setValue, selectOption, eval, wait, challenge, input, screenshot, download, setViewport },
  observe: { append(kind, entry), read(kind, { lines, beforeSeq, ctx, client }), entry(kind, seq), step(entry), clear(kind, { keep }) },
  history: { list(ctxId, { limit }) },   // → Array<ops entry>，按 seq 升序；数据来自 ops 按 ctx 过滤，**不另建存储**
  auth:    { exportCookies(ctxId, { path }), importCookies({ path, ctxId, url }) },
  config:  { snapshot() },          // 生效配置的只读快照（见 §2.3），协议层 /state 用它补配置类字段
  close()
}
```

方法名**不得擅自增删**；需要新方法先找 Lead 加进本文件。

### 2.1 id 语义

| id | 形态 | 生存期 |
|---|---|---|
| ctxId | `c1`、`c2`（**进程内自增标签，不是全局唯一**） | 一个隔离 BrowserContext；`close` 后 cookie 一起丢 |
| tabId | `t1`、`t2`（ctx 内自增） | 标签页；关掉最后一个自动补空白页（永不出现 0 标签状态） |

省略 ctxId 用「最近活跃上下文」；省略 tabId 用该 ctx 的**活动标签**。解析集中在 service 内，工具层不重复实现。

**⚠️ ctxId 是进程内标签，不是全局唯一** —— 两个独立进程（如两个 stdio 壳）**各自都会从 `c1` 开始自增**，但它们指向**不同的底层 BrowserContext**（隔离性靠 BrowserContext 保证，不靠 id 唯一性）。

由此推出两条实践边界：
- **不能跨进程比较 ctxId**（`c1` 在两个壳里是两回事）
- 真正会「串上下文」的只有**同一进程内的多个客户端**——它们共用一份会话表，省略 ctxId 时的「最近活跃」会漂到别人那里
- 因此 MCP 壳给了每个客户端一个**钉住的隐式默认 ctx**（见 `lib/mcp/client-session.mjs`）：显式 ctx 永远优先；`status(state)` 用 `defaultCtx` 暴露它是哪个；返回值始终回填实际生效的 ctx

若将来需要跨进程比较 id，得把 id 生成搬到共享源（如 `<clientId>:c1`）——代价是老日志里 `c1` 的语义变化，暂不做。

### 2.2 page 方法（13 个，签名统一 `page.<op>(ctxRef, params)`）

`ctxRef = { ctx?: string, tab?: string }`；`params` 与对外工具参数**同名同义**（见 contract-proposal 第 2 节），service 不再发明第二套字段名。

| 方法 | 用途 | 备注 |
|---|---|---|
| `navigate(ctxRef, { action: 'goto'\|'back'\|'forward'\|'refresh'\|'scroll', ... })` | 导航与视口移动，按 `action` 分派 | 取代原先设想的 `goto` 单一入口；`back/forward/refresh/scroll` 都由它承载 |
| `snapshot` | 可交互元素 + 坐标 | |
| `a11y` | 无障碍树 | **本次新增** |
| `read` | content / markdown / extract / value | `mode` 分派 |
| `click` / `type` / `setValue` | 指针、键盘、表单 | |
| `evaluate` | 页面内求值（CDP `Runtime.evaluate`，不用 JS eval） | 方法名用 `evaluate` 而非 `eval`：既是更准确的名字，也避免安全规则把「对象上的方法简写」误判成危险函数调用 |
| `wait` | 条件等待 | |
| `challenge` | 人机校验检测 | **本次新增** |
| `input` | 原始输入转发（down/up/move/wheel/text/key） | **本次新增**，供 HTTP `.../input` 路由；内部等价 CDP `Input.dispatch*` |
| `screenshot` | 单帧截图 | 见 §2.3 返回形状 |
| `setViewport(ctxRef, { width, height })` | 改分辨率并写回共享配置（新上下文沿用） | 夹取宽 320–1920 / 高 240–1200，低于 640×360 兜底；**上下界越界都标 `clamped: true`**；常量集中在 `lib/core/session/viewport.mjs` |
| `selectOption` | `<select>` 选项选择（`value` / `label`，value 优先） | 匹配不到带 `context.availableOptions`；多选返回数组 |
| `recoverWedgedPage(ctxRef)` | 页面线程被占死时重建标签页 | 见下方「卡死恢复的两条实现约束」 |

**卡死恢复的两条实现约束（实测换来的）**：

1. **判断与外层等待都必须有 deadline** —— 页面被占死后 `page.context().newCDPSession(page)` 会**无限挂住**，而它发生在「能力层自己掐表」之前，内部 `timeoutMs` 根本收不到。不加外层 deadline，恢复路径本身会被挂死（实测进程挂死 >120s，`recoverWedgedPage` 永远不会被触发）。所以：`pageResponsive` 外层 1.5s、`recoverWedgedPage` 关闭旧标签 3s 上限、`evaluateOp` 整链路 `timeoutMs + 2000` 外层兜底。
2. **重建后不承诺「标签总数立刻回到 1」** —— 被占死的 renderer 由浏览器自行回收，重建瞬间可能短暂看到两个标签。断言应写「新标签接管为活动页 + 旧标签不再是活动页」，**不要**断言总数；也不要在记账里假装它已关闭（那是自欺）。

**如何造出真死页面**（探针 `scripts/probe-wedged-page.mjs` 实测）：直接在 `Runtime.evaluate` 里跑 `while(true)` **不行**（响应会被该任务挡住，evaluate 永远不返回）；必须**先让 evaluate 返回，再延迟启动死循环**（`setTimeout(() => { while(true){} }, 2000)`，delay ≥ 500ms 让响应先冲刷回来）。
| `download` | 下载并落盘 | 只能写进配置的下载目录 |

### 2.3 返回结构（定死，单字段名，不做兼容窄化）

```js
daemon.status() → {
  running: boolean,
  pid: number | null,            // 守护进程 pid
  browserPid: number | null,     // 内核 pid
  port: number | null,           // 对外代理端口（HTTP 面与 MCP --http 都走它）
  internalPort: number | null,   // 内核监听端口；只保证「绑定回环」，不承诺同机不可直连（见 §4.1）
  token: string | null,          // ★ 字段名固定为 token；HTTP 面用它校验 Bearer
  kernel: string, kernelKind: 'wrapper' | 'chrome',
  browserVersion: string | null,
  startedAt: string | null,      // ISO 时间
  idleMs: number,
  connections: number,           // 代理上的活跃连接数（空闲回收判据）
  restartCount: number,          // 累计重启次数（**落盘累积**，跨进程不归零）
  lastRestartAt: string | null,  // 最近一次**停止**的时间（不是下次 start）
  lastRestartReason: string | null // 取值见下方枚举
}

**`lastRestartReason` 枚举（5 个，定死）**：

| 值 | 含义 |
|---|---|
| `idle-timeout` | 空闲回收 |
| `manual-stop` | 手动停止（含收到 SIGTERM 等信号） |
| `startup-failed` | 启动失败 |
| `crash-loop` | 崩溃重启预算耗尽（连续崩溃，不再自动拉起） |
| `crash-restart#N` | 第 N 次崩溃重启（内核异常退出后自动拉起） |

**落盘**：`<运行根目录>/daemon-restarts.json`，结构 `{ restartCount, lastRestartAt, lastRestartReason }`，权限 0600，写入用「读-改-写 + 临时文件 rename」原子替换；文件缺失/损坏/字段非法 → 从 0 基线返回，**不抛错**。
为什么不放内存：这三个字段的存在意义就是**跨重启累积**，只存内存等于「重启计数一重启就归零」——实测踩过（3 次重启仍报 0）。

sessions.open({ viewport? }) → { ctx: 'c1' }
sessions.list()              → [{ ctx: 'c1', tabs: 2, active: 't1' }]
sessions.get(ctxId)          → { ctx, tabs: [...], active } | null

tabs.open(ctxId)             → { ctx, tab: 't2' }
tabs.list(ctxId)             → [{ tab: 't1', url, title, active: true }]

page.screenshot(ctxRef, { savePath?, format?, fullPage?, quality?, maxWidth?, maxHeight? }) → {
  format: 'png' | 'jpeg', mimeType: string, width: number, height: number,
  data?: string,   // base64，仅在未给 savePath 时给
  path?: string,   // 仅在给了 savePath 时给
  bytes?: number
}

// 生效配置的只读快照：与 daemon.status() 分开放，避免"运行时状态"与"配置"互相污染
service.config().snapshot() → {
  root: string, port: number, idleMs: number, maxTabs: number,
  downloadDir: string,          // 协议层对外只回 basename
  captureConsole: boolean, captureNetwork: boolean,
  viewport: { width: number, height: number }
}

page.read(ctxRef, { mode: 'extract', fields }) → { items: Array<Record<string, string | null>> }

// 登录态：导出含 origin 级 localStorage（只收真实访问过的 origin；单 origin 200 条/64KB 上限）
auth.exportCookies(ctxId, { path })      → { count, path, origins: number, truncated: boolean }
auth.importCookies({ path, ctxId, url }) → { count, ctx, origins: number, skipped: string[] }
```

## 3. 错误形状与错误码（17 个）

```js
{ ok: false, error: { code: 'BROWSER_XXX', message: '人话原因', hint?: '下一步建议' } }
```

- 能力层抛 `BrowserError`（带 `code`）；工具层与协议层收敛成上面这个对象，**都不得向上抛异常**。
- 错误信息**不得出现绝对路径**（内部路径只进日志）。
- 错误码清单（与 `contract-proposal.md` §1.2 必须逐字一致，共 **20 个**）：`BROWSER_DAEMON_DOWN`、`BROWSER_CONTEXT_UNKNOWN`、`BROWSER_TAB_UNKNOWN`、`BROWSER_TAB_LIMIT`、`BROWSER_TARGET_INVALID`、`BROWSER_TARGET_NOT_FOUND`、`BROWSER_NAV_BLOCKED`、`BROWSER_NAV_FAILED`、`BROWSER_TIMEOUT`、`BROWSER_PAGE_WEDGED`、`BROWSER_EVAL_FAILED`、`BROWSER_SAVE_BLOCKED`、`BROWSER_SCREENSHOT_FAILED`、`BROWSER_DOWNLOAD_FAILED`、`BROWSER_CHALLENGE_BLOCKED`、`BROWSER_ROUTE_NOT_FOUND`（404）、`BROWSER_INTERNAL`（兜底 500）、**`BROWSER_UNAUTHORIZED`**（401）、**`BROWSER_FORBIDDEN`**（403）、**`BROWSER_METHOD_NOT_ALLOWED`**（405）。

## 4. 内核探测（独立自包含模块，零写死）

放在 **`lib/shared/detect-browser-kernel.mjs`**，理由：它只依赖 `node:fs` / `node:path`，**拷到任何 Node 项目都能跑**——正合 `lib/shared/` 的判据（复制级复用）。

```js
// lib/shared/detect-browser-kernel.mjs
export const PATH_KERNEL_NAMES   // PATH 扫描用的 6 个常见名
export function detectKernels(env, exists, configFile)  // → [{ kind: 'wrapper'|'chrome', path, source }]
export function assertExecutable(path)                  // 存在 → 是文件 → X_OK，否则抛人话错误
```

**自包含约束**（会被验收检查）：该文件**不得 import 本项目任何模块**，只允许 `node:` 内置。`KERNEL_HINT` 这类提示文案也留在它内部（或由调用方传入），不要反向依赖 `lib/core/config.mjs`。

顺序固定：`env(MCP_BROWSER_CHROME / MCP_BROWSER_WRAPPER)` → 配置文件 `kernel`/`wrapper` → **从 `process.execPath` 推导安装根**（`<install>/bin/node` ⇒ 找 `<install>/.browser/chrome-headless-shell`）→ `PATH` 扫描 → 为空则报错并给安装建议。

- **禁止写死任何用户目录**（旧实现写死过 `/home/node/DSH/.browser/…`，属缺陷）。
- `lib/core/config.mjs` 只负责**调用**它（`import { detectKernels, assertExecutable } from '../shared/detect-browser-kernel.mjs'`），`lib/core/daemon/kernel.mjs` 不再保留同名实现——**同一事实只许一处表达**。

### 4.1 内网隔离的不变量（定死，避免反复讨论）

不变量只有两条：**① 内核只绑 `127.0.0.1`；② 对外只暴露带 Bearer 的代理**。**不承诺「内部端口不可直连」**——内核 CDP 本身监听回环端口、且不带 token，同机进程可直连（旧实现同样如此）。要更强隔离（unix socket / 防火墙），属独立课题，不在本阶段。

### 4.2 本机运行内核需要的两个环境变量（实测）

本机没有系统级 chromium 依赖，用 `/VirtualDSM/DeepSeekHarness` 下现成的一套即可，**不需要装系统库**：

```bash
export MCP_BROWSER_CHROME="<…>/pwviewer/browsers/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell"
export LD_LIBRARY_PATH="<…>/pwviewer/lib/usr/lib/x86_64-linux-gnu"     # 缺 libatk-1.0.so.0 等
export FONTCONFIG_FILE="<…>/fonts/fonts.conf"                          # 缺它内核会 FATAL(SIGTRAP) 崩
```

**三个坑**：① 缺 `LD_LIBRARY_PATH` → `error while loading shared libraries`；② 缺 `FONTCONFIG_FILE` → 启动能过、一渲染就 `FATAL: SkFontMgr_FontConfigInterface Not implemented` 然后内核崩、上下文立刻失效（表现为「open 成功但下一步就 has been closed」）；③ 有些挂载是 **noexec**（`/tmp` 常是），内核放上去 spawn 不了。

### 4.3 可执行目录的探测（零硬编码候选）

noexec 的存在意味着「探测可执行目录」是真实需求，但**不能靠写死 `/var/tmp`、`/dev/shm` 之类的候选名单**去猜——换台机器名单就错，且它把别人的目录布局固化进了代码。

正确做法（三段，且**每段都要实测**）：

1. **显式入口**：`MCP_BROWSER_TEST_EXEC_DIR`（唯一的显式指定通道）。
2. **从系统信息推导**（不是名单）：`dirname(process.execPath)`（node 所在目录必然可执行）、`os.tmpdir()`、`os.homedir()`。
3. **实测判定**：对每个目录「写一个极小的探测文件 → 置可执行位 → `spawn` 跑一次」，跑通才算候选可用；跑不通就换下一个，全失败则如实报错并提示用环境变量指定。

同理，测试里需要「绝对路径」做 fixture 时，用 `mkdtemp()` 拿真实临时目录拼接，**不要写死 `/srv/...` 这类假路径**；断言「不泄漏绝对路径」时也比对该临时目录前缀。

## 5. 观测日志（性能要求）

- 写入：`observe.append(kind, entry)`；三流 `ops` / `console` / `network`；目录创建与大小走模块级缓存（每条都 mkdir/stat 属缺陷）。
- **ops 条目必须结构化**：`{ seq, at, action, ms, ok, ctx, tab, client, input, result, truncated?, fullLength? }`。
  - `seq` 单调递增，是排序与翻页的唯一依据（`at` 并发写入可能乱序，实测观察到过）
  - `tab` 填**实际生效的活动标签**，不是入参回显
  - `result` **不允许只有键名列表**（实测踩过：`setValue` 记成 `"method,value,tag,type"`、`click` 记成 `"clicked,by,x,y"`，值与坐标全丢，事后无法复现操作）
  - 守护生命周期用 `action: 'daemon'` + `{ event: started|stopped|crashed|restarted, pid, reason }`
- 读取：`observe.read(kind, { lines, beforeSeq, ctx, client })` **tail 语义**（最新 N 条）+ `beforeSeq` 向前翻页 + `ctx`/`client` 过滤（可组合）；`total` 用「dev+ino+size+行数」增量计数；半行容错；按 `seq` 升序稳定排序。
- **`observe.entry(kind, seq)`**：按序号取单条**完整内容**，用于绕过列表级截断（`truncated`/`fullLength` 只标出"截过"，要看全文走这条）；工具层 `browser_observe{action:'entry', seq}` 直接调它，不需要 import observe 模块。
- 截断分两级：**读取级**（单串 >160 字、数组 >10 项 → `truncated: true` + `fullLength`）与**落盘级**（单条 >16KB 按字段裁剪 → `storedCapped: true`）。前者可被 `entry()` 绕过，后者不可——落盘时就已裁掉了。
- **`lines` 必须夹取到 `MAX_READ_LINES = 200`**：不夹取等于允许「一次把整份 4MB 日志拉进内存」，与尾部窗口设计直接相悖（这是实现阶段抓到的真缺陷，已修）。
- 上限：ops/console 各 1MB、network 2MB；超限保留尾部一半。

## 6. 帧（本阶段临时实现，写清意图）

- `screenshot` 是**单帧**：每次调用抓一张。
- HTTP `.../screenshot?since=N` 用「抓单帧 → 算内容指纹 → 指纹变化才递增 `seq` → `seq > since` 才回 200，否则回 204」实现。
- **语义已在契约里固定为「内容版本号」**，所以阶段 3 换成 `Page.startScreencast` 的真帧流时，调用方与响应头都不用改。
- 真帧流能力（`page.frame` 之类）**现在不加**，避免两套实现并存。

## 7. 测试口径（验收就按这个判）

| 层 | 允许的依赖 | 判据 |
|---|---|---|
| L1 纯逻辑 | 无浏览器 | `test/unit/*` |
| L2 契约 | 起守护进程（临时 root + 端口），不点页面 | `daemon.spec` / `http.spec` / `mcp.spec` 里能脱浏览器的条目 |
| L3 渲染/事件 | 真浏览器 | 只有像素、事件链路、截图 |

**跑法（重要）**：

```bash
npm test          # 默认并行（无内核时最快，全是 L1）
npm run test:l3   # --test-concurrency=1，带内核跑 L3 时必须用这个
```

**为什么 L3 必须串行**：`node --test` 默认并行 4 个测试文件，每个文件里的 L3 用例都会起真 chrome ⇒ 4+ 个 chrome 同时跑会互相抢资源，表现为「不同用例轮着红、单独跑都过」。这是**测试资源竞争，不是产品缺陷**；串行一遍过。无内核时并行没问题（不启 chrome）。

**成员并行改动期间的判读口径**：多人同时改 `core` 时跑全量可能撞到**半改状态**（例：`core/index.js` 已按新形状调 `sessions.activeWhere`，但进程加载的是旧形状）。判断标准是**同一断言单独重跑是否稳定**，不是一次全量的红绿——撞半改的特征是「隔一分钟重跑即绿」。遇到这类要等对方落盘，不要据此改自己的代码。

**规格即验收清单**：`test/spec/*.spec.mjs` 的 `test.todo` 是实现目标；**不得删 todo、不得放宽断言**，改断言要说明理由并经 Lead 同意。

## 8. 交付纪律

- 只改自己写作用域内的文件；跨域需求报 Lead，不直接改对方文件。
- 提交信息只写「做了什么 + 验证到什么」。
- 跑通自测再报完成：`npm test`、`node --check`、自己那部分的 L2 断言。
