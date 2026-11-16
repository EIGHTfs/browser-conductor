/**
 * 元素定位（target 解析）。
 *
 * 契约里的 target 形状：{ by: 'css'|'text'|'xpath', value: string, index?: number }。
 * text 的匹配规则必须与旧实现一致，否则行为漂移：**精确优先 → 包含，深层优先**。
 * playwright 的文本引擎本身返回最深命中元素，所以「精确优先、再退包含」即可对齐。
 */
import { BrowserError, ERROR_CODES, invalidArgument } from '../errors.mjs';
import { INTERACTIVE_SELECTOR } from './scripts.mjs';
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
 * 定位失败时的"现场"：当前 url、页面上有多少可交互元素、有没有和请求相近的选择器。
 *
 * 只回一句"找不到元素"会让排查变成猜；把现场带上，调用方一眼能看出是页面变了、还是选择器写错。
 * 取现场本身失败也不能影响原错误——所以整体包在 try 里，拿不到就不带 context。
 */
async function describeScene(page, target) {
  try {
    return await page.evaluate(({ selector, requested }) => {
      const nodes = [...document.querySelectorAll(selector)];
      const all = nodes.map((el) => (el.id ? `#${el.id}` : el.tagName.toLowerCase()));
      // 相近选择器：把请求里的 #id / .class / 标签名拆出来，找页面上包含同样片段的元素
      const fragments = String(requested).split(/[\s>+~,]+/).flatMap((part) => part.match(/[#.]?[A-Za-z0-9_-]+/g) ?? []);
      const wanted = fragments.map((fragment) => fragment.replace(/^[#.]/, '')).filter((fragment) => fragment.length > 2);
      const similar = [...new Set(all.filter((candidate) => wanted.some((fragment) => candidate.includes(fragment))))].slice(0, 5);
      return { url: location.href, interactiveCount: nodes.length, similarSelectors: similar };
    }, { selector: INTERACTIVE_SELECTOR, requested: target.value });
  } catch {
    return null;
  }
}

/**
 * `by:'text'` 的多路候选（顺序固定，命中即返回）。
 *
 * 为什么不能只查 getByText：它只匹配**可见文本**；图标按钮的文本在 `aria-label` 里。
 * 而我们 `snapshot`/`a11y` 的 label 是从 `aria-label / placeholder / title / value / 可见文本` 依次取的
 * ——「快照说这里有个叫 X 的元素」与「你说点 X」必须用同一套口径，否则就是 P0 级不可用。
 *
 * 顺序理由：**精确优先于宽匹配；结构化属性优先于文本包含**（避免误命中）：
 *   1 可见文本精确 → 2 aria-label → 3 label → 4 placeholder → 5 title → 6 可见文本包含
 */
const TEXT_STRATEGIES = [
  { name: 'visible-text-exact', build: (page, value) => page.getByText(value, { exact: true }) },
  { name: 'aria-label', build: (page, value) => page.locator(`[aria-label=${JSON.stringify(value)}]`) },
  { name: 'label', build: (page, value) => page.getByLabel(value, { exact: true }) },
  { name: 'placeholder', build: (page, value) => page.getByPlaceholder(value, { exact: true }) },
  { name: 'title', build: (page, value) => page.getByTitle(value, { exact: true }) },
  { name: 'visible-text-contains', build: (page, value) => page.getByText(value) },
];

/**
 * 把 target 解析成 playwright locator；解析不到给 BROWSER_TARGET_NOT_FOUND（不是超时）。
 * @param {object} page 驱动返回的页面句柄（本层不直接依赖驱动实现，只用它的公开 API）
 * @param {object} target
 */
export async function locate(page, target) {
  const normalized = normalizeTarget(target);
  const { by, value, index } = normalized;
  // 文本定位：多路依次尝试（见 TEXT_STRATEGIES），命中即返回
  if (by === 'text') {
    for (const strategy of TEXT_STRATEGIES) {
      const candidate = strategy.build(page, value);
      if (await candidate.count() > index) {
        return { locator: candidate.nth(index), target: normalized, strategy: strategy.name };
      }
    }
    const scene = await describeScene(page, normalized);
    throw new BrowserError(ERROR_CODES.TARGET_NOT_FOUND, `按文本定位不到元素：${clipText(value)}`, {
      hint: scene ? `页面当前有 ${scene.interactiveCount} 个可交互元素；用 browser_snapshot 看可用选择器` : 'browser_snapshot 看可交互元素的 label 后再定位',
      context: scene,
    });
  }
  const selector = by === 'xpath' ? `xpath=${value}` : value;
  const locator = page.locator(selector).nth(index);
  if (await locator.count() === 0) {
    const scene = await describeScene(page, normalized);
    throw new BrowserError(ERROR_CODES.TARGET_NOT_FOUND, `定位不到元素：${clipText(value)}（by=${by}）`, {
      hint: scene ? `页面当前有 ${scene.interactiveCount} 个可交互元素；用 browser_snapshot 看可用选择器` : undefined,
      context: scene,
    });
  }
  return { locator, target: normalized };
}

/** 报错文案里不放整段选择器/长文本。 */
// 按码点截：选择器/文本里常有 emoji，按 code unit 切会留孤立代理（F13）
export const clipText = (value, max = 120) => clipSafely(String(value ?? ''), max);
