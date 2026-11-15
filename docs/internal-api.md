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

```js
{
  daemon:  { ensure(), status(), stop() },
  sessions:{ open({ viewport? }), close(ctxId), list(), get(ctxId) },
  tabs:    { list(ctxId), open(ctxId), switch(ctxId, tabId), close(ctxId, tabId), reset(ctxId) },
  page:    { navigate, snapshot, a11y, read, click, type, setValue, eval, wait, challenge, input, screenshot, download },
  observe: { append(kind, entry), read(kind, { lines }), clear(kind, { keep }) },
  auth:    { exportCookies(ctxId, { path }), importCookies({ path, ctxId, url }) },
  close()
}
```

方法名**不得擅自增删**；需要新方法先找 Lead 加进本文件。

### 2.1 id 语义

| id | 形态 | 生存期 |
|---|---|---|
| ctxId | `c1`、`c2`（进程内自增） | 一个隔离 BrowserContext；`close` 后 cookie 一起丢 |
| tabId | `t1`、`t2`（ctx 内自增） | 标签页；关掉最后一个自动补空白页（永不出现 0 标签状态） |

省略 ctxId 用「最近活跃上下文」；省略 tabId 用该 ctx 的**活动标签**。解析集中在 service 内，工具层不重复实现。

### 2.2 page 方法（13 个，签名统一 `page.<op>(ctxRef, params)`）

`ctxRef = { ctx?: string, tab?: string }`；`params` 与对外工具参数**同名同义**（见 contract-proposal 第 2 节），service 不再发明第二套字段名。

| 方法 | 用途 | 备注 |
|---|---|---|
| `navigate(ctxRef, { action: 'goto'\|'back'\|'forward'\|'refresh'\|'scroll', ... })` | 导航与视口移动，按 `action` 分派 | 取代原先设想的 `goto` 单一入口；`back/forward/refresh/scroll` 都由它承载 |
| `snapshot` | 可交互元素 + 坐标 | |
| `a11y` | 无障碍树 | **本次新增** |
| `read` | content / markdown / extract / value | `mode` 分派 |
| `click` / `type` / `setValue` | 指针、键盘、表单 | |
| `eval` | 页面内求值（CDP `Runtime.evaluate`，不用 JS eval） | |
| `wait` | 条件等待 | |
| `challenge` | 人机校验检测 | **本次新增** |
| `input` | 原始输入转发（down/up/move/wheel/text/key） | **本次新增**，供 HTTP `.../input` 路由；内部等价 CDP `Input.dispatch*` |
| `screenshot` | 单帧截图 | 见 §2.3 返回形状 |
| `download` | 下载并落盘 | 只能写进配置的下载目录 |

### 2.3 返回结构（定死，单字段名，不做兼容窄化）

```js
daemon.status() → {
  running: boolean,
  pid: number | null,            // 守护进程 pid
  browserPid: number | null,     // 内核 pid
  port: number | null,           // 对外代理端口（HTTP 面与 MCP --http 都走它）
  internalPort: number | null,   // 内核监听的内部端口（不得对外）
  token: string | null,          // ★ 字段名固定为 token；HTTP 面用它校验 Bearer
  kernel: string, kernelKind: 'wrapper' | 'chrome',
  browserVersion: string | null,
  startedAt: string | null,      // ISO 时间
  idleMs: number,
  connections: number            // 代理上的活跃连接数（空闲回收判据）
}

sessions.open({ viewport? }) → { ctx: 'c1' }
sessions.list()              → [{ ctx: 'c1', tabs: 2, active: 't1' }]
sessions.get(ctxId)          → { ctx, tabs: [...], active } | null

tabs.open(ctxId)             → { ctx, tab: 't2' }
tabs.list(ctxId)             → [{ tab: 't1', url, title, active: true }]

page.screenshot(ctxRef, { savePath? , ... }) → {
  format: 'png' | 'jpeg', mimeType: string, width: number, height: number,
  data?: string,   // base64，仅在未给 savePath 时给
  path?: string,   // 仅在给了 savePath 时给
  bytes?: number
}

page.read(ctxRef, { mode: 'extract', fields }) → { items: Array<Record<string, string | null>> }
```

## 3. 错误形状与错误码（17 个）

```js
{ ok: false, error: { code: 'BROWSER_XXX', message: '人话原因', hint?: '下一步建议' } }
```

- 能力层抛 `BrowserError`（带 `code`）；工具层与协议层收敛成上面这个对象，**都不得向上抛异常**。
- 错误信息**不得出现绝对路径**（内部路径只进日志）。
- 错误码清单（与 `contract-proposal.md` §1.2 必须逐字一致）：`BROWSER_DAEMON_DOWN`、`BROWSER_CONTEXT_UNKNOWN`、`BROWSER_TAB_UNKNOWN`、`BROWSER_TAB_LIMIT`、`BROWSER_TARGET_INVALID`、`BROWSER_TARGET_NOT_FOUND`、`BROWSER_NAV_BLOCKED`、`BROWSER_NAV_FAILED`、`BROWSER_TIMEOUT`、`BROWSER_PAGE_WEDGED`、`BROWSER_EVAL_FAILED`、`BROWSER_SAVE_BLOCKED`、`BROWSER_SCREENSHOT_FAILED`、`BROWSER_DOWNLOAD_FAILED`、`BROWSER_CHALLENGE_BLOCKED`、**`BROWSER_ROUTE_NOT_FOUND`**（HTTP 404）、**`BROWSER_INTERNAL`**（兜底 500）。

## 4. 内核探测（零写死）

```js
// lib/core/daemon/kernel.mjs
export function detectKernels(env, exists)  // → [{ kind: 'wrapper'|'chrome', path, source: 'env'|'config'|'install'|'path' }]
```

顺序固定：`env(MCP_BROWSER_CHROME / MCP_BROWSER_WRAPPER)` → 配置文件 `kernel`/`wrapper` → **从 `process.execPath` 推导安装根**（`<install>/bin/node` ⇒ 找 `<install>/.browser/chrome-headless-shell`）→ `PATH` 扫描（`chrome-headless-shell`/`google-chrome`/`google-chrome-stable`/`chromium`/`chromium-browser`/`msedge`）→ 为空则报错并给安装建议。

- **禁止写死任何用户目录**（旧实现写死过 `/home/node/DSH/.browser/…`，属缺陷）。
- 选定后必须过 `assertExecutable`：存在 → 是文件 → `X_OK`；不满足**直接报错，不降级**。

## 5. 观测日志（性能要求）

- 写入：`observe.append(kind, entry)`；三流 `ops` / `console` / `network`；目录创建与大小走模块级缓存（每条都 mkdir/stat 属缺陷）。
- 读取：`observe.read(kind, { lines })` **只读文件尾部窗口**；`total` 用「dev+ino+size+行数」增量计数；半行容错。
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

**规格即验收清单**：`test/spec/*.spec.mjs` 的 `test.todo` 是实现目标；**不得删 todo、不得放宽断言**，改断言要说明理由并经 Lead 同意。

## 8. 交付纪律

- 只改自己写作用域内的文件；跨域需求报 Lead，不直接改对方文件。
- 提交信息只写「做了什么 + 验证到什么」。
- 跑通自测再报完成：`npm test`、`node --check`、自己那部分的 L2 断言。
