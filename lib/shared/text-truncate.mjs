/**
 * 文本截断：在**码点边界**上截，绝不切开代理对。
 *
 * 为什么必须有这个模块：`String.prototype.slice` 按 UTF-16 码元切，emoji 等补充平面字符是
 * **代理对**（两个码元）。按长度直接切会把代理对切两半，留下孤立代理（`\ud83d`）：
 * JSON 序列化变 `�`、显示错位、严格解析器报错。这是历史缺陷 F13 的成因（见 docs/history-lessons.md），
 * 新实现必须自己再做保护——不能假设"旧代码里有就自动继承"。
 *
 * 口径说明：`maxChars` 按 **UTF-16 码元**计数（与历史行为、与上层 `maxChars` 参数的既有语义一致），
 * 但切点若落在高位代理上就回退一位——于是"限制返回量"与"不产生坏字符"同时成立。
 * （若按码点计数，`maxChars=3` 遇到三个 emoji 会认为"没超"，与调用方对"截断"的预期相反。）
 *
 * 自包含：只依赖标准 JS，不 import 本项目任何模块（符合 lib/shared 的"拷走能跑"判据）。
 */

/** 单个 UTF-16 码元是否是**高位**代理（与后一个码元合成一个码点）。 */
const isHighSurrogate = (unit) => unit >= 0xd800 && unit <= 0xdbff;

/**
 * 按码元上限截断，但绝不切开代理对。
 * @param {string} text 原文
 * @param {number} maxChars 上限（UTF-16 码元数）
 * @returns {{ text: string, truncated: boolean }}
 */
export function truncateSafely(text, maxChars) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  if (!Number.isFinite(maxChars)) return { text: value, truncated: false };
  if (maxChars <= 0) return { text: '', truncated: value.length > 0 };
  if (value.length <= maxChars) return { text: value, truncated: false };
  let end = maxChars;
  // 切点前一个码元是高位代理 ⇒ 它的低位代理落在切点之外，会变成孤立代理：回退一位
  if (isHighSurrogate(value.charCodeAt(end - 1))) end -= 1;
  return { text: value.slice(0, end), truncated: true };
}

/**
 * 截断并加省略号（日志/摘要用）。
 * @param {string} text
 * @param {number} maxChars UTF-16 码元数
 * @param {string} [ellipsis]
 */
export function clipSafely(text, maxChars, ellipsis = '…') {
  const { text: kept, truncated } = truncateSafely(text, maxChars);
  return truncated ? `${kept}${ellipsis}` : kept;
}
