/**
 * 规格：页面能力（导航/快照/读取/操作/求值）
 *
 * 全部来自参考实现的 verify-provider.mjs（共 110 条断言）。
 * 现在是 test.todo：实现到哪条，就把那条改成真断言并删掉 todo。
 * 判定标准请照抄原断言的语义，不要"差不多就行"——这些是历史缺陷换来的。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';

import { detectKernels } from '../../lib/shared/detect-browser-kernel.mjs';

test.todo('id 与配置一致');   // 来源: verify-provider.mjs:L143
test.todo('available() 为真');   // 来源: verify-provider.mjs:L144
test.todo('open() 返回字符串 session id');   // 来源: verify-provider.mjs:L167
test.todo('openUrl 后有一个 tab 且 url 正确');   // 来源: verify-provider.mjs:L170
test.todo('execute 返回 ok/value');   // 来源: verify-provider.mjs:L177
test.todo('execute 支持 args（arguments[0..n]）');   // 来源: verify-provider.mjs:L179
test.todo('execute 页面异常 → ok:false/exception');   // 来源: verify-provider.mjs:L181
test.todo('execute 超时被中断（不抛错）');   // 来源: verify-provider.mjs:L183
test.todo('页面线程被占死时自动重建标签页');   // 来源: verify-provider.mjs:L184
test.todo('卡死恢复后同一会话仍可用');   // 来源: verify-provider.mjs:L186
/**
 * L3（真浏览器）：snapshot 在真实页面上能返回 elements。
 *
 * 为什么单独抽出来：`Runtime.callFunctionOn` 缺 objectId 的 bug 就藏在这条路径上——
 * 无参分支（Runtime.evaluate）一直是对的，带参/注入脚本分支全挂。
 *
 * 门槛（不满足就 skip 并写明原因，不把"没环境"变成"失败"，也不放宽断言）：
 *  - 有可用内核：MCP_BROWSER_CHROME / MCP_BROWSER_WRAPPER 或 PATH 里能找到；
 *  - driver 可加载（装了 playwright-core/playwright）；
 *  - 内核能活过一个最小页面（有些机器缺字体时 chrome 会 SIGTRAP 崩掉，那是环境不是实现）。
 */
const L3_KERNEL = detectKernels(process.env, existsSync)[0] ?? null;
const L3_PLAYWRIGHT = await (async () => {
  for (const name of ['playwright-core', 'playwright']) {
    try {
      await import(name);
      return true;
    } catch { /* 试下一个 */ }
  }
  return false;
})();
const L3_SKIP = !L3_KERNEL
  ? '本机没有可用内核（设 MCP_BROWSER_CHROME 或用 wrapper）'
  : (!L3_PLAYWRIGHT ? 'driver 不可加载（未安装 playwright-core/playwright）' : false);

