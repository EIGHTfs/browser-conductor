# 工具契约：16 个新工具 + 旧 33 项能力映射

> 状态：**契约草案，待评审**。包名 **mcp-browser**（已查重：npm 未占用、GitHub 无精确同名仓库）。
> 配套文档：`docs/redesign-proposal.md`（架构、三块解耦与分阶段计划）。
> 本文档只规定**对外契约**：工具名、参数 schema、返回结构、错误码、两种形态下的呈现，以及旧 33 个工具到新契约的逐条映射。
> 同一份 `parameters`（JSON Schema）在两种形态下复用：DSH 侧作为工具 `parameters`，MCP 侧作为 `tools/list` 的 `inputSchema`。

---

## 一、通用约定

### 1.1 工具形态（与宿主 tools 服务对齐）

```js
// 每个 lib/tools/<tool_name>/index.js
export const description = '…';                                   // 一句话，面向模型
export const parameters = { type: 'object', properties: { … } };  // JSON Schema
export async function run(args, { ctx, config, log }) { … }        // 返回对象
```

注册时由入口统一包装：`execute()` 内部 `JSON.stringify(run(...))`，异常收敛成 `{ ok: false, error }`，**不让工具抛错**。

### 1.2 返回结构（所有工具统一）

```jsonc
{ "ok": true,  "…": "各工具自己的负载" }
{ "ok": false, "error": { "code": "BROWSER_NAV_FAILED", "message": "人话原因", "hint": "可选的下一步建议" } }
```

**错误码表**（稳定，可被调用方分支判断）：

| code | 含义 |
|---|---|
| `BROWSER_DAEMON_DOWN` | 守护进程不可用且自启失败 |
| `BROWSER_CONTEXT_UNKNOWN` | 会话/上下文 id 无效或已关闭 |
| `BROWSER_TAB_UNKNOWN` | 标签 id 不在当前上下文 |
| `BROWSER_TAB_LIMIT` | 标签数达上限（默认 5，可配） |
| `BROWSER_TARGET_INVALID` | 元素定位参数不合法（`by` 缺失/`value` 空） |
| `BROWSER_TARGET_NOT_FOUND` | 定位不到元素 |
| `BROWSER_NAV_BLOCKED` | URL 不在 http(s) 白名单 |
| `BROWSER_NAV_FAILED` | 导航失败（含超时） |
| `BROWSER_TIMEOUT` | 操作超时 |
| `BROWSER_PAGE_WEDGED` | 页面线程被占死（已尝试重建标签） |
| `BROWSER_EVAL_FAILED` | 页面内求值抛错 |
| `BROWSER_SAVE_BLOCKED` | 落盘路径不在允许目录内 |
| `BROWSER_SCREENSHOT_FAILED` / `BROWSER_DOWNLOAD_FAILED` | 截图/下载失败 |
| `BROWSER_CHALLENGE_BLOCKED` | 当前页有人机校验（不是错误，是状态；仅在该工具语义需要时返回） |
| `BROWSER_ROUTE_NOT_FOUND` | HTTP 路由不存在（404；响应体不含任何内部路径） |
| `BROWSER_INTERNAL` | 未分类内部错误的兜底（HTTP 500 / 工具 `ok:false`）；message 必须带可定位线索 |
| `BROWSER_UNAUTHORIZED` | 缺凭据或 token 不符（HTTP 401） |
| `BROWSER_FORBIDDEN` | 来源不允许，例如非回环地址（HTTP 403） |
| `BROWSER_METHOD_NOT_ALLOWED` | 路由存在但方法不对（HTTP 405）；**不复用 404 的码** |

### 1.3 三个贯穿语义

| 语义 | 规定 |
|---|---|
| **上下文 id** | `ctx` 级字符串，形如 `c1`、`c2`（一个上下文 = 一个隔离的 BrowserContext，cookie/localStorage 互不可见）。省略时用「最近活跃上下文」 |
| **标签 id** | 上下文内 `t1`、`t2`。省略时用该上下文的**活动标签** |
| **元素定位** | 统一对象 `target = { by: 'css' \| 'text' \| 'xpath', value: string, index?: number }`；`text` 的匹配规则：**精确优先 → 包含，深层优先**（这条必须与旧实现一致，否则行为漂移） |

**坐标语义**：坐标系是**页面 CSS 像素**，原点为视口左上角；`browser_snapshot` / `browser_screenshot` 返回的坐标可直接喂给 `browser_click`。

---

## 二、7 个工具契约

工具面从 16 个收敛为 7 个：**1 个流程工具 + 6 个读工具**。

| 工具 | 职责 | 为什么这样切 |
|---|---|---|
| `conductor` | 按 `steps` 顺序执行 10 种写动作 | 写操作是确定性的，可编排；一次调用做完多步，省往返 |
| `status` | 守护/上下文状态 + `setViewport` + `challenge` | 看全局状态，不是页面序列 |
| `snapshot` | 可交互元素 + 坐标 | **结果决定下一步**，不能预编排 |
| `a11y` | 无障碍树（含 heading） | 同上 |
| `read` | 正文/markdown/extract/value | 同上 |
| `observe` | ops/console/network + history + replay | 同上 |
| `auth` | 登录态导出/导入 | 一个完整操作，不是序列步骤 |

