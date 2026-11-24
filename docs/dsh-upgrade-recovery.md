# DSH 升级后的插件恢复手册

> 适用：DSH 升级（如 `0.2.2-rc.1` → `0.2.2-rc.4`）后，插件「装了但不可用」。
> 本文记录 2026-11-19 一次真实故障的诊断与修复全过程，可照着复用。

## 一、现象

升级 DSH 到新版本后：

- `browser-conductor` 的 **MCP 面工具（`mcp__browser_conductor__*`）消失**
- 但 **DSH 壳工具（`browser_conductor__*`）仍然在**（7 个都在）
- 浏览器守护进程没起（`browser 相关进程: 0`）

**关键点：「部分可用」比「全挂」更迷惑** —— 容易误判成"插件坏了"，实际是被拆成两条独立路径：
- MCP 面走 `@deepseek-ai/dsh-mcp-client`（**会被版本检查拦截**）
- DSH 壳走 bundle patch（**不受 mcp-client 版本影响**）

## 二、诊断（一条命令定位）

```bash
# 新版本的数据目录（升级会建新目录，旧配置不自动迁移）
N=/volume1/@appdata/DeepSeekHarness-NAS/<新版本>/.dsh
grep -o 'disabling profile plugin row "[^"]*"' "$N/DeepSeekHarness-NAS.log" | sort -u
```

本次输出只有一行：

```
disabling profile plugin row "browser-conductor"
```

再取完整原因：

```bash
grep -o 'Plugin @deepseek-ai/dsh-mcp-client@[^,]*is incompatible with dsh [^:]*: requirements {[^}]*}' \
  "$N/DeepSeekHarness-NAS.log" | head -1
```

输出（关键）：

```
Plugin @deepseek-ai/dsh-mcp-client@0.2.2-rc.1 is incompatible with dsh 0.2.2-rc.4:
requirements {"@deepseek-ai/dsh-attachment":"0.2.2-rc.1","@deepseek-ai/dsh-llm":"0.2.2-rc.1",
              "@deepseek-ai/dsh-scope":"0.2.2-rc.1","@deepseek-ai/dsh-subprocess":"0.2.2-rc.1",
              "@deepseek-ai/dsh-timeout":"0.2.2-rc.1","@deepseek-ai/dsh-tools":"0.2.2-rc.1",
              "@deepseek-ai/dsh-mcp-resources":"0.2.2-rc.1","@deepseek-ai/dsh-system-prompt":"0.2.2-rc.1"}
```

## 三、根因

**`dsh-mcp-client` 的依赖是「精确版本」而不是范围**：它要求宿主的 8 个 `@deepseek-ai/dsh-*` 核心包**全部等于 `0.2.2-rc.1`**。

宿主升级到 `0.2.2-rc.4` 后精确匹配失败 → DSH 判定插件不兼容 → **自动禁用该 loader 行**（不报错，只打一行 `disabling profile plugin row`）。

**这不是插件 bug，是设计使然**：核心包版本必须与宿主一致，否则内部 API 可能已经变了。

## 四、修复

### 1. 确认可用版本

```bash
curl -s "https://registry.npmjs.org/@deepseek-ai/dsh-mcp-client" | \
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
    const j=JSON.parse(s);
    console.log(Object.keys(j.versions).filter(v=>v.startsWith('0.2.2')).join(', '));
  })"
```

要选**与宿主版本一致**的那个（本次是 `0.2.2-rc.4`）。

### 2. 升级（官方 CLI 在本机静默失败，用 pnpm 兜底）

```bash
P=/volume1/@appdata/DeepSeekHarness-NAS/<新版本>/.dsh/profiles/web
cp "$P/package.json" "$P/package.json.bak.$(date +%s)"     # 先备份

cd "$P"
pnpm add "@deepseek-ai/dsh-mcp-client@<宿主版本>"
```

**为什么不用 `dsh plugin add`**：本机上它 **exit 0 但什么都没改**（静默失败）——同样的挂住现象在 `dsh --profile web --dump-config` 上也出现过，属环境问题。

### 3. 验证安装

```bash
node -e "const j=require('$P/package.json');console.log(j.dependencies['@deepseek-ai/dsh-mcp-client'])"
node -e "console.log(require('$P/node_modules/@deepseek-ai/dsh-mcp-client/package.json').version)"
```

两者都应等于宿主版本。

### 4. 重启生效

插件重新加载才生效（重启前需人工确认，规则见 `dsh-restart-gate`）。

重启后验证：

```bash
grep -c "browser-conductor\|mcp_browser" "$N/DeepSeekHarness-NAS.log"
grep "disabling profile plugin row" "$N/DeepSeekHarness-NAS.log" | wc -l   # 应为 0
```

## 五、通用化：升级后必查的三件事

每次 DSH 升级后（新版本会建新数据目录 `@appdata/DeepSeekHarness-NAS/<version>/.dsh`）：

