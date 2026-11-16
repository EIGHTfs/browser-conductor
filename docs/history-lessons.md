# 从参考实现的历史里提取的坑（对照我们的覆盖状态）

> 来源：参考实现的 `docs/design-notes.md` §3「必须写进设计的硬约束（都是踩过的坑）」与 `CHANGELOG.md` 的 F 系列缺陷记录。
> 用途：**这些坑会复发**——同一个问题在重写时重新出现是常态（本仓库已经复发过 F13 与 F20）。动手改相关代码前先扫一眼本表。

## 一、硬约束（原作者标注"都是踩过的坑"）

| # | 约束 | 我们的状态 |
|---|---|---|
| 1 | CDP 端口只能绑回环（host 网络下暴露 0.0.0.0 等于把"完全操控浏览器含读 cookie"开放给主机任意进程） | ✅ 已做：代理只绑 `127.0.0.1` + Bearer + 非回环 403 |
| 2 | `--no-sandbox` 与 `--disable-dev-shm-usage` 必须（`NoNewPrivs=1` + seccomp 下无可用沙箱；`/dev/shm` 只有 64M） | ✅ 已做：driver 启动参数固定带上 |
| 3 | 字体必须给 `FONTCONFIG_FILE`，否则截图纯白/中文变方块 | ✅ 已做且**实测踩过**：缺它会 `FATAL: SkFontMgr_FontConfigInterface` → SIGTRAP，表现为「open 成功、下一步 has been closed」。写进契约 §4.2 |
| 4 | 运行库用用户态目录（本机 43 包/124MB），是整套方案唯一的外部依赖 | ✅ 已做：`LD_LIBRARY_PATH` 指向用户态库（不装系统包） |
| 5 | 会话隔离必须用 incognito context（`newContext()`），不能共用默认上下文 | ✅ 已做且有 L3 断言：两个 ctx 的 `browserContextId` 必须不相等，cookie 双向隔离 |
| 6 | `cordis.patch.yml` 改动热加载；`dsh.profile.bundles` 改动要重启；**`insert` 不去重**（bundles + patch 双注册会变成两条同 id） | ⚠️ **注意**：我们只在 patch 里 insert `mcp-browser`（不重复），但主实例 patch 本身已有 3 个重复 id（`dsh-git-push`/`compaction-basic`/`file-path-tracker`），属既有配置问题 |
| 7 | 故障域：单例守护崩掉会波及所有会话 ⇒ 监管必须「**重启 + 会话重建**」，provider 侧要有重连与幂等 | ❌ **未做 → 已复发（F20/P1-2）**：`state.browser` 断开时被清空，但 `record.context`/`tab.page` 仍是旧句柄，重连后不重建 → 报 `Target page, context or browser has been closed` |

## 二、F 系列缺陷：我们已复发的两个

| 缺陷 | 原记录 | 我们的状态 |
|---|---|---|
| **F13** 截断切裂代理对 | `maxChars` 截断把 emoji 的代理对切开，输出留半个 `\ud83d` | ❌ **复发**：`page/scripts.mjs` 用 `slice(0, maxChars)` 按 UTF-16 码元切。修法：按码点切（`Array.from`）或末位是高位代理就回退一位 |
| **F20** 拆线/内核崩溃后旧 context/page | 旧句柄随旧浏览器一起失效，重连后必须重建 | ❌ **复发**（同上表第 7 条） |

## 三、F 系列缺陷：我们已覆盖的

| 缺陷 | 内容 | 我们的做法 |
|---|---|---|
| F25 | 自启开关连上后不复位 ⇒ 守护进程一旦消失就再也不自启 | `daemon.ensure()` 幂等 + 每次调用检查状态 |
| F26 | `--internal-port-base` 被静默忽略 | 配置项纳入数值区间校验，不静默吞 |
| F27 | 代理 keep-alive 连接上后续请求免检 | 每条连接**只解析首个请求头**，后续请求一律 403（有断言） |
| F22 | 重启出来的实例不是原守护 ⇒ 残留守护进程 | `pid` + 身份校验，`stop` 拒绝并提示 `--force`（有断言） |