被合并进 `conductor` 的 10 个动作：`open` / `navigate` / `wait` / `click` / `type` / `set_value` / `eval` / `tabs` / `screenshot` / `download`。
下文 §2.2~§2.12 保留这些动作的**参数契约原文**，作为 `steps[].action` 的参数依据（章节标题已标注「现为 conductor 的 action」）。

### 2.0 `conductor` — 流程工具（多步编排）

```jsonc
parameters: {
  type: 'object',
  properties: {
    steps: {
      description: '步骤列表；单个对象也接受（等价长度 1 的数组）',
      oneOf: [
        { type: 'array', items: { type: 'object' } },
        { type: 'object' }
      ]
    },
    onError: { type: 'string', enum: ['stop', 'continue'], default: 'stop' },
    viewport: { type: 'object', description: '在执行任何 step 之前设一次分辨率（作用于本批次全部 step）', properties: { width: {type:'number'}, height: {type:'number'} } },
    ctx: { type: 'string', description: '各 step 的默认上下文（step 内可覆盖）' }
  },
  required: ['steps']
}
```

**`viewport`（顶层，可选）**：
- 语义：**在任何 step 之前**设一次（等价于 `status{action:'setViewport'}`），作用于本批次所有 step
- 无 ctx 时**先挂起**，等第一步 `open` 产出 ctx 后补设 —— 所以「先设分辨率再开页面」一次调用就能做完
- 返回值的顶层加 `viewport: { width, height, clamped }`；**省略时不出现该键**
- **不提供 `set_viewport` 这个 step action** —— viewport 是上下文级动作，不混进 step 白名单
- 夹取必须复用 `lib/core/session/viewport.mjs` 的同一份具名常量，**不允许在 conductor 里另写一份**

**每个 step 的形状**：`{ action, ...该 action 的参数 }`，`action` 取值见下表；`ctx` / `tab` 可在 step 级覆盖顶层默认值。

| `action` | 参数来源（见对应章节） |
|---|---|
| `open` | §2.2（`url` / `newTab` / `brief` / `viewport`） |
| `navigate` | §2.3（`action` goto/back/forward/reload/scroll / `url` / `waitUntil` / `timeoutMs`） |
| `wait` | §2.4（`selector` / `state` / `url` / `loaded` / `timeoutMs`） |
| `click` | §2.8（`target` / `x`,`y` / `button` / `clickCount` / `timeoutMs`） |
| `type` | §2.9（`text` / `key` / `target`） |
| `set_value` | §2.10（`target` / `value` / `label` / `checked` / `clear` / `fields` / `submit`） |
| `eval` | §2.11（`script` / `args`） |
| `tabs` | §2.12（`action` list/switch/close/reset/reset_context / `tab`） |
| `screenshot` | §2.13（`format` / `fullPage` / `savePath` / `maxWidth` / `maxHeight`） |
| `download` | §2.14（`url` / `savePath`） |

**返回**：

```js
{
  ok: boolean,                    // 全部成功才 true
  steps: [
    { index: 0, action: 'open',  ok: true,  ms: 250, result: { ctx, tab, url, title } },
    { index: 1, action: 'click', ok: false, ms: 10000, error: { code, message, hint, context } }
  ],
  stopped: number | null,         // 停在第几步（0-based），全成功为 null
  summary: { total: number, ok: number, failed: number },
  ctx: string                     // 最终活动上下文，便于后续调用
}
```

**语义（四条硬约定）**：

1. **部分成功必须可见**：某步失败时，已完成步骤的 `result` 保留在 `steps` 里，`stopped` 指出停在哪一步
2. **`onError:'stop'`（默认）**：失败即停，`steps.length` 等于已执行步数（后续步不出现）
3. **`onError:'continue'`**：失败步仍有 `error`，后续步照常执行
4. **每步独立记 ops**（带 `index`），排障时能定位到具体哪一步

**`summary` 的语义（容易误读，写死）**：

```js
summary: {
  total: number,   // **计划步数**（= steps 入参长度，不是执行了几步）
  ok: number,      // 实际成功步数
  failed: number   // 实际失败步数
}
```
`total` 与 `ok+failed` 不等，就说明有步骤因为 `onError:'stop'` 没被执行——这是调用方判断「是不是提前停了」的直接依据。

**失败帧的形状（协议超集，明确允许）**：

```js
// 成功：{ ok: true, steps, stopped: null, summary, ctx }
// 失败：
{ ok: false, error: { code, message, hint?, context? },
  steps, stopped, summary, ctx }
```
- **顶层必须有 `error`**：MCP 的 `isError` 与 HTTP 状态码需要可用的错误码，否则只能退化成 `BROWSER_INTERNAL`
- **失败时仍带 `steps` / `stopped` / `summary` / `ctx`**：只回 `{code,message,hint}` 会把编排信息全部丢弃，调用方无法知道跑到第几步、前几步做了什么
- 这是对通用失败帧（`{code,message,hint,context}`）的**超集**，不是替代——通用帧的四个字段仍然齐全

**单步截图例外**：`steps` 只有一个 `screenshot` 动作且未给 `savePath` 时，返回 **image content**（等价于直接调截图）；多步串联中出现截图则回 text（否则其它步的结果会丢）。

### 2.1 `browser_status` — 只读状态与控制面

