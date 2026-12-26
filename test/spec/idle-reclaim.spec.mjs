/**
 * 空闲回收的两个兜底机制（纯逻辑 / 本地 TCP，不起真浏览器）。
 *
 * 存在的理由：旧实现只在 `connections === 0` 时回收。实测一条僵尸连接挂住 13 个上下文
 * 跑了一天多，chrome GPU 子进程空转 80%+。所以加了两条兜底：
 * 1. 连接最大寿命（proxy 层强拆半开/僵尸连接）
 * 2. staleIdleMs（有连接但长时间无工具活动也回收）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';

import { DEFAULTS, resolveConfig } from '../../lib/core/config.mjs';
import { createProxy } from '../../lib/core/proxy/index.mjs';

test('配置：两个新参数有合理默认，且能通过 CLI 覆盖', () => {
  assert.equal(DEFAULTS.staleIdleMs, 900_000);
  assert.equal(DEFAULTS.maxConnectionMs, 600_000);
  const config = resolveConfig(
    { root: '/tmp/idle-reclaim-cfg', kernel: 'x', port: 0, staleIdleMs: 2000, maxConnectionMs: 1500 },
    {},
  );
  assert.equal(config.staleIdleMs, 2000);
  assert.equal(config.maxConnectionMs, 1500);
});

test('配置：越界值拒绝（沿用既有数值校验）', () => {
  assert.throws(
    () => resolveConfig({ root: '/tmp/idle-reclaim-cfg', kernel: 'x', port: 0, staleIdleMs: 1 }, {}),
    /无效的 staleIdleMs/,
  );
  assert.throws(
    () => resolveConfig({ root: '/tmp/idle-reclaim-cfg', kernel: 'x', port: 0, maxConnectionMs: 0 }, {}),
    /无效的 maxConnectionMs/,
  );
});

test('proxy：createProxy 接受 maxConnectionMs 并暴露 connections', async () => {
  const { createProxy } = await import('../../lib/core/proxy/index.mjs');
  const proxy = createProxy({ listenPort: 0, targetPort: 1, token: 't', maxConnectionMs: 500 });
  assert.equal(proxy.connections, 0);
  assert.equal(typeof proxy.listen, 'function');
  assert.equal(typeof proxy.close, 'function');
});