| # | 检查 | 命令 |
|---|---|---|
| 1 | **有没有被禁用的行** | `grep 'disabling profile plugin row' <新版本>/DeepSeekHarness-NAS.log \| sort -u` |
| 2 | **被禁原因** | `grep -o 'Plugin [^ ]* is incompatible with dsh [^:]*' <log> \| head` |
| 3 | **lock 核心包版本的插件有哪些** | 对每个插件：`node -e "console.log(require('<p>/package.json').dependencies)"` 看是否精确锁 `@deepseek-ai/dsh-*` |

**判断规则**：
- 依赖写成**精确版本**（`"0.2.2-rc.1"`）→ 每次升级都要跟着升
- 依赖写成**范围**（`"^3.18.1"` 或 `">=0.2.0"`）→ 升级通常无需动
- 只依赖非核心包（如 `schemastery`）→ 不受影响（本次 `dsh-browser-service@0.8.4` 就是这种）

## 六、本次受影响的清单

| 插件 | 依赖写法 | 升级后 |
|---|---|---|
| `@deepseek-ai/dsh-mcp-client@0.2.2-rc.1` | **精确锁 8 个核心包** | ❌ 被禁 → 已升到 `0.2.2-rc.4` |
| `browser-conductor`（我们的） | bundle patch，不依赖 mcp-client | ⚠️ **MCP 面随 mcp-client 一起被禁**；DSH 壳不受影响 |
| `dsh-browser-service@0.8.4` | 只 `peerDeps: schemastery` | ✅ 未受影响 |

**由此得到的架构教训**：把能力同时暴露成「MCP 面」和「DSH 壳」两条独立路径是有价值的——一条被宿主版本检查拦掉时，另一条还在。这次 DSH 壳救了场。

## 七、排查陷阱（本次踩过）

| 陷阱 | 真相 |
|---|---|
| 看到 `browser 相关进程: 0` 就以为守护坏了 | 守护是**懒启动**，没调用就不起。真正的问题是工具根本没注册（行被禁） |
| 查旧数据目录（`<旧版本>/.dsh`）的配置 | 升级建的是**新目录**，旧目录的配置不会再被读 |
| 以为「装了就在」 | 装（文件在 `local-plugins/`）+ 登记（`bundles`）≠ **加载成功**（还要过版本检查） |

## 八、项目目录改名后软链断掉（2026-11-25 实际发生）

**现象**：插件页显示 `未运行 · 包不可用`，原因为：

```
dsh: cannot resolve profile bundle "browser-conductor" from the dsh installation
or <profile>; run 'dsh plugin --profile web install' if its dependency is not installed
```

**根因（不是「修过又坏」，是改名漏了一处）**：

| 位置 | 内容 | 状态 |
|---|---|---|
| `profile/package.json` 的 `dependencies` | `link:/.../工作区/<新名>` | ✅ 改名时已改 |
| `profile/node_modules/<包名>` 软链 | 指向 `工作区/<旧名>` | ❌ 断链（旧目录已不存在） |
| **`profile/pnpm-lock.yaml`** | 仍写 `link:/.../工作区/<旧名>`（specifier 与 version 两处） | ❌ **没改** |

`pnpm` **以 lockfile 为准**：任何一次 `pnpm install`（包括错误提示里建议的 `dsh plugin install`）都会按 lockfile 把软链"修复"成旧路径 → 刚修好又被改坏。

**判据**：**目录改名后，`package.json` 与 `pnpm-lock.yaml` 必须同时改**。只改 `package.json` 的话，下一次 `pnpm install` 就会把软链改回去。

**修复**：

```bash
P=<profile 目录>
cd "$P"
cp pnpm-lock.yaml "pnpm-lock.yaml.bak.$(date +%s)"          # 备份

# 把 lockfile 里的旧目录名改成新名（specifier 与 version 两处一起）
# 注意：lockfile 里可能同时存在「绝对路径」与「相对路径」两种写法，两处都要改
node -e "
const fs=require('fs');const t=fs.readFileSync('pnpm-lock.yaml','utf8');
fs.writeFileSync('pnpm-lock.yaml', t.split('工作区/<旧名>').join('工作区/<新名>'));
"

pnpm install                                                  # 按新 lockfile 重建软链
readlink -f node_modules/<包名>                               # 必须能解析
cd "$P" && node -e "import('<包名>/dsh').then(m=>console.log('OK', m.TOOL_PREFIX))"
```

**防再犯**：

- 改名脚本 / 迁移脚本里，把 `pnpm-lock.yaml` 与 `package.json` **列在同一张清单**上
- 项目自带自检脚本（`scripts/selfcheck.mjs`）只验证「包入口可加载」，验证不到 profile 侧的软链 —— **profile 侧的检查要单独做**：`readlink -f <profile>/node_modules/<包名>`