```jsonc
parameters: {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['state', 'challenge', 'setViewport'], default: 'state' },
    ctx:    { type: 'string', description: '上下文 id（challenge 用；省略=最近活跃）' },
    tab:    { type: 'string', description: '标签 id（challenge 用）' }
  }
}
```

- `state` 返回：守护进程 pid/端口/内核版本、是否要求 token、上下文列表（各自标签数与活动标签）、空闲倒计时、`maxTabs`、下载目录、观测开关，以及**重载可判字段**：
  ```js
  { restartCount, lastRestartAt, lastRestartReason }
  ```
  用途：调用方对比 `startedAt` 或直接看 `restartCount`，就能**当场**判断"刚才页面变空白是不是守护重启了"，不用先存一次再比。
  （实测踩过：页面莫名 about:blank / tab id 不存在 / a11y 返回 0 节点，现象像三个 bug，实则守护刚重启。）
- `setViewport` 返回：`{ viewport: { width, height }, requested: { width, height }, clamped: boolean, dpr: number, screen: { width, height } }`。语义：
  - **立刻对当前活动页生效**（`page.setViewportSize`），并写入配置 → **新开上下文沿用**改过的值
  - 夹取规则：宽 320–1920、高 240–1200；任一边低于 640×360 的基线时按 640×360 兜底。**上下界越界都置 `clamped: true`**（只要发生了夹取就为 true，不只下界）
  - **`requested` 是调用方原始请求值**（只有 `clamped` 布尔看不出「被夹了多少」，这一项就是为此存在）
  - **`dpr` / `screen` 一次求值同时取回**（`devicePixelRatio` + `screen.width|height`），带 3s 外层 deadline：读指标失败给安全默认值，**不能因为读指标失败而让改分辨率失败**
  - 需要 `width` / `height` 两个参数，缺一个报 `BROWSER_TARGET_INVALID`
- `challenge` 返回：`{ blocked: boolean, kind: 'cloudflare'|'recaptcha'|'hcaptcha'|'turnstile'|'generic'|null, markers: string[] }`。

### 2.2 `browser_open` — 开上下文/开标签

```jsonc
properties: {
  url:      { type: 'string', description: '可省略（http(s)）；省略则开空白页' },
  ctx:      { type: 'string', description: '在已有上下文里开新标签' },
  newTab:   { type: 'boolean', default: false },
  brief:    { type: 'boolean', default: false, description: '同时返回页面概要（会多 2–3 次页面内求值，纯导航别开）' },
  viewport: { type: 'object', properties: { width: {type:'number'}, height: {type:'number'} } }
}
```

返回：`{ ok, ctx, tab, url, title }`。首次调用会按需自启守护进程（冷启动约 3 秒）。

**`brief: true` 时**额外返回（顶层键不变，只是多一个 `brief`）：
```js
brief: {
  interactiveCount: number,      // 可交互元素数；上限 200，超出时靠 truncated 体现，不保证是真实总数
  headings: string[],            // 前 3 条标题文本（取自 a11y 的 role==='heading'）
  textPreview: string,           // 正文前 200 字（按码点截，不走 UTF-16 slice）
  truncated: boolean,            // 上述三项是否有裁剪
  elements?: [{ ref, kind, label, x, y }],  // 仅 elements:true 时出现
  degraded?: boolean,            // 仅概要取数失败时出现（打开本身仍成功）
  degradedReason?: string        // 降级原因
}
```

**`elements: true`**（新增参数，默认 `false`）：隐含 `brief: true`，并在 `brief` 内追加 `elements: [{ref, kind, label, x, y}]`。

**硬要求：必须复用 `brief` 那一次 `snapshot` 的结果，不得额外再抓一次** —— 这个参数的全部收益就是「省一次往返」，多抓一次等于白做（断言用假能力层计数 `snapshot` 调用次数验证）。
省略 `elements` 时返回值**不含该键**（`brief` 字段集保持 `headings/interactiveCount/textPreview/truncated`）。
- 省略 `brief` 或传 `false` 时，返回值必须与旧版**逐字节一致**（含键集合）。
- 概要内容**不得包含本机绝对路径**（用 `<path>` 占位）。
- 概要取数失败**不影响** `open` 本身：页面已经开好了，只是概要降级。

### 2.3 `browser_navigate` — 导航与视口内移动

```jsonc
properties: {
  action: { type: 'string', enum: ['goto','back','forward','refresh','scroll'], default: 'goto' },
  url:    { type: 'string', description: "action=goto 时必填（仅 http/https）" },
  ctx:    { type: 'string' },
  tab:    { type: 'string' },
  scroll: { type: 'object', description: 'action=scroll 时用',
            properties: { deltaX:{type:'number'}, deltaY:{type:'number'},
                          to:{type:'string',enum:['top','bottom']},
                          selector:{type:'string'} } },
  waitUntil: { type: 'string', enum: ['domcontentloaded','load','networkidle'], default: 'domcontentloaded' },
  timeoutMs: { type: 'number', default: 30000 }
}
```

### 2.4 `browser_wait` — 条件等待

```jsonc
properties: {
  url:       { type: 'string', description: '等到当前 URL 等于或以它开头' },
  selector:  { type: 'string', description: '等到该 CSS 选择器出现' },
  loaded:    { type: 'boolean', description: '等到 document.readyState === complete' },
  timeoutMs: { type: 'number', default: 30000 },
  ctx: { type: 'string' }, tab: { type: 'string' }
}
```

