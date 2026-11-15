# 归档：page.spec 里「不属于页面能力」的 19 条规格（daemon 11 + 随包技能 8）

> 归档日期：2026-11-16
> 来源：`test/spec/page.spec.mjs`（原始断言来自参考实现 `scripts/verify-provider.mjs`）
> 内容：两部分并列 —— A. 守护进程 / 自启命令 / 配置默认值（11 条）；B. 随包技能（8 条）
> 去向：语义由 `test/spec/daemon.spec.mjs` 覆盖（33 条）；配置默认值/解析在 `lib/core/config.mjs` 的纯函数测试里覆盖。

## 为什么归档而不是保留 todo（两类共同理由）

这 11 条测的是**守护进程语义与自启命令拼装**，不是页面能力。留在 `page.spec` 会造成两个问题：

1. 页面层的 todo 数字虚高，后来人以为「页面能力还缺一堆」；
2. daemon 那部分与 `daemon.spec` 形成同一事实的两处表达，改一处忘一处就是漂移；
3. 技能那部分在方案上已经取消（UI 外置、主包不带 skills），主包里根本没有落点。

归档不是删除：每条都记录了原始名字、原来源行号、以及现在由谁覆盖。若将来 daemon.spec 漏掉其中某条，按本表回填即可。

## A. 守护进程 / 自启命令 / 配置默认值（11 条）

| # | 原始规格名 | 原来源 | 现状 / 归属 |
|---|---|---|---|
| 1 | 守护进程 restart 真的重启了实例（F23） | verify-provider.mjs:L443 | daemon 域：`daemon.spec.mjs` 覆盖 restart 语义 |
| 2 | 会话活着时守护进程就是被 spawn 的那个（无自启介入） | verify-provider.mjs:L647 | daemon 域：属进程身份（pid 身份校验），`daemon.spec.mjs` 覆盖 |
| 3 | 最后一个会话关闭后守护进程自行退出（连接确实被释放） | verify-provider.mjs:L651 | daemon 域：靠 idleMs 触发，不适合单测等待；`daemon.spec.mjs` 用短 idleMs 覆盖 |
| 4 | 内核进程随后也被收走 | verify-provider.mjs:L652 | 同上（与第 3 条同一条链路） |
| 5 | 默认自启命令指向本包 bin/browsersvc.mjs | verify-provider.mjs:L742 | 不适用：新包没有 autoStartCommand 配置，守护由 `service.daemon.ensure()` 直接拉起 |
| 6 | 没配 autoStartCommand 也自启了一次 | verify-provider.mjs:L744 | 不适用：同上 |
| 7 | 冷启动自启一次后连上（开关被消费） | verify-provider.mjs:L793 | 不适用：同上 |
| 8 | 守护进程消失后能再次自启（F25 已复位） | verify-provider.mjs:L805 | 部分覆盖：`page.spec` 里「stop 后 ensure 能重新拉起」已断言；崩溃路径属 `daemon.spec` |
| 9 | 自启后仍连不上时不反复拉起（防风暴） | verify-provider.mjs:L811 | daemon 域：重启预算在 supervisor，`daemon.spec.mjs` 覆盖 |
| 10 | 默认自启命令带上 --idle-ms（idleMs 可配） | verify-provider.mjs:L828 | 不适用：无 autoStartCommand；idleMs 可配性由 `page.spec` 的 `config defaults` 断言覆盖 |
| 11 | 不配 idleMs 时不带该参数（保持向后兼容） | verify-provider.mjs:L832 | 不适用：同上 |

## 保留在 page.spec 里的部分（供对照，避免误以为漏了）

- `守护进程 stop 后 ensure 能重新拉起且 token 换新` —— 自愈链路的**页面侧可用性**断言，仍在 `page.spec`
- `config 默认值：maxTabs=5 / idleMs=300000 / viewport=1920×1080` —— 配置默认值断言，仍在 `page.spec`（纯函数）
- `idleMs 越界被拒绝（严格拒绝，不是静默夹取）` —— 仍在 `page.spec`；注意新实现选择**直接拒绝**，与旧实现「夹到 1000..24h」不同，属更强的语义


## B. 随包技能（8 条）

方案层面已取消：UI 与技能都不进主包（见 `docs/redesign-proposal.md`「外置件的边界」与
`docs/contract-proposal.md` §4.2「不提供 prompts/resources」）。主包既不注册技能，也没有
`skills.list()/get()` 这套 provider 接口，这 8 条在新架构里没有任何落点。

| # | 原始规格名 | 原来源 | 现状 |
|---|---|---|---|
| 1 | list() 返回两份随包技能 | verify-provider.mjs:L842 | 不适用：主包不带 skills |
| 2 | 候选身份＝内置（source=bundled，rank=BUNDLED_SKILL_RANK=600） | verify-provider.mjs:L845 | 不适用：技能候选机制不进主包 |
| 3 | 候选自带可定位的 resourceBase 目录 | verify-provider.mjs:L848 | 不适用：同上 |
| 4 | 候选形状满足 dsh-skill 校验（名字/描述/invocation） | verify-provider.mjs:L851 | 不适用：同上 |
| 5 | browser-runtime 保持 disable-model-invocation（模型不自动调用） | verify-provider.mjs:L857 | 不适用：同上 |
| 6 | get() 返回带正文的完整定义且正文已剥掉 frontmatter | verify-provider.mjs:L861 | 不适用：没有 get() 入口 |
| 7 | 读不到的技能不进候选（只留一行日志，不抛） | verify-provider.mjs:L867 | 不适用：同上 |
| 8 | Config 默认：注册内置技能开、落盘关（落盘会盖住内置那份） | verify-provider.mjs:L868 | 不适用：配置里没有技能项 |

> 若将来真做「DSH 便利壳」并重新引入技能注册，按本表回填到那个壳自己的规格文件里，
> **不要**塞回主包的 page.spec。