## 四、给后来者的两条提醒

1. **改「会话/上下文生命周期」相关代码前，先看本表第 7 条与 F20**——这个坑在本仓库已经复发一次，代价是「浏览一切正常，重启守护后所有上下文静默失效」。
2. **改「文本截断」相关代码前，先看 F13**——它不会让测试报错（字符串还是合法的 UTF-16），只会让下游 JSON 序列化出 `\ufffd`、显示错位。

---

## 五、本实现自己的坑（2026-11-16 集中复盘）

不是外部历史的坑，是这一轮从「16 工具 → 7 工具 + conductor」改造里**真实踩到**的。

### 1. 错误被兜底吞掉 → 故障从「崩溃」变成「静默失效」

给观测加「记账失败不影响主流程」的 `try/catch` 是对的，但它同时把**实现错误**变成了**功能静默失效**：

```
现象：stop 守护后 restartCount 不加（看不出任何报错）
根因：normalizeReason 函数漏插入 → shutdown 时抛 ReferenceError → 被进程级兜底吞掉
```
**判据**：任何 `catch {}` 都要能回答「如果这里真出错了，调用方怎么发现？」——答不上来就该加日志或换成显式上报。

### 2. 对象字面量里重复初始化会静默覆盖种子值

```
现象：落盘文件里 restartCount 是 1，status 还是 0
根因：createRuntime 里既有「从文件种子化」的字段，又保留了旧的 persistedRestarts: 0
      → 对象字面量后者覆盖前者
```
**判据**：给对象加字段时，先 grep 该字段名是否已在同一字面量里出现过；「后写的赢」在对象字面量里不报错。

### 3. 同一事实三处表达 → 必然出现「一处对、两处错」

conductor 的记账曾有**三个写点**：工具层 append（缺 `at`/`client`、result 存 base64）、core `instrumentPage`（字段齐全）、core `recordStep`（可能是死代码）。

后果不是「有 bug」，而是**三个都不对**：
- 账本条目翻倍
- 按 `at` 排序时无时间戳的条目浮到首尾
- 按 `client` 过滤漏掉
- 一次截图条目 21 万字符，`entry` 读一次吃爆上下文

**判据**：同一个语义只允许一个写点。发现第二个写点时，先确认第一个是不是死代码——不要两个都留着「以防万一」。

### 4. 隐式默认值必须区分「读」与「写」，「开新的」不能被隐式化

给每个客户端隐式默认 ctx 时踩到的两条边界：
- **`status` 不注入默认 ctx**（除 `challenge`）：实测「不加限制时 connections 永远回不到 0」——只读探针不该因为看一眼状态就开一个上下文白占 CDP 连接
- **conductor 首步是 `open` → 不注入**：注入会让 `open` 从「开一个新的」变成「在默认 ctx 里加标签」，语义就错了；正确的是成功后**采纳**它产出的 ctx

**判据**：加隐式默认值前，把每个调用点分成「读探针 / 写操作 / 创建类操作」三类，只有第二类适用。

### 5. 半截截断会被误读成完整值

账本单字段超限时，`slice(0, 4096)` 会让调用方以为拿到了完整的值。正确做法是**整体替换**成 `<omitted len=N>` + `omitted: true`。

这与列表读取的 `truncated`/`fullLength` 是**两种语义**：
- 列表读取：告诉你在哪截的，还能用 `entry()` 取全文
- 落账保护：彻底不给半截内容，因为账本是「事后取证」用的，半截比没有更危险

### 6. 功能已有但发现不了 = 等于没做

`read({mode:'extract'})` 早就实现、有真断言、比同类实现还完整（支持 `@href` 取绝对地址、取不到给 `null`），但外部复测**完全不知道它存在**，以为「只能 eval 手写 `querySelectorAll`」，于是自己写了脚本。

