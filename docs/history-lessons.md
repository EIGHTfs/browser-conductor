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
