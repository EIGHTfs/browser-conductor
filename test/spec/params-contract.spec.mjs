/**
 * 参数契约断言（纯逻辑，不起浏览器）。
 *
 * 钉死两件事：
 * 1. **每个动作都声明 `additionalProperties: false`** —— 参数名写错时必须报错。
 *    旧行为是静默忽略：把元素定位写成 `selector` 会「成功」返回整页图，错的图比报错更难发现。
 * 2. **每个动作都声明了 `ctx`** —— 收紧校验之后，没声明 `ctx` 的动作会把正常调用当成未知参数拦掉。
 *
 * 这两条以前靠人工检查，新增动作时很容易漏（`screenshot` 之外的动作就漏了很久）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const STEPS_DIR = new URL('../../lib/tools/_internal/steps/', import.meta.url);
const TOOLS_DIR = new URL('../../lib/tools/', import.meta.url);

/** 收集所有「动作」的 parameters（conductor 的 steps/* 与独立工具都算）。 */
async function loadAllParameterModules() {
  const mods = [];
  for (const file of fs.readdirSync(STEPS_DIR).filter((f) => f.endsWith('.mjs') && f !== 'index.mjs')) {
    const mod = await import(new URL(file, STEPS_DIR).href);
    if (mod.parameters) mods.push({ name: `step:${file.replace('.mjs', '')}`, parameters: mod.parameters });
  }
  for (const dir of fs.readdirSync(TOOLS_DIR)) {
    if (dir === '_internal') continue;
    const entry = path.join(TOOLS_DIR.pathname, dir, 'index.js');
    if (!fs.existsSync(entry)) continue;
    const mod = await import(new URL(`./${dir}/index.js`, TOOLS_DIR).href);
    if (mod.parameters) mods.push({ name: `tool:${dir}`, parameters: mod.parameters });
  }
  return mods;
}

test('每个动作都声明 additionalProperties: false（参数名写错必须报错）', async () => {
  const mods = await loadAllParameterModules();
  assert.ok(mods.length >= 10, `应至少扫到 10 个动作，实际 ${mods.length}`);

  const offenders = mods.filter((m) => m.parameters.additionalProperties !== false).map((m) => m.name);
  assert.deepEqual(offenders, [], `这些动作没声明 additionalProperties:false：${offenders.join(', ')}`);
});

test('每个动作都声明了 ctx（否则收紧校验会误伤正常调用）', async () => {
  const mods = await loadAllParameterModules();
  const offenders = mods
    .filter((m) => !Object.hasOwn(m.parameters.properties ?? {}, 'ctx'))
    .map((m) => m.name);
  assert.deepEqual(offenders, [], `这些动作没声明 ctx：${offenders.join(', ')}`);
});

test('这些动作里没有把内部透传字段写进 parameters（__index/__step 不该出现在契约里）', async () => {
  const mods = await loadAllParameterModules();
  const offenders = mods
    .filter((m) => {
      const keys = Object.keys(m.parameters.properties ?? {});
      return keys.some((k) => k.startsWith('__'));
    })
    .map((m) => m.name);
  assert.deepEqual(offenders, [], `这些动作把内部字段写进契约了：${offenders.join(', ')}`);
});