三个条件可同时给（全满足才返回）；都不给时等价 `loaded: true`。返回 `{ ok, ready, reason }`，超时时 `ok: false, code: 'BROWSER_TIMEOUT'` 并附未满足条件。

### 2.5 `browser_snapshot` — 可交互元素（核心）

```jsonc
properties: {
  maxElements: { type: 'number', default: 200 },
  ctx: { type: 'string' }, tab: { type: 'string' }
}
```

返回：`{ ok, url, title, elements: [{ ref, kind, label, selector, x, y }], truncated }`。
`kind ∈ link|button|input|textarea|select|checkbox|radio|other`；`label` 取 aria-label/placeholder/title/value/文本，截断 120 字。

### 2.6 `browser_a11y` — 无障碍树

```jsonc
properties: {
  maxNodes: { type: 'number', default: 500 },
  includeHidden: { type: 'boolean', default: false },
  format: { type: 'string', enum: ['json', 'line'], default: 'json' },
  ctx: { type: 'string' }, tab: { type: 'string' }
}
```

- `format: 'json'`（默认）→ `{ count, nodes: [{ref, role, name, value, states, depth, x, y}], truncated }`
- `format: 'line'` → `{ count, lines: string[], truncated }`，每行 `[ref] role: name (x,y)`，有 states 时追加 ` [s1,s2]`

**两种格式并存，JSON 不能删**：`value` / `states` / `depth` 是这套实现的强项（能看出表单当前值、展开/勾选/禁用状态、层级），行式只是「元素很多时先扫一遍」的省 token 视图。省略 `format` 与 `format:'json'` 必须逐字节一致。

返回：`{ ok, count, nodes: [{ ref, role, name, value, states, depth, x, y }], truncated }`。

### 2.7 `browser_read` — 读取页面内容（四合一）

```jsonc
properties: {
  mode: { type: 'string', enum: ['content','markdown','extract','value'], default: 'content' },
  format: { type: 'string', enum: ['html','txt','json'], description: 'mode=content 时用' },
  selector: { type: 'string', description: '限定作用域（mode=content/extract 时作为容器）' },
  maxChars: { type: 'number', default: 200000 },
  fields: { type: 'object', description: 'mode=extract 用：字段名 → "选择器" 或 "选择器@属性"',
            additionalProperties: { type: 'string' } },
  target: { type: 'object', description: 'mode=value 用：读哪个控件的当前值' },
  compact: { type: 'boolean', default: false, description: '压缩连续空白（仅 mode=content/markdown 且 format=txt/markdown 生效）' },
  ctx: { type: 'string' }, tab: { type: 'string' }
}
```

- `content` → `{ content, truncated }`；`markdown` → `{ content }`；`extract` → `{ items: Array<Record<string, string | null>> }`（容器内逐项提取，`sel@href` 取绝对地址；**每个 item 的键就是 `fields` 的键，取不到时值为 `null` 而不是省略键**）；`value` → `{ value, tag, type }`。
- **`compact: true`**：3 个及以上连续换行压成 2 个（保留段落分隔，不把段落粘一起），并去掉行尾空白。
  **只作用于 `mode=content`+`format=txt` 与 `mode=markdown`**；`format=html`（`<pre>` 的空白是语义）、`format=json`、`mode=extract` 的字段值一律不动——折叠它们会改语义或破坏结构。
  `compact` 省略或为 `false` 时输出必须与不带该参数**逐字节一致**。
- **旧 `browser_scrape` 的坑要保留为文档告警**：`selector` 必须是容器，字段选择器在其**内部**查找。

### 2.8 `browser_click` — 点击

```jsonc
properties: {
  target: { type: 'object', description: '语义定位（与 x/y 二选一）' },
  x: { type: 'number' }, y: { type: 'number' },
  button: { type: 'string', enum: ['left','middle','right'], default: 'left' },
  clickCount: { type: 'number', default: 1 },
  timeoutMs: { type: 'number', default: 10000 },
  ctx: { type: 'string' }, tab: { type: 'string' }
}
```

**`target` 的定位口径（`click` / `type` / `set_value` / `hover` 共用，必须一致）**

`target.by` 支持 `css` / `text` / `xpath`。其中 **`by: 'text'` 是「多路候选」，按固定顺序逐条尝试，命中即返回**：

| 顺序 | 策略 | 说明 |
|---|---|---|
| 1 | 可见文本（精确） | `getByText(value, { exact: true })` |
| 2 | **`aria-label`** | `[aria-label="<value>"]` |
| 3 | 关联 label | `getByLabel(value, { exact: true })` |
| 4 | placeholder | `getByPlaceholder(value, { exact: true })` |
| 5 | title | `getByTitle(value, { exact: true })` |
| 6 | 可见文本（包含） | `getByText(value)` —— 宽匹配，最后兜底 |

**顺序理由**：精确优先于宽匹配；结构化属性优先于文本包含（避免误命中）。