**判据**：功能上线时问一句「使用者怎么知道该用它而不是手写？」——答不上来，这次改动就只完成了一半。修法通常不是加代码，是改工具描述的措辞。

### 7. 跨进程的 id 不是全局唯一（我犯的错）

写验收断言时想当然认为 `c1/c2` 全局唯一，实际是**进程内自增标签**——两个 stdio 壳都会拿到 `c1`（但指向不同 BrowserContext）。

如果我按错误的断言验收，成员要么通不过、要么造一个假的唯一 id。**判据**：写跨进程断言前，先确认该 id 的生成位置；看到「进程内」字样就不能跨进程比较。

### 8. bundle patch 的 `id` 撞上 profile 用户层 → 装了但从未加载

**现象**：插件装好了、文件齐全、能 `import`、`apply()` 手动调用也正常注册 7 个工具，但**宿主日志里完全没有注册行**，工具面里也没有那些工具。

**根因**：`cordis.patch.yml` 的 `- insert:` 行 `id`，与 profile 用户层已有的一行撞了：

```yaml
# profile 用户层（把本包接到 MCP 客户端）
- insert:
    - id: browser-conductor
      name: '@deepseek-ai/dsh-mcp-client'

# 我们包内的 bundle patch（同一 id）
- insert:
    - id: browser-conductor     # ← 撞名，这条被顶掉
      name: browser-conductor/dsh
```

同一个 `id` 只能有一行，后插的被忽略 ⇒ **DSH 壳从未挂载**。

**判据**：**bundle 的 `id` 必须与用户层任何 `id` 都不同**（我们是 `browser-conductor-dsh`）。这也是 `dsh-bundle-patch-must-insert` 那节「bundle 用 insert 后，用户层禁止再 insert 同一 id」的反向陷阱——两边都 insert 同 id 同样会挂。

**断言钉住**：`dsh.spec` 里断言 patch 的 `id` 必须是 `browser-conductor-dsh`，禁止裸 `browser-conductor`。

### 9. 同一个目录有两种绝对拼写 → 相对软链在不同拼写下解析到不同位置

**现象**：`readlink -f node_modules/xxx` 报"目标不存在"，判定为**断链**；换个路径拼写测，同一条链又解析正常。

**根因**：这一份数据目录有两个绝对路径指向同一个 inode：

```
规范拼写（宿主用）：/volume1/@appdata/DeepSeekHarness-NAS/0.2.2-rc.1/.dsh/profiles/web
别名拼写（人工习惯）：/volume1/VirtualDSM/DeepSeekHarness/.dsh/profiles/web
```

一条**相对**软链（`../../../../../../../VirtualDSM/...`）从规范拼写出发能正确解析，从别名拼写出发就落到 `/VirtualSDM/...`（少一层 `/volume1`，不存在）。

**判据**：
- 判断软链是否有效，必须用**宿主实际使用的那个拼写**（`@appdata`）去测，不能用别名
- 或者干脆用**绝对路径**软链，两种拼写都能解析（代价是换目录结构就失效）
- 报告「断链」前，先 `readlink -f` 两个拼写各测一次

### 10. 改了工作区却忘了同步「安装副本」→ 主实例跑的还是旧配置

**现象**：工作区的 `cordis.patch.yml` 已改成新的 `id`，但主实例行为没变。

**根因**：主实例读的是 `local-plugins/<pkg>/` 里的**副本**，不是工作区。改工作区只影响「从工作区直接跑」的路径（如 stdio 模式下的 `bin/mcp-browser.mjs`）。

**判据**：凡是「配置类文件」（patch / manifest / 声明的入口），改完要问一句「**主实例读的是哪一份**」，然后 `diff` 两份确认一致：
```bash
diff <工作区>/cordis.patch.yml <profile>/local-plugins/<pkg>/cordis.patch.yml
```
