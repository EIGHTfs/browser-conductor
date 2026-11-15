/**
 * 元素定位（target 解析）。
 *
 * 契约里的 target 形状：{ by: 'css'|'text'|'xpath', value: string, index?: number }。
 * text 的匹配规则必须与旧实现一致，否则行为漂移：**精确优先 → 包含，深层优先**。
 * playwright 的文本引擎本身返回最深命中元素，所以「精确优先、再退包含」即可对齐。
 */
import { BrowserError, ERROR_CODES, invalidArgument } from '../errors.mjs';
import { clipSafely } from '../../shared/text-truncate.mjs';

/** 只接受契约里的三种定位方式。 */
const SUPPORTED_BY = new Set(['css', 'text', 'xpath']);

/**
 * 校验并规范化 target。
 * @param {unknown} target
 * @returns {{by: 'css'|'text'|'xpath', value: string, index: number}}
 */
export function normalizeTarget(target) {
  if (!target || typeof target !== 'object') {
    throw invalidArgument('缺少 target（形如 { by: "css", value: "#id" }）', '或者用 x/y 坐标点击');
  }
  const { by, value } = target;
  if (!SUPPORTED_BY.has(by)) throw invalidArgument(`不支持的 by=${JSON.stringify(by)}（可选 css / text / xpath）`);
  if (typeof value !== 'string' || value.trim().length === 0) throw invalidArgument('target.value 不能为空');
  const index = target.index === undefined ? 0 : Number(target.index);
  if (!Number.isInteger(index) || index < 0) throw invalidArgument(`target.index 必须是非负整数（收到 ${JSON.stringify(target.index)}）`);
  return { by, value, index };
}

/**
 * 把 target 解析成 playwright locator；解析不到给 BROWSER_TARGET_NOT_FOUND（不是超时）。
 * @param {object} page 驱动返回的页面句柄（本层不直接依赖驱动实现，只用它的公开 API）
 * @param {object} target
 */
export async function locate(page, target) {
  const normalized = normalizeTarget(target);
  const { by, value, index } = normalized;
  // 文本定位：先精确匹配，没有再退包含匹配（与旧实现同序）
  if (by === 'text') {
    const exact = page.getByText(value, { exact: true });
    if (await exact.count() > index) return { locator: exact.nth(index), target: normalized };
    const loose = page.getByText(value);
    if (await loose.count() > index) return { locator: loose.nth(index), target: normalized };
    throw new BrowserError(ERROR_CODES.TARGET_NOT_FOUND, `按文本定位不到元素：${clipText(value)}`, {
      hint: 'browser_snapshot 看可交互元素的 label 后再定位',
    });
  }
  const selector = by === 'xpath' ? `xpath=${value}` : value;
  const locator = page.locator(selector).nth(index);
  if (await locator.count() === 0) {
    throw new BrowserError(ERROR_CODES.TARGET_NOT_FOUND, `定位不到元素：${clipText(value)}（by=${by}）`);
  }
  return { locator, target: normalized };
}

/** 报错文案里不放整段选择器/长文本。 */
// 按码点截：选择器/文本里常有 emoji，按 code unit 切会留孤立代理（F13）
export const clipText = (value, max = 120) => clipSafely(String(value ?? ''), max);