**为什么必须是列表而不是单一策略**：`snapshot` / `a11y` 返回的 `label` 是从 `aria-label → placeholder → title → value → 可见文本` 依次取的。如果定位只认可见文本，就会出现「快照告诉你有个元素叫 X，你说点 X 却点不到」——图标按钮（文本在 `aria-label` 里、可见文本为空）是必踩的坑（实测 P0）。

**改这一处时必须同时改快照的 label 口径**，否则同样的缺陷会再犯。

**`timeoutMs` 默认 10000**（原 30000）：点错选择器时要干等半分钟，而这段时间页面往往已经被其他客户端或守护重启改掉了。需要更长的等待时显式传值。

**选择器没命中时的报错必须带现场信息**（不能只回一句超时）：
```js
{ ok: false, error: {
  code: 'BROWSER_TARGET_NOT_FOUND', message, hint,
  context: { url, interactiveCount, similarSelectors?: string[] }
} }
```

### 2.9 `browser_type` — 文本与按键

```jsonc
properties: {
  text: { type: 'string', description: '要插入的文本（与 key 二选一）' },
  key:  { type: 'string', description: '命名按键：Enter/Tab/Escape/Backspace/Delete/方向键/Home/End/PageUp/PageDown/Space' },
  target: { type: 'object', description: '先聚焦该元素（省略则输入到当前焦点）' },
  timeoutMs: { type: 'number', default: 30000 },
  ctx: { type: 'string' }, tab: { type: 'string' }
}
```

文本输入走「先点再逐字输入」（触发真实键盘事件序列）；`key` 走单次按下+抬起。

### 2.10 `browser_set_value` — 表单写入（五合一）

```jsonc
properties: {
  target:  { type: 'object', description: '单个控件（与 fields 二选一）' },
  value:   { type: 'string', description: '文本值 / select 的 value / 序号' },
  label:   { type: 'string', description: 'select 选项的可见文本（与 value 二选一，二者都给时 value 优先）' },
  checked: { type: 'boolean', description: 'checkbox/radio 的目标状态；给了就不看 value' },
  clear:   { type: 'boolean', default: false, description: '先清空再写' },
  fields:  { type: 'array', description: '批量填表',
             items: { type: 'object', properties: {
               selector:{type:'string'}, name:{type:'string'}, label:{type:'string'},
               placeholder:{type:'string'}, value:{type:'string'}, checked:{type:'boolean'} } } },
  submit:  { type: 'boolean', default: false, description: 'fields 全部写完后提交所在表单' },
  ctx: { type: 'string' }, tab: { type: 'string' }
}
```

**`target` 指向 `<select>` 时**走选项选择（不是写 value 属性）：
- 按 `value`（选项的 value）或 `label`（可见文本）选中；二者都给时 `value` 优先
- 返回 `{ ok: true, method: 'selectOption', selected: { value, label } }`；**多选 select 传数组时返回 `selected: [{ value, label }]`**（数组），单选始终是对象
- 匹配不到时报 `BROWSER_TARGET_NOT_FOUND`，**`context` 里带 `availableOptions`**（让调用方知道有哪些选项可选）

写值走**原生 setter + input/change 事件**（React/Vue 受控组件才生效）。

**`set_value` 的语义是「替换」不是「追加」**（实测踩过）：给了 `value` 就必须把控件值**设置成** `value`，不是在其后插入。若实现走的是「聚焦后逐字输入」，必须先清空再输入，否则会得到 `abc` + `hello` = `abchello` 这种结果。`clear: true` 仅用于「需要先触发清空事件再写」的场景（如某些富文本编辑器），默认 `false` 不改变「替换」语义。

### 2.11 `browser_eval` — 页面内求值

```jsonc
properties: {
  script: { type: 'string', description: '表达式或语句（语句取完成值）；可用 arguments[n] 取 args' },
  args:   { type: 'array', items: {} },
  timeoutMs: { type: 'number', default: 30000 },
  ctx: { type: 'string' }, tab: { type: 'string' }
}
```

返回：`{ ok, value }`；页面抛错时 `{ ok: false, error: { code: 'BROWSER_EVAL_FAILED', message } }`（**不抛**）。
实现约束：走 CDP `Runtime.evaluate`（原生通道），不做 JS `eval`；超时先发 `Runtime.terminateExecution`。

### 2.12 `browser_tabs` — 上下文内标签管理

```jsonc
properties: {
  action: { type: 'string', enum: ['list','switch','close','reset','reset_context'], default: 'list' },
  tab: { type: 'string', description: 'action=switch/close 时必填' },
  ctx: { type: 'string' }
}
```

- `list` → `{ tabs: [{ id, url, title, active }] }`
- `switch` → `{ action: 'switch', tab, url, title, active: true }` —— **切完必须读一次目标标签**回填 `url`/`title`，否则调用方无法确认"切到哪个页面了"（实测踩过：只回 `{action, tab, url:"", title:""}`）
- `reset` → 关掉该上下文所有标签，开一个空白页（保留上下文与登录态）
- `reset_context` → 关掉整个上下文（cookie 一起丢），下次调用重建

### 2.13 `browser_screenshot` — 截图

```jsonc
properties: {
  format: { type: 'string', enum: ['png','jpeg'], default: 'png' },
  fullPage: { type: 'boolean', default: false },
  maxWidth: { type: 'number' }, maxHeight: { type: 'number' },
  savePath: { type: 'string', description: '绝对路径；必须落在配置的下载目录内' },
  ctx: { type: 'string' }, tab: { type: 'string' }
}
```

