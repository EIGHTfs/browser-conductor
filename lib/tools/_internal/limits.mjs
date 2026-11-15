/**
 * 参数夹取：工具面与 HTTP 面**必须用同一套边界**。
 *
 * 为什么集中在这里：http.spec 有一条「quality / max 越界被夹到安全范围（与工具同一套夹取逻辑）」。
 * 两边各写一份 clamp，今天相等、明天就漂移——把常量与函数放一处，协议层两个入口都 import 它。
 *
 * 边界取值沿用参考实现（liveview.mjs）：画质 10–95、宽 320–1920、高 240–1200。
 * 这些数字不是拍的：低于下限画面糊到看不清控件，高于上限单帧几十 KB，长轮询会把链路打满。
 */

/** 截图/取帧的安全边界。 */
export const MEDIA_LIMITS = {
  quality: { min: 10, max: 95, fallback: 85 },
  width: { min: 320, max: 1920, fallback: 1280 },
  height: { min: 240, max: 1200, fallback: 1200 },
};

/** 观测日志一次最多回多少行（http.spec：lines 超上限被夹到 200）。 */
export const LOG_LINES = { min: 1, max: 200, fallback: 40 };

/**
 * 整数夹取：**没给**（null/undefined/空串）用 fallback，给了才夹边界。
 * 注意 `Number(null) === 0`：不显式挡这一条，「只带 max 不带 maxh」的请求会把高度从下限算起，
 * 画面被压成 1/4 高（参考实现踩过，注释保留在案）。
 */
export function clampInt(value, min, max, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const raw = Number(value);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

/** 画质：只对 jpeg 有意义，但统一夹取（png 用不上就忽略这个值）。 */
export function clampQuality(value) {
  return clampInt(value, MEDIA_LIMITS.quality.min, MEDIA_LIMITS.quality.max, MEDIA_LIMITS.quality.fallback);
}

/** 最大边（宽/高各自夹取）。 */
export function clampMaxWidth(value) {
  return clampInt(value, MEDIA_LIMITS.width.min, MEDIA_LIMITS.width.max, MEDIA_LIMITS.width.fallback);
}

export function clampMaxHeight(value) {
  return clampInt(value, MEDIA_LIMITS.height.min, MEDIA_LIMITS.height.max, MEDIA_LIMITS.height.fallback);
}

/** 观测日志行数。 */
export function clampLogLines(value) {
  return clampInt(value, LOG_LINES.min, LOG_LINES.max, LOG_LINES.fallback);
}
