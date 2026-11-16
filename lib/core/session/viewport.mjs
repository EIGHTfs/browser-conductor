/**
 * 视口夹取（动态改分辨率的唯一规则来源）。
 *
 * 契约给的区间是「宽 320–1920、高 240–1200」，但**低于 640×360 时按 640×360 兜底**——
 * 太小的视口会让页面进入极窄布局，截图与点击坐标全都不具参考价值，所以给一个可用下限。
 * 所有数字都具名，别在调用处散落魔数。
 */
export const VIEWPORT_LIMITS = Object.freeze({
  minWidth: 320,
  maxWidth: 1920,
  minHeight: 240,
  maxHeight: 1200,
  // 可用下限：低于它按这个尺寸兜底（不是"拒绝"）
  floorWidth: 640,
  floorHeight: 360,
});

const clampNumber = (value, min, max) => Math.min(max, Math.max(min, Math.round(Number(value))));

/**
 * 把请求的宽高夹到合法区间。
 * @param {{width?: number, height?: number}} input
 * @returns {{width: number, height: number, clamped: boolean}}
 */
export function clampViewport({ width, height } = {}) {
  const requestedWidth = Number(width);
  const requestedHeight = Number(height);
  if (!Number.isFinite(requestedWidth) || !Number.isFinite(requestedHeight)) {
    throw new Error('setViewport 需要数字型的 width / height');
  }
  let nextWidth = clampNumber(requestedWidth, VIEWPORT_LIMITS.minWidth, VIEWPORT_LIMITS.maxWidth);
  let nextHeight = clampNumber(requestedHeight, VIEWPORT_LIMITS.minHeight, VIEWPORT_LIMITS.maxHeight);
  // 可用下限兜底：比 640×360 还小的，按 640×360 给（两者独立判断，避免一边合法一边极窄）
  nextWidth = Math.max(nextWidth, VIEWPORT_LIMITS.floorWidth);
  nextHeight = Math.max(nextHeight, VIEWPORT_LIMITS.floorHeight);
  return {
    width: nextWidth,
    height: nextHeight,
    clamped: nextWidth !== Math.round(requestedWidth) || nextHeight !== Math.round(requestedHeight),
  };
}