不给 `savePath` 时返回内联图：`{ ok, format: 'png'|'jpeg', mimeType, width, height, data: <base64> }`；给了则返回 `{ ok, path, bytes, format, width, height }`。**拒绝覆盖已存在文件**。字段以 `docs/internal-api.md` §2.3 为准。

### 2.14 `browser_download` — 下载

```jsonc
properties: {
  url: { type: 'string' },
  savePath: { type: 'string', description: '绝对路径；必须落在下载目录内；不覆盖已有文件' },
  ctx: { type: 'string' }
}
```

保留上下文 cookie 与登录态；返回 `{ path, bytes, contentType }`。

### 2.15 `browser_observe` — 观测与回放

```jsonc
properties: {
  action: { type: 'string', enum: ['logs','entry','history','replay','clear'], default: 'logs' },
  kind:   { type: 'string', enum: ['ops','console','network'], description: 'action=logs/clear/entry 用' },
  lines:  { type: 'number', default: 40, description: '**tail 语义**：取最新 N 条（上限 200）' },
  beforeSeq: { type: 'number', description: '翻页：只取 seq 小于它的 N 条（向前翻）' },
  keep:   { type: 'number', description: 'action=clear 时保留尾部条数（0=清空）' },
  seq:    { type: 'number', description: 'action=replay/entry 时必填' },
  ctx: { type: 'string', description: '过滤：只看该上下文（logs 用）' },
  client: { type: 'string', description: '过滤：只看该来源（logs 用）' }
}
```

- `logs` → `{ total, entries }`：**tail 语义**（最新 `lines` 条），`total` 是全量行数而非返回条数；带 `beforeSeq` 时取更早的一页。
- `entry` → `{ entry }`：按 `seq` 取单条**完整内容**（不受列表的截断影响）。
- `history` → `{ entries }`（当前上下文操作账本）。**口径**：只含该 `ctx` 的操作记录，**`action:'daemon'` 的生命周期事件不进 ctx 维度的 history**（它们没有 ctx，混进来会让调用方困惑；要看守护事件走 `observe{kind:'ops'}`）。
- `replay` → 按历史序号重放，仅 allowlist 动作（navigate / click / type / evaluate），其它报 `BROWSER_TARGET_INVALID` 并在 `hint` 里列出可重放动作；成功返 `{ replayed: true, action, result }`
- `clear` → `{ cleared, kept }`

### ops 条目结构（定死，别让每个动作自己拼字符串）

```js
{
  seq: number,            // 单调递增，排序与翻页的唯一依据
  at: string,             // ISO 时间，仅展示，不参与排序
  action: string,         // navigate | click | setValue | evaluate | screenshot | type | daemon
  ms: number, ok: boolean,
  ctx: string, tab: string | null,   // tab 必须是**实际生效的活动标签**，不是入参回显
  client: string,         // 来源标识，如 'mcp_browser#a3f2'（用于过滤别人的操作）
  input?: object,         // 入参摘要
  result?: object | string, // 结果摘要——**结构化或截断字符串，绝不允许只有键名**
  truncated?: boolean,    // 是否裁剪过
  fullLength?: number     // 原始长度（truncated 时给）
}
```

**各动作的摘要要求**（实测踩过的坑，必须照做）：
- `setValue` → `{ target, valueLength, valuePrefix }`（值截断 40 字）——**不能只记 `"method,value,tag,type"` 这种键名列表**
- `click` → `{ by, x, y, target }`——坐标不能丢
- `navigate` → `{ action, url }`
- `evaluate` → `{ scriptLength, valuePrefix }`

### conductor 步骤条目（`action: 'conductor'`）

多步编排的每一步**只记一条**（不允许工具层与能力层各记一条）：

```js
{
  seq, at,                 // 与普通条目同义
  action: 'conductor',     // 固定值
  step: string,            // **调用方的动作名**（如 'eval'，不是能力层方法名 'evaluate'）
  index: number,           // 第几步（0-based）
  ms, ok, client, ctx, tab,
  input?: object,
  result?: object | string, // 走该动作的 SUMMARIES 摘要
  error?: string,
  omitted?: boolean        // 见下方「超长字段兜底」
}
```

**为什么必须只有一个写点**：实测踩过——工具层与能力层各写一条，导致①账本条目翻倍 ②工具层那条缺 `at`/`client`（按时间排序会浮到首尾、按 client 过滤会漏掉）③`result` 原样存，screenshot 的 base64 直接进账本（21 万字符，`observe{action:'entry'}` 读一次就吃爆上下文）。

**超长字段兜底（定死）**：任何单字段超过 **4096 字符** → **整体替换**为 `"<omitted len=N>"` 并在条目上置 `omitted: true`。
不做半截截断——半截内容会被误读成完整值（与 `truncated`/`fullLength` 的语义不同：那两个用于列表读取，这个是落账保护）。

**`history.list` 必须透传** `client` / `step` / `omitted`（实测踩过：只映射固定字段，导致 `client` 与 `step` 被丢掉，按 client 过滤取不到 conductor 条目）。

