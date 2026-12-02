/**
 * 视口夹取（动态改分辨率的唯一规则来源）。
 *
 * 契约区间：宽 320–1920、高 240–1200。区间内**不再额外抬高下限** —— 需要截一个 560px 宽的面板时
 * 就该能设 560：抬高下限会逼调用方「截整页再裁」或「页面加 zoom 绕」，两种都比直接设尺寸差。
 * 所有数字都具名，别在调用处散落魔数。
 */
export const VIEWPORT_LIMITS = Object.freeze({
  minWidth: 320,
  maxWidth: 1920,
  minHeight: 240,
  maxHeight: 1200,
  // 可用下限与契约区间下限一致（保留字段是为了让「哪一层在兜底」显式可读）
  floorWidth: 320,
  floorHeight: 240,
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
