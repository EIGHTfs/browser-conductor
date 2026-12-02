/**
 * 圆角遮罩：把元素截图里「圆角之外」的像素变成透明。
 *
 * 为什么需要这一步：元素截图裁的是**矩形边界框**。元素自己有 `border-radius` 时，
 * 四个角捕获到的是元素背后的东西（页面背景、父容器背景），不是透明。
 *
 * 为什么不能靠 `omitBackground`：它只让**默认白底**透明。页面或容器一旦有显式背景色，
 * 圆角外捕获到的就是那个真实背景，alpha 仍是 255（实测：页面设 `background:#00ff00`
 * 时，`omitBackground: true` 的元素截图四角仍是 `[0,255,0,255]`）。
 *
 * 所以只能真的按 `border-radius` 处理像素：在页面里用 canvas 画一条圆角矩形路径 `clip()`，
 * 再把截图 `drawImage` 进去 —— canvas 的 alpha 通道会保留下来，导出就是带透明的 PNG。
 * 零依赖（canvas 是浏览器原生能力），也不碰用户页面的任何元素。
 */

/** 四角都没有圆角时没必要处理（省一次 evaluate 往返）。 */
function hasAnyRadius(radii) {
  return radii.some((corner) => corner.x > 0 || corner.y > 0);
}

/**
 * 读元素四角的真实圆角（转成 px）。
 *
 * `border-radius` 的百分比是**分别**相对宽和高算的（所以 `50%` 是椭圆角），
 * 不能简单取一个数 —— 这里返回 `{x, y}` 形态，正好对得上 canvas `roundRect` 的 radii 语义。
 */
async function readCornerRadii(locator) {
  const raw = await locator.evaluate((element) => {
    const style = window.getComputedStyle(element);
    const box = element.getBoundingClientRect();
    const corners = [
      ['topLeft', style.borderTopLeftRadius],
      ['topRight', style.borderTopRightRadius],
      ['bottomRight', style.borderBottomRightRadius],
      ['bottomLeft', style.borderBottomLeftRadius],
    ];
    const toLength = (value, basis) => {
      const text = String(value ?? '').trim();
      if (!text) return 0;
      const numeric = Number.parseFloat(text);
      if (!Number.isFinite(numeric)) return 0;
      return text.endsWith('%') ? (numeric / 100) * basis : numeric;
    };
    const result = {};
    for (const [name, value] of corners) {
      // 百分比：水平相对宽度、垂直相对高度
      result[name] = { x: toLength(value, box.width), y: toLength(value, box.height) };
    }
    return result;
  });
  return [raw.topLeft, raw.topRight, raw.bottomRight, raw.bottomLeft];
}

/**
 * 把 PNG 里圆角之外的区域抹成透明，返回新的 PNG buffer。
 *
 * 成功返回新 buffer；任何一步失败都**原样返回入参**（保持「能截到图」这个主功能可用，
 * 不因为圆角这层增强而让整个截图失败）。
 *
 * @param {object} page Playwright Page
 * @param {object} locator 元素定位器
 * @param {Buffer} pngBuffer 元素截图的 PNG 数据
 */
export async function applyRoundedMask(page, locator, pngBuffer) {
  let radii;
  try {
    radii = await readCornerRadii(locator);
  } catch {
    return pngBuffer;
  }
  if (!hasAnyRadius(radii)) return pngBuffer;

  try {
    const masked = await page.evaluate(async ({ data, cornerRadii }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();

      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      if (!context) return null;

      context.beginPath();
      // roundRect 对超出边长的半径会自动收缩，不用在这里额外钳制
      context.roundRect(0, 0, canvas.width, canvas.height, cornerRadii);
      context.clip();
      context.drawImage(image, 0, 0);
      // toDataURL 输出的 PNG 保留 canvas 的 alpha 通道，圆角外就是全透明
      return canvas.toDataURL('image/png').split(',')[1] ?? null;
    }, { data: pngBuffer.toString('base64'), cornerRadii: radii });

    if (!masked) return pngBuffer;
    return Buffer.from(masked, 'base64');
  } catch {
    return pngBuffer;
  }
}