**守护生命周期事件**（同一账本，`action: 'daemon'`）：
```js
{ seq, at, action: 'daemon', event: 'started'|'stopped'|'crashed'|'restarted',
  pid, reason }   // reason 例：'idle-timeout' | 'manual-stop' | 'exit:1' | 'signal:SIGTRAP' | 'crash-restart#2'
```
这是**开发期自证能力**的核心：页面突然变空白、tab id 不存在、a11y 返回 0 节点——看一眼账本就知道是不是守护刚重启，不用猜三个 bug。

**读取排序**：按 `seq` 升序稳定排序（时间戳并发写入时可能乱序，实测观察到过一次 `at` 非单调）。

### 2.16 `browser_auth` — 登录态存取

```jsonc
properties: {
  action: { type: 'string', enum: ['export','import'], default: 'export' },
  path:   { type: 'string', description: '绝对路径（0600）；省略则用配置的默认位置' },
  url:    { type: 'string', description: 'action=import 时只注入匹配该 URL 的 cookie' },
  ctx: { type: 'string' }
}
```

导出格式：

```json
{
  "exportedAt": "<ISO>",
  "cookies": [ /* 不含 header/请求体 */ ],
  "origins": [
    { "origin": "https://a.example", "localStorage": { "k": "v" }, "truncated": false }
  ]
}
```

**为什么带 `origins`**：现代站点常把 token 存 `localStorage`（JWT），只导 cookie 会漏掉一半登录态——用户会遇到「cookie 导出了、登录态还是丢了」这种最难查的问题。

- 只收**当前上下文真实访问过的 origin**（遍历已打开页读 `location.origin` + `localStorage`），不枚举任何"所有 origin"。
- **按 origin 分组**：localStorage 是 per-origin 的，混着写必然写错站点。
- 单 origin 上限 **200 条 / 64KB**，超限裁剪并在该 origin 项与返回值上都标 `truncated: true`（不静默丢）。
- 导入顺序：cookie → 按 origin 注 localStorage → 回到目标页（给了 `url` 就导航回去）；失败的 origin 进 `skipped` 并写日志。
- 导出文件权限 **0600**。

导入到**新建上下文**，避免污染现有会话。

---

## 三、旧 33 项 → 新 16 工具映射

| 旧工具 | 新落点 | 映射说明 |
|---|---|---|
| `browser_open` | `browser_open` | 同名保留；新增 `newTab` / `viewport` |
| `browser_wait` | `browser_wait` | 条件不变（url / selector / loaded） |
| `browser_back` / `browser_forward` | `browser_navigate{action:'back'\|'forward'}` | 合并 |
| `browser_refresh` | `browser_navigate{action:'refresh'}` | 合并 |
| `browser_scroll` | `browser_navigate{action:'scroll'}` | 合并（保留 deltaX/deltaY/to/selector 四种形态） |
| `browser_challenge` | `browser_status{action:'challenge'}` | 合并（它是状态查询而非动作） |
| `browser_snapshot` | `browser_snapshot` | 同名保留 |
| `browser_a11y` | `browser_a11y` | 同名保留 |
| `browser_content` | `browser_read{mode:'content'\|'markdown'}` | 合并（`format` 选 html/txt/json，markdown 单独 mode） |
| `browser_scrape` | `browser_read{mode:'extract', fields}` | 合并；保留「item 必须是容器」的语义告警 |
| `browser_get_value` | `browser_read{mode:'value', target}` | 合并（读语义归 read） |
| `browser_screenshot` | `browser_screenshot` | 同名保留 |
| `browser_click` | `browser_click` | 同名保留（+ clickCount / button） |
| `browser_type` | `browser_type{text}` | 同名保留 |
| `browser_key` | `browser_type{key}` | 合并 |
| `browser_set_value` | `browser_set_value{value}` | 同名保留 |
| `browser_fill` | `browser_set_value{fields[]}` | 合并（含 submit） |
| `browser_check` | `browser_set_value{checked}` | 合并（`checked:false` 即取消勾选） |
| `browser_select` | `browser_set_value{value}` | 合并（value 或可见文本或序号） |
| `browser_clear` | `browser_set_value{clear:true}` | 合并（清空输入框）；取消勾选走 `checked:false` |
| `browser_execute` | `browser_eval` | 改名（语义不变：表达式或语句 + args） |
| `browser_list_tabs` | `browser_tabs{action:'list'}` | 合并 |
| `browser_switch_tab` | `browser_tabs{action:'switch', tab}` | 合并 |
| `browser_close_tab` | `browser_tabs{action:'close', tab}` | 合并 |
| `browser_reset` | `browser_tabs{action:'reset'}` | 合并（关全部标签，留空白页） |
| `browser_session` | `browser_status{action:'state'}` | 合并（上下文与标签清单在 state 里） |
| `browser_reset_session` | `browser_tabs{action:'reset_context'}` | 合并 |
| `browser_download` | `browser_download` | 同名保留 |
| `browser_auth` | `browser_auth` | 同名保留 |
| `browser_history` | `browser_observe{action:'history'}` | 合并 |
| `browser_replay` | `browser_observe{action:'replay', seq}` | 合并 |
| `browser_restrict` | **降级为插件配置** | 软护栏不进工具面：由配置项 `allowedActions` 控制（默认全开），理由见下 |
| （新增） | `browser_observe{action:'logs'\|'clear'}` | 旧实现里观测只有 CLI 面，现在提到工具面，模型可直接读日志排查 |

