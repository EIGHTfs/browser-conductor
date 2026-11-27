/**
 * playwright 适配层的**懒加载缓存**断言。
 *
 * 这一组存在的理由：早期实现用 `pending ??= loadPlaywright()`，加载失败会把 rejected Promise
 * 永久缓存下来 —— 之后依赖补齐（换 wrapper、装好 playwright-core）也一直报「缺少 playwright-core」，
 * 只能重启宿主才能恢复。这种缺陷在「本机已装依赖」的环境里跑任何功能测试都测不到，只能单独断言。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeApiLoader } from '../../lib/core/driver/playwright.mjs';

test('首次加载失败会抛错（不吞异常）', async () => {
  let calls = 0;
  const loader = async () => {
    calls += 1;
    throw new Error('缺少 playwright-core');
  };
  const api = makeApiLoader(loader);

  await assert.rejects(() => api(), /缺少 playwright-core/);
  assert.equal(calls, 1);
});

test('失败不缓存：依赖补齐后能恢复（同一个 loader 实例）', async () => {
  // 第一次失败，第二次成功 —— 模拟「先缺依赖，后来装好了」
  let calls = 0;
  const loader = async () => {
    calls += 1;
    if (calls === 1) throw new Error('缺少 playwright-core');
    return { chromium: { name: 'fake-chromium' } };
  };
  const api = makeApiLoader(loader);

  await assert.rejects(() => api(), /缺少 playwright-core/);
  const recovered = await api();                    // 关键断言：第二次不该继续失败
  assert.equal(recovered.chromium.name, 'fake-chromium');
  assert.equal(calls, 2, '失败后必须重新尝试加载');
});

test('成功后缓存：多次调用只加载一次', async () => {
  let calls = 0;
  const loader = async () => {
    calls += 1;
    return { chromium: { name: 'fake-chromium' } };
  };
  const api = makeApiLoader(loader);

  const first = await api();
  const second = await api();
  const third = await api();

  assert.equal(calls, 1, '成功后必须复用缓存，不能每次 import');
  assert.equal(first, second);
  assert.equal(second, third);
});

test('并发首次调用只触发一次加载', async () => {
  let calls = 0;
  const loader = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { chromium: { name: 'fake-chromium' } };
  };
  const api = makeApiLoader(loader);

  const [a, b, c] = await Promise.all([api(), api(), api()]);
  assert.equal(calls, 1, '并发场景也不该重复加载');
  assert.equal(a, b);
  assert.equal(b, c);
});