async function withRealPage(run) {
  const http = await import('node:http');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createService } = await import('../../lib/core/index.js');
  const { resolveConfig } = await import('../../lib/core/config.mjs');
  // 页面内容保持 ASCII：CJK 字体缺失会连带影响渲染，不该让语言成为断言前提
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<!doctype html><title>L3</title><h1>Heading</h1><a href="/next" id="lnk">link</a><button id="b">Button</button><input id="i" placeholder="input"><input id="name" value="abc">');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}/`;
  const root = mkdtempSync(join(tmpdir(), 'mcpb-page-'));
  const service = await createService({
    config: resolveConfig({ root, kernel: L3_KERNEL.path, port: 0, idleMs: 600000, startTimeoutMs: 30000 }, process.env),
  });
  try {
    await run({ service, origin });
  } finally {
    await service.daemon.stop().catch(() => {});
    await service.close().catch(() => {});
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test('snapshot 返回 url/title/elements', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-provider.mjs:L193 —— 真浏览器上必须给出非空 elements 与正确的 url/title
  await withRealPage(async ({ service, origin }) => {
    const { ctx } = await service.sessions.open({});
    await service.page.navigate({ ctx }, { action: 'goto', url: origin });
    const snap = await service.page.snapshot({ ctx }, {});
    assert.equal(snap.url, origin);
    assert.equal(snap.title, 'L3');
    assert.ok(Array.isArray(snap.elements) && snap.elements.length > 0, 'elements 不应为空数组');
    const first = snap.elements[0];
    for (const key of ['ref', 'kind', 'label', 'selector', 'x', 'y']) assert.ok(key in first, `元素缺字段 ${key}`);
  });
});
test.todo('snapshot 覆盖 button/link/input/select');   // 来源: verify-provider.mjs:L194
test.todo('snapshot 元素带 ref/selector/坐标');   // 来源: verify-provider.mjs:L195
test.todo('a11y 返回节点与 role');   // 来源: verify-provider.mjs:L197
test.todo('a11y 含按钮名');   // 来源: verify-provider.mjs:L198
test.todo('content txt 命中页面文本');   // 来源: verify-provider.mjs:L200
test.todo('content json 可解析且带 title/links');   // 来源: verify-provider.mjs:L203
test.todo('content markdown 含标题与链接');   // 来源: verify-provider.mjs:L205
test.todo('content html 支持 selector');   // 来源: verify-provider.mjs:L207
test.todo('content maxChars 触发 truncated');   // 来源: verify-provider.mjs:L209
test.todo('maxChars 不从代理对中间切开（F13）');   // 来源: verify-provider.mjs:L211
test.todo('waitFor 选择器就绪');   // 来源: verify-provider.mjs:L215
test.todo('waitFor 超时返回 ready:false');   // 来源: verify-provider.mjs:L217
test.todo('waitFor url 命中');   // 来源: verify-provider.mjs:L219
test.todo('click by text 触发页面行为');   // 来源: verify-provider.mjs:L224
test.todo('type 写入输入框');   // 来源: verify-provider.mjs:L227
test('setValue 返回 method=input 与 value', { skip: L3_SKIP || undefined }, async () => {
  // 来源: verify-provider.mjs:L229
  // 重点：契约要求**替换**语义（真机上曾出现"追加"）。
  await withRealPage(async ({ service, origin }) => {
    const { ctx } = await service.sessions.open({});
    await service.page.navigate({ ctx }, { action: 'goto', url: origin });
    const result = await service.page.setValue({ ctx }, { target: { by: 'css', value: '#name' }, value: 'hello' });
    assert.equal(result.method, 'input');
    assert.equal(result.value, 'hello', '原值 abc 必须被替换成 hello（不是 abchello）');
    const readBack = await service.page.read({ ctx }, { mode: 'value', target: { by: 'css', value: '#name' } });
    assert.equal(readBack.value, 'hello');
  });
});
test.todo('setValue 支持 contenteditable');   // 来源: verify-provider.mjs:L231
test.todo('check 勾选复选框');   // 来源: verify-provider.mjs:L233
test.todo('getValue 读回 checked');   // 来源: verify-provider.mjs:L235
test.todo('clearField 取消勾选');   // 来源: verify-provider.mjs:L237
test.todo('selectOption by text');   // 来源: verify-provider.mjs:L239
test.todo('a11y 反映未勾选（unchecked，看 IDL 属性而非 checked 特性）');   // 来源: verify-provider.mjs:L242
test.todo('a11y 反映 JS 勾选（checked）');   // 来源: verify-provider.mjs:L246
test.todo('scroll 生效');   // 来源: verify-provider.mjs:L249
test.todo('scroll toTop 生效');   // 来源: verify-provider.mjs:L252
test.todo('click 支持坐标');   // 来源: verify-provider.mjs:L254
test.todo('key 支持 Tab');   // 来源: verify-provider.mjs:L256
test.todo('scrape 计数与字段');   // 来源: verify-provider.mjs:L261
test.todo('scrape @attr href 已绝对化');   // 来源: verify-provider.mjs:L262
test.todo('fillForm 逐字段结果');   // 来源: verify-provider.mjs:L264
test.todo('fillForm submitted=false 时不提交');   // 来源: verify-provider.mjs:L265
test.todo('screenshot 返回 dataUrl');   // 来源: verify-provider.mjs:L269
test.todo('screenshot savePath 落盘');   // 来源: verify-provider.mjs:L272
test.todo('screenshot maxWidth/maxHeight 等比缩小');   // 来源: verify-provider.mjs:L275
test.todo('screenshot fullPage/jpeg 可用');   // 来源: verify-provider.mjs:L277
test.todo('download 落盘');   // 来源: verify-provider.mjs:L279
test.todo('downloadDir 内的新路径可写入');   // 来源: verify-provider.mjs:L288
test.todo('都不存在时默认 ~/Downloads');   // 来源: verify-provider.mjs:L300
test.todo('存在本地化目录时优先用它');   // 来源: verify-provider.mjs:L302
test.todo('存在的 XDG_DOWNLOAD_DIR 最优先');   // 来源: verify-provider.mjs:L306
test.todo('不存在的 XDG_DOWNLOAD_DIR 被忽略');   // 来源: verify-provider.mjs:L308
test.todo('默认目录内的路径可写入且目录被建出来');   // 来源: verify-provider.mjs:L332
test.todo('newTab 打开第二个 tab 且成为活动页');   // 来源: verify-provider.mjs:L343
test.todo('switchTab 切换活动页');   // 来源: verify-provider.mjs:L346
test.todo('closeTab 关闭标签');   // 来源: verify-provider.mjs:L349
test.todo('back 回到上一页');   // 来源: verify-provider.mjs:L353
test.todo('forward 前进');   // 来源: verify-provider.mjs:L356
test.todo('reload 保持当前页');   // 来源: verify-provider.mjs:L359
test.todo('history 记录 seq/action/at');   // 来源: verify-provider.mjs:L361
test.todo('replay 重放 navigate');   // 来源: verify-provider.mjs:L366
test.todo('detectChallenge 识别 hcaptcha');   // 来源: verify-provider.mjs:L369
test.todo('detectChallenge 正常页为未拦截');   // 来源: verify-provider.mjs:L372
test.todo('4 个并发 open 各自拿到会话');   // 来源: verify-provider.mjs:L376
test.todo('并发 attach 后每个会话都可用（旧连接不会顶掉新连接）');   // 来源: verify-provider.mjs:L378
test.todo('flushAuth 导出 cookie（含 url 字段）');   // 来源: verify-provider.mjs:L385
test.todo('新 session 隔离：看不到 A 的 cookie');   // 来源: verify-provider.mjs:L389
test.todo('restoreAuth 注入成功');   // 来源: verify-provider.mjs:L392
test.todo('reset 清空标签与历史');   // 来源: verify-provider.mjs:L398
test.todo('close 幂等');   // 来源: verify-provider.mjs:L402
test.todo('重启前会话可用');   // 来源: verify-provider.mjs:L413
test.todo('守护进程 restart 真的重启了实例（F23）');   // 来源: verify-provider.mjs:L443
test.todo('重启后 token 已换新');   // 来源: verify-provider.mjs:L444
test.todo('重启后同一个 session id 仍可用（F22）');   // 来源: verify-provider.mjs:L450
test.todo('复活后的会话可以继续导航');   // 来源: verify-provider.mjs:L458
test.todo('maxTabs:3 时允许 3 个标签（首开 + 2 次 newTab）');   // 来源: verify-provider.mjs:L483
test.todo('第 4 个标签报 BROWSER_TAB_LIMIT');   // 来源: verify-provider.mjs:L490
test.todo('报错文案带上限与现有标签的 URL');   // 来源: verify-provider.mjs:L491
test.todo('拒绝后标签数不变（不留半开的页）');   // 来源: verify-provider.mjs:L496
test.todo('关掉一个后槽位释放、又能开');   // 来源: verify-provider.mjs:L499
test.todo('reset_session 收回成 1 个标签');   // 来源: verify-provider.mjs:L501
test.todo('viewport() 报出配置里的初值');   // 来源: verify-provider.mjs:L530
test.todo('新页面按配置的分辨率打开');   // 来源: verify-provider.mjs:L535
test.todo('改分辨率立刻作用到已打开的页面');   // 来源: verify-provider.mjs:L539
test.todo('新会话沿用改过的分辨率（设置被记住）');   // 来源: verify-provider.mjs:L546
test.todo('越界分辨率被夹到下限 640×360');   // 来源: verify-provider.mjs:L548
test.todo('会话活着时守护进程就是被 spawn 的那个（无自启介入）');   // 来源: verify-provider.mjs:L647
test.todo('最后一个会话关闭后守护进程自行退出（连接确实被释放）');   // 来源: verify-provider.mjs:L651
test.todo('内核进程随后也被收走');   // 来源: verify-provider.mjs:L652
test.todo('再次调用自动拉起守护进程并可用（自愈）');   // 来源: verify-provider.mjs:L656
test.todo('自启后重试带上了新 token（第一次尝试无 token）');   // 来源: verify-provider.mjs:L707
test.todo('默认自启命令指向本包 bin/browsersvc.mjs');   // 来源: verify-provider.mjs:L742
test.todo('没配 autoStartCommand 也自启了一次');   // 来源: verify-provider.mjs:L744
test.todo('冷启动自启一次后连上（开关被消费）');   // 来源: verify-provider.mjs:L793
test.todo('守护进程消失后能再次自启（F25 已复位）');   // 来源: verify-provider.mjs:L805
test.todo('自启后仍连不上时不反复拉起（防风暴）');   // 来源: verify-provider.mjs:L811
test.todo('maxTabs 默认 5');   // 来源: verify-provider.mjs:L822
test.todo('idleMs 默认 300000（5 分钟）');   // 来源: verify-provider.mjs:L823
test.todo('viewportWidth/Height 默认 1920×1080（0.8.2 起）');   // 来源: verify-provider.mjs:L824
test.todo('默认自启命令带上 --idle-ms（idleMs 可配）');   // 来源: verify-provider.mjs:L828
test.todo('idleMs 越界被夹到 1000..24h（不让自启直接失败）');   // 来源: verify-provider.mjs:L829
test.todo('不配 idleMs 时不带该参数（保持向后兼容）');   // 来源: verify-provider.mjs:L832
test.todo('list() 返回两份随包技能');   // 来源: verify-provider.mjs:L842
test.todo('候选身份＝内置（source=bundled，rank=BUNDLED_SKILL_RANK=600）');   // 来源: verify-provider.mjs:L845
test.todo('候选自带可定位的 resourceBase 目录');   // 来源: verify-provider.mjs:L848
test.todo('候选形状满足 dsh-skill 校验（名字/描述/invocation）');   // 来源: verify-provider.mjs:L851
test.todo('browser-runtime 保持 disable-model-invocation（模型不自动调用）');   // 来源: verify-provider.mjs:L857
test.todo('get() 返回带正文的完整定义且正文已剥掉 frontmatter');   // 来源: verify-provider.mjs:L861
test.todo('读不到的技能不进候选（只留一行日志，不抛）');   // 来源: verify-provider.mjs:L867
test.todo('Config 默认：注册内置技能开、落盘关（落盘会盖住内置那份）');   // 来源: verify-provider.mjs:L868
