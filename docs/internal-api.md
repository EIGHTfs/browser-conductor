# 内部接口契约（实现成员依据 / Lead 维护）

> 两个实现成员都按本文件写代码。**改本文件必须先经 Lead 同意**——它是防止两套实现分叉的唯一锚点。
> 对外契约见 `docs/contract-proposal.md`（16 工具 schema + HTTP 面），本文件只规定包内分层。

## 1. 分层与调用链（硬约束）

```
lib/tools/<name>/run(args, toolCtx)      ← 工具薄壳：参数校验 + 调 service
        ↓ 只允许调 service 门面
service.<domain>.<op>(...)               ← lib/core/*：能力层
        ↓
driver                                   ← lib/core/driver/*：唯一能 import playwright 的地方
```

- `lib/mcp/*`、`lib/http/*`：**只做协议适配与结果包装**，不得直接碰 driver、不得自己实现重试/超时。
- `lib/tools/*`：不得 import driver，只能拿 service。
- 任何地方都不得 import `playwright*`，除 `lib/core/driver/`。

## 2. service 门面（`lib/core/index.js`）

```js
export async function createService({ config, log })  // 幂等：重复调用返回同一实例
```

返回对象（**成员不得擅自增删方法名**；需要新方法先找 Lead 加进本文件）：

```js
{
  daemon:  { ensure(), status(), stop() },              // 守护进程生命周期（内部会自启/等待就绪）
  sessions:{ open({ viewport? }), close(ctxId), list(), get(ctxId) },
  tabs:    { list(ctxId), open(ctxId), switch(ctxId, tabId), close(ctxId, tabId), reset(ctxId) },
  page:    { goto, snapshot, read, click, type, setValue, eval, wait, screenshot, download },
  observe: { append(kind, entry), read(kind, { lines }), clear(kind, { keep }) },
  auth:    { exportCookies(ctxId, { path }), importCookies({ path, ctxId, url }) },
  close()                                               // 释放全部资源（守护进程可能仍存活）
}
```

### 2.1 id 语义

| id | 形态 | 生存期 |
|---|---|---|
| ctxId | `c1`、`c2`（进程内自增） | 一个隔离 BrowserContext；`close` 后 cookie 一起丢 |
| tabId | `t1`、`t2`（ctx 内自增） | 标签页；关掉最后一个会自动补空白页（不出现 0 标签状态） |

省略 ctxId 时用「最近活跃上下文」；省略 tabId 时用该 ctx 的**活动标签**。解析规则集中在 service 内实现，工具层不重复。

### 2.2 page 方法的统一签名

```js
page.<op>(ctxRef, params) // ctxRef = { ctx?: string, tab?: string }
```

`params` 与对外工具参数**同名同义**（见 `docs/contract-proposal.md` 对应工具），service 不再发明第二套字段名。

## 3. 错误形状（全链路统一）

```js
{ ok: false, error: { code: 'BROWSER_XXX', message: '人话原因', hint?: '可选的下一步建议' } }
```

- **能力层抛 `BrowserError`**（带 `code`），由工具层/协议层收敛成上面这个对象；工具层与协议层都**不得向上抛异常**。
- 错误码表见 `docs/contract-proposal.md` 第 1.2 节，**新增码必须同时更新那份文档与本文件**。
- 错误信息里**不得出现绝对路径**（内部路径只进日志）。

## 4. 内核探测（零写死）

```js
// lib/core/daemon/kernel.mjs
export function detectKernels(env, exists) // 返回 [{ kind: 'wrapper'|'chrome', path, source: 'env'|'config'|'install'|'path' }]
```

探测顺序固定为：`env(MCP_BROWSER_CHROME / MCP_BROWSER_WRAPPER)` → 配置文件 `kernel`/`wrapper` → **从 `process.execPath` 推导安装根**（`<install>/bin/node` ⇒ 找 `<install>/.browser/chrome-headless-shell`）→ `PATH` 扫描（6 个常见名）→ 为空则报错并给出安装建议。

- **禁止写死任何用户目录**（旧实现写死过 `/home/node/DSH/.browser/…`，属缺陷）。
- 选定后必须过 `assertExecutable`：存在 → 是文件 → `X_OK`；不满足**直接报错，不降级**。

## 5. 观测日志（性能要求）

- 写入：`observe.append(kind, entry)`，三条流 `ops` / `console` / `network`；目录创建与文件大小走模块级缓存（不要每条记录都 mkdir/stat）。
- 读取：`observe.read(kind, { lines })` **只读文件尾部窗口**，`total` 用「dev+ino+size+行数」增量计数；半行容错。
- 上限：ops/console 各 1MB、network 2MB，超限保留尾部一半。

## 6. 测试口径（验收就按这个判）

| 层 | 允许的依赖 | 判据 |
|---|---|---|
| L1 纯逻辑 | 无浏览器 | `test/unit/*`，可随手跑 |
| L2 契约 | 起守护进程（临时 root + 端口），不点页面 | `test/spec/daemon.spec.mjs`、`http.spec.mjs`、`mcp.spec.mjs` 里能脱浏览器的条目 |
| L3 渲染/事件 | 真浏览器 | 只有像素、事件链路、截图 |

**规格即验收清单**：`test/spec/*.spec.mjs` 里的 `test.todo` 是实现要逐条填掉的目标；**禁止为了让测试变绿而删 todo 或放宽断言**——要改断言必须先说明理由并经 Lead 同意。

## 7. 交付纪律

- 只改自己写作用域内的文件（任务里会写清）；跨域改动先在任务里说明。
- 提交信息写「做了什么 + 验证到什么」，不写对话记录。
- 跑通自测再报完成：`npm test`、`node --check`、以及自己那部分的 L2 断言。
