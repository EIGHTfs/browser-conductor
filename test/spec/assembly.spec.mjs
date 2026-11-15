/**
 * 规格：插件装配与客户端半边
 *
 * 全部来自参考实现的 verify-bundle.mjs（共 76 条断言）。
 * 现在是 test.todo：实现到哪条，就把那条改成真断言并删掉 todo。
 * 判定标准请照抄原断言的语义，不要"差不多就行"——这些是历史缺陷换来的。
 */
import { test } from 'node:test';

test.todo('tarball 里没有 plugin/package.json（交付包只有根包）');   // 来源: verify-bundle.mjs:L97
test.todo('tarball 里唯一的 dsh 组合包是根包（tools/seam-probe 只是诊断插件）');   // 来源: verify-bundle.mjs:L99
test.todo('tarball 含接缝/工具转出口');   // 来源: verify-bundle.mjs:L100
test.todo('tarball 含 bundle patch');   // 来源: verify-bundle.mjs:L101
test.todo('tarball 含守护进程 CLI');   // 来源: verify-bundle.mjs:L102
test.todo('tarball 含随包全局技能（两份 SKILL.md + browser-runtime 的脚本）');   // 来源: verify-bundle.mjs:L103
test.todo('tarball 含内置技能提供者（src/skill-provider.mjs 与 skills/ 一起发货）');   // 来源: verify-bundle.mjs:L109
test.todo('add 退出码 0');   // 来源: verify-bundle.mjs:L118
test.todo('依赖里出现本包（file: tarball 引用）');   // 来源: verify-bundle.mjs:L120
test.todo('dsh.profile.bundles 追加了本包');   // 来源: verify-bundle.mjs:L123
test.todo('bundles 里没有 dsh-builtin-browser（它是依赖，不是组合包）');   // 来源: verify-bundle.mjs:L124
test.todo('接缝依赖被装进 profile（shims 才能解析）');   // 来源: verify-bundle.mjs:L126
test.todo('装好的包没有子 package.json');   // 来源: verify-bundle.mjs:L128
test.todo('装好的包里 browsersvc 存在且可执行');   // 来源: verify-bundle.mjs:L130
test.todo('出现本包层');   // 来源: verify-bundle.mjs:L138
test.todo('browser 行由本包挂出并选中 cdp-daemon');   // 来源: verify-bundle.mjs:L139
test.todo('tool-browser 行由本包挂出');   // 来源: verify-bundle.mjs:L142
test.todo('browser-cdp provider 行已插入');   // 来源: verify-bundle.mjs:L144
test.todo('本包三行没有 not found');   // 来源: verify-bundle.mjs:L145
test.todo('defaultAutoStartCommand 指向装进来的 browsersvc');   // 来源: verify-bundle.mjs:L155
test.todo('能找到宿主 @deepseek-ai（补 profiles/node_modules 用）');   // 来源: verify-bundle.mjs:L168
test.todo('browser 转出口的导出键与源模块一致');   // 来源: verify-bundle.mjs:L187
test.todo('tool-browser 转出口的导出键与源模块一致');   // 来源: verify-bundle.mjs:L189
test.todo('本包入口在只声明 peer 时仍可 import（schemastery 解析到宿主）');   // 来源: verify-bundle.mjs:L221
test.todo('本包不携带自己的 @deepseek-ai/schemastery（peer 由宿主提供）');   // 来源: verify-bundle.mjs:L222
test.todo('读得到宿主 DSH 与接缝版本');   // 来源: verify-bundle.mjs:L224
test.todo('真实接缝通过启动期探测（0 fatal）');   // 来源: verify-bundle.mjs:L225
test.todo('接缝缺默认导出 → 探测判死并说清缺什么');   // 来源: verify-bundle.mjs:L226
test.todo('tool-browser 缺 apply → 探测判死');   // 来源: verify-bundle.mjs:L228
test.todo('tool-browser 的 inject 缺 browser → 探测判死');   // 来源: verify-bundle.mjs:L229
test.todo('未知宿主版本只告警、不阻断');   // 来源: verify-bundle.mjs:L231
test.todo('探测失败的人话带包名与期望面');   // 来源: verify-bundle.mjs:L234
test.todo('接缝工具面仍是 33 个且含 browser_a11y（变了就同步 README 工具表与计数）');   // 来源: verify-bundle.mjs:L239
test.todo('tarball 里带 plugin/client.js');   // 来源: verify-bundle.mjs:L255
test.todo('package.json 声明 exports["./client"] 与 dsh.client.platform=web');   // 来源: verify-bundle.mjs:L256
test.todo('客户端入口走 window.__ModuleLoader__.load 且 id = 包名');   // 来源: verify-bundle.mjs:L259
test.todo('factory 返回标准 cordis 插件（apply + inject: slots）');   // 来源: verify-bundle.mjs:L262
test.todo('apply 把看板注册到 shell.overlay（list 槽，自带 id）');   // 来源: verify-bundle.mjs:L264
test.todo('看板组件能渲染（没有数据时回落胶囊）');   // 来源: verify-bundle.mjs:L267
test.todo('客户端半边引用实时窗口的三条路由（与服务端一字不差）');   // 来源: verify-bundle.mjs:L268
test.todo('客户端半边引用两条写路由（清日志 / 改分辨率）');   // 来源: verify-bundle.mjs:L270
test.todo('客户端半边导出可测的纯函数（几何夹取 / 设置规整 / 外观样式）');   // 来源: verify-bundle.mjs:L272
test.todo('窗口几何夹取：超界收进视口、没记过位置时摆正中');   // 来源: verify-bundle.mjs:L275
test.todo('窗口几何夹取认「面板间距」：可用区域扣掉两侧边距，落位不贴边');   // 来源: verify-bundle.mjs:L280
test.todo('窗口几何夹取认「顶部留白」：窗口不许压到宿主顶栏，且竖直方向在留白之下居中');   // 来源: verify-bundle.mjs:L283
test.todo('顶部留白自动量：贴顶 + 够宽 + 高度合理里取最高的；量不到按 48；手填夹到 0~200');   // 来源: verify-bundle.mjs:L288
test.todo('顶部留白上限生效：手填 60px 时窗口高度收在「视口 − 留白」以内，且不越下边界');   // 来源: verify-bundle.mjs:L292
test.todo('贴合画面比例：优先用真实帧尺寸、没帧按设置的分辨率、给不出就不锁比例');   // 来源: verify-bundle.mjs:L295
test.todo('两项新设置（0.8.2）：顶部留白默认 auto（可手填 0~200）、贴合画面比例默认开');   // 来源: verify-bundle.mjs:L298
test.todo('设置规整：越界夹取、非法入口回落网页、新键有默认值（含 0.8.2 的新默认：不自动取帧 / 1920×1080 / 40% 毛玻璃）');   // 来源: verify-bundle.mjs:L303
test.todo('窗口外观规整：颜色只认主题/无/6 位十六进制、不透明度夹到可读范围、未知玻璃档回落毛玻璃');   // 来源: verify-bundle.mjs:L313
test.todo('窗口外观样式：自定义色 + 液态玻璃出高光与内圈描边，无边框 + 关玻璃出全透明边与零模糊；内部分区随透明度、分隔线随自定义色');   // 来源: verify-bundle.mjs:L317
test.todo('设置规整：像素量与分辨率档位越界一律拉回');   // 来源: verify-bundle.mjs:L335
test.todo('胶囊四角定位只给对角两边的偏移、非法值回落左上');   // 来源: verify-bundle.mjs:L340
test.todo('胶囊偏移可自定义（水平 30 / 垂直 60 直接落到命中角）');   // 来源: verify-bundle.mjs:L345
test.todo('胶囊「自由」位置：直接给 left/top，超出视口按自身尺寸夹回屏内（存储范围放宽到 0~10000）');   // 来源: verify-bundle.mjs:L349
test.todo('胶囊起点换算：自由读坐标、贴角按角 + 偏移 + 尺寸算、越界夹回（切到自由/起拖都不跳）');   // 来源: verify-bundle.mjs:L355
test.todo('胶囊可拖动接线：指针事件 + 指针捕获 + 拖动阈值 + 自由档 + 拖动期抓手/禁触摸滚动');   // 来源: verify-bundle.mjs:L361
test.todo('实时画面「最大边」默认提到 1920（0.8.3：与默认视口同长边，不再先缩后放）');   // 来源: verify-bundle.mjs:L366
test.todo('取帧开关跨页签记忆：切回「网页」自动续上，不用再点「开始」（组件外记忆 + 默认值看「打开即取帧」 + 变化回写）');   // 来源: verify-bundle.mjs:L368
test.todo('地址栏输入补协议（与宿主 normalizeUrl 同规则，空串不提交）');   // 来源: verify-bundle.mjs:L371
test.todo('客户端只 require 平台种子表内的包（否则要打包或写进 dsh.client.inject）');   // 来源: verify-bundle.mjs:L379
test.todo('空目录时 skills 报全部缺失且退出码 0');   // 来源: verify-bundle.mjs:L391
test.todo('--install 把 7 个技能文件（含 scripts/）装进技能根目录');   // 来源: verify-bundle.mjs:L396
test.todo('写入归属台账（版本 = 包版本，7 条哈希）');   // 来源: verify-bundle.mjs:L403
test.todo('重复安装是幂等的（7 个已最新、不重写台账）');   // 来源: verify-bundle.mjs:L408
test.todo('磁盘上被改过的技能不覆盖（跳过 1 并说清原因）');   // 来源: verify-bundle.mjs:L415
test.todo('--force 才覆盖（升级 1 且内容回到随包版本）');   // 来源: verify-bundle.mjs:L422
test.todo('skills --json 列出每个文件的状态与哈希（可被脚本消费）');   // 来源: verify-bundle.mjs:L428
test.todo('插件把随包技能注册成内置提供者（registerProvider + rank 600 + 默认开）');   // 来源: verify-bundle.mjs:L435
test.todo('插件仍保留可选的落盘同步（syncSkills 打开时才写文件 + skillsDir 可配）');   // 来源: verify-bundle.mjs:L441
test.todo('--uninstall 保留用户改过的 1 个、撤掉其余 6 个（台账留在原地）');   // 来源: verify-bundle.mjs:L448
test.todo('--uninstall 撤净后删掉台账、不留空目录（技能回到只由内置提供者提供）');   // 来源: verify-bundle.mjs:L458
test.todo('remove 退出码 0');   // 来源: verify-bundle.mjs:L469
test.todo('依赖里不再有本包');   // 来源: verify-bundle.mjs:L471
test.todo('dsh.profile.bundles 里不再有本包');   // 来源: verify-bundle.mjs:L472
