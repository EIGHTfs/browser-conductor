/**
 * 驱动适配层契约：**只有这 8 个原语**，页面能力由 core/page/ 组合它们。
 *
 * 存在的意义：playwright 只是第一个实现，将来换成自研 CDP 客户端时只改这一层
 * （见 docs/redesign-proposal.md 第三节）。换掉的唯一硬点是 evaluate——现在走 CDP 的
 * Runtime.evaluate（原生求值通道），不是页面内 JS eval；保持这个形状换实现就不用动上层。
 */

/** 原语清单（顺序即文档顺序，不参与逻辑）。 */
export const DRIVER_OPS = Object.freeze([
  'launchArgs', // 返回内核启动参数
  'connect', // 连 CDP 端点（带 Bearer token）
  'newContext', // 新建隔离上下文（视口）
  'newPage', // 在上下文里开页
  'goto', // 导航并等加载条件
  'evaluate', // 页面内求值（CDP Runtime.evaluate）
  'screenshot', // 截图（含等比缩小）
  'close', // 释放连接
]);

/** 所有驱动实现都必须提供这 8 个原语；缺一个就在装载时立刻报错。 */
export function assertDriverShape(driver) {
  const missing = DRIVER_OPS.filter((op) => typeof driver?.[op] !== 'function');
  if (missing.length) throw new Error(`驱动实现缺少原语：${missing.join(', ')}`);
  return driver;
}