**为什么把 `browser_restrict` 降级为配置**：它是「限制自己的权限」这类配置性状态，作为工具调用会出现「先放开再收紧」的竞态（会话间互相踩），而配置项是上下文级的、可审计。若评审认为需要运行时切换，再单独恢复成工具。

**明确的损失清单（不掩饰）**：

1. `browser_check` / `browser_select` / `browser_clear` 作为独立工具消失，语义并入 `set_value`——调用方需要改参数形态（`{target, value}` / `{target, checked}` / `{target, clear}`）。
2. `browser_content` 的 `format: 'json'`（把页面元素转 JSON）与 `browser_read{mode:'content', format:'json'}` 保持等价，但 `browser_scrape` 的 `item` 语义并入 `selector`，**名称变了**。
3. `browser_session` 的返回结构（旧：`{id, tabs}`）现在合并进 `browser_status.state` 的 `contexts[]`，字段路径不同。

---

## 四、两种形态下的呈现

### 4.1 HTTP 面（客户端协议：人与外部脚本，`/api/v1/*`）

**这是客户端协议，不限于网页**：任何形态的客户端（网页、移动 app、桌面壳、编辑器插件、`curl` 脚本）都走同一套路径、字段与错误码，协议层不做形态分支。客户端自己决定怎么画、跑在哪台设备上。

UI 不进主包，所有给人看的呈现都经 HTTP 暴露；报文就是工具返回的那个对象（**同一份结构，不另造一套**）：

| 场景 | 形状 |
|---|---|
| 普通请求 | `200` + JSON（与对应工具返回体一致） |
| 截图帧 | `200` + `image/png` 或 `image/jpeg`，帧元信息在响应头（`x-frame-seq` / `x-frame-w` / `x-frame-h`）；无新帧回 `204` |
| 参数不合法 | `400` + `{ ok:false, error:{ code, message } }` |
| 认证失败 / 非回环 | `401` / `403` |
| 路由不存在 | `404`（响应体不含任何内部路径） |

**关于 `x-frame-seq` 的语义（定死）**：它是**内容版本号**——画面内容变化才递增，未变化时重复请求不会让它变大（因此 `?since=` 长轮询能正确区分「有新画面」与「画面没变」）。当前实现是「抓单帧 + 内容指纹」；阶段 3 换成 CDP `Page.startScreencast` 的真帧流后，这个语义不变，调用方无需改动。

**不提供 `output.render`**：那是宿主工具行的展示层，属 DSH 专用。主包只回 JSON，UI 自己决定怎么画。

### 4.2 MCP 壳（`content` 数组）

MCP 没有 `render` 概念，`tools/call` 只返回 content 数组，映射规则：

| 工具返回 | MCP content |
|---|---|
| 任意 `{ ok: true, … }` | `[{ type: 'text', text: JSON.stringify(payload) }]` —— 结构化文本，任何客户端都能读 |
| `browser_screenshot`（未给 `savePath`） | `[{ type: 'image', data: <base64>, mimeType: 'image/png' \| 'image/jpeg' }]` |
| `browser_screenshot`（给了 `savePath`） | `[{ type: 'text', text: JSON.stringify({ ok, path, bytes }) }]` |
| 任意 `{ ok: false, error }` | `{ content: [{ type: 'text', text: JSON.stringify({ code, message, hint }) }], isError: true }` |
| `browser_observe{action:'logs'}` | 文本里给紧凑表格（每条一行），不做 markdown 表格（客户端渲染差异大） |

**不做的事**：不提供 MCP `prompts` / `resources`（各家客户端支持度不一），技能与用法写在 `docs/` 与 README；不使用 `notifications/progress` 之外的扩展能力。

### 4.3 同一份工具名，两种命名空间

| 形态 | 工具在客户端看到的名称 | 说明 |
|---|---|---|
| DSH 插件 | `browser_status` … （16 个，与 `lib/tools/<name>` 一致） | DSH 工具面是扁平的，保留 `browser_` 前缀避免与其它插件撞名 |
| MCP server | 同名（`browser_status` …） | MCP 客户端通常按 server 分组显示；保留前缀可避免多 server 并存时的歧义 |

---

## 五、迁移与兼容

1. **不提供旧名 shim**。旧名与新名并存会让两套语义长期共存（同一能力两个参数形态），改起来更贵。
2. 迁移助手：阶段 3 输出一张 `旧调用 → 新调用` 对照（含 3 个真实例子的改写前后），供已有技能/脚本替换。
3. `skills/browser` 随新包重写：工具名、参数形态、以及「`item` 必须是容器」这类坑都要更新；旧技能不随包发布，避免两套说法并存。

---

## 六、待评审确认项

1. `browser_restrict` 降级为配置，是否接受？
2. `browser_read` 四合一（content/markdown/extract/value）是否过宽——它承担了「读正文 / 读结构化列表 / 读控件值」三件事，也可以拆成 `browser_read` + `browser_extract`。
3. `browser_observe` 把 CLI 观测面提进工具面，是否与你的使用习惯冲突（模型读日志会更方便，但工具数变多）。
4. 是否保留 `browser_eval` 名字（旧名 `browser_execute`；改名理由是与「执行动作」区分，若你更习惯旧名则沿用）。
