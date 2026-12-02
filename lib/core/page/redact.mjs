/**
 * 截图打码：截图前在目标元素位置临时盖一层，截完立刻移除。
 *
 * 为什么用「临时覆盖层」而不是截完再处理像素：
 * 覆盖层由浏览器自己定位（`boundingBox`），滚动、缩放、变换、iframe 内的坐标换算全都不用自己算；
 * 像素处理那条路要自己做坐标映射，元素一多、页面一滚动就容易错位 —— 打码错位的后果是**隐私泄露**。
 *
 * 为什么**目标定位失败必须报错**而不是跳过：漏打一个就是把隐私截进图里，而且调用方从结果上看不出来。
 * 宁可不给图，也不能给一张「以为打了码其实没打」的图。
 */
import { locate } from './target.mjs';
import { BrowserError, ERROR_CODES } from '../errors.mjs';

/** 覆盖层容器的固定 id（移除时按它找，避免误删页面自己的元素）。 */
const REDACT_LAYER_ID = '__browser_conductor_redact_layer__';
/** 模糊半径（px）：够糊掉文字，又保留「这里有一块内容」的轮廓。 */
const BLUR_RADIUS_PX = 12;
/** 覆盖层要压在页面所有内容之上（但低于浏览器自身的 UI）。 */
const REDACT_Z_INDEX = 2147483647;

export const REDACT_MODES = ['blur', 'solid'];

/** 把入参规整成允许的打码模式，非法值退回默认（blur）。 */
export function normalizeRedactMode(mode) {
  return REDACT_MODES.includes(mode) ? mode : 'blur';
}

/**
 * 把目标元素转成文档坐标的矩形（`position:absolute` 需要文档坐标，`boundingBox` 给的是视口坐标）。
 * 定位失败直接抛错 —— 见文件头「为什么必须报错」。
 */
async function resolveRedactRects(page, targets) {
  const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
  const rects = [];
  for (const target of targets) {
    const located = await locate(page, target);
    const box = await located.locator.boundingBox();
    if (!box || box.width <= 0 || box.height <= 0) {
      throw new BrowserError(ERROR_CODES.TARGET_NOT_FOUND, '打码目标没有可见尺寸', {
        hint: '确认该元素已渲染且有宽高；不可见的元素盖不住任何像素，等于没打码',
      });
    }
    rects.push({
      x: box.x + scroll.x,
      y: box.y + scroll.y,
      width: box.width,
      height: box.height,
    });
  }
  return rects;
}

/** 插入覆盖层（幂等：先清掉上一次的残留）。 */
async function insertRedactLayer(page, rects, mode) {
  await page.evaluate(
    ({ layerId, boxes, redactMode, blurRadius, zIndex }) => {
      document.getElementById(layerId)?.remove();
      const layer = document.createElement('div');
      layer.id = layerId;
      // absolute（不是 fixed）：这样整页截图时后面几屏也能盖到
      layer.style.cssText = `position:absolute;left:0;top:0;width:0;height:0;pointer-events:none;z-index:${zIndex}`;
      for (const box of boxes) {
        const patch = document.createElement('div');
        const paint = redactMode === 'solid'
          ? 'background:#000;'
          : `backdrop-filter:blur(${blurRadius}px);-webkit-backdrop-filter:blur(${blurRadius}px);`;
        patch.style.cssText =
          `position:absolute;left:${box.x}px;top:${box.y}px;width:${box.width}px;height:${box.height}px;${paint}`;
        layer.appendChild(patch);
      }
      document.documentElement.appendChild(layer);
    },
    { layerId: REDACT_LAYER_ID, boxes: rects, redactMode: mode, blurRadius: BLUR_RADIUS_PX, zIndex: REDACT_Z_INDEX },
  );
}

/** 移除覆盖层；失败也不抛（截图已经完成，不能因为清理失败把结果吞掉）。 */
async function removeRedactLayer(page) {
  await page
    .evaluate((layerId) => document.getElementById(layerId)?.remove(), REDACT_LAYER_ID)
    .catch(() => {});
}

/**
 * 在「临时打码覆盖层」存在期间执行 `capture()`。
 *
 * @param {object} page Playwright Page
 * @param {Array<{by: string, value: string}>} targets 要打码的目标（与 `locate` 同格式）
 * @param {string} mode `blur` | `solid`
 * @param {() => Promise<any>} capture 真正做截图的回调
 */
export async function withRedactions(page, targets, mode, capture) {
  if (!Array.isArray(targets) || targets.length === 0) return capture();

  const rects = await resolveRedactRects(page, targets);
  await insertRedactLayer(page, rects, normalizeRedactMode(mode));
  try {
    return await capture();
  } finally {
    // 无论截图成功与否都要把覆盖层摘掉，否则页面上会留一块黑/糊的补丁
    await removeRedactLayer(page);
  }
}
