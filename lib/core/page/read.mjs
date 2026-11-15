/**
 * 读类能力：browser_read 的四种 mode（content / markdown / extract / value）。
 *
 * 契约要点（docs/contract-proposal.md 2.7）：
 *  - mode=extract 时 `selector` 是**容器**，`fields` 里的选择器在容器内部查找；
 *    `字段@href` 取绝对地址。这条是新旧实现最容易踩错的地方，报错文案里要提醒。
 *  - mode=value 读的是控件**当前值**（勾选状态取 IDL 属性 el.checked，不读 checked 特性）。
 */
import { BrowserError, ERROR_CODES } from '../errors.mjs';
import { CONTENT_SCRIPT, EXTRACT_SCRIPT, MARKDOWN_SCRIPT } from './scripts.mjs';
import { clipText, locate } from './target.mjs';
import { runScript } from './runtime.mjs';

const DEFAULT_MAX_CHARS = 200_000;

/** 会被 compact 处理的内容格式：纯文本与 markdown。html/json 是结构化输出，压缩会破坏语法。 */
const COMPACTABLE_FORMATS = new Set(['txt']);

/**
 * 压掉连续空白：3 个及以上连续换行压成 2 个（保留段落分隔，不把段落粘在一起），去掉行尾空白。
 * 只处理"读给人看"的纯文本/markdown；结构化数据（extract 字段、html、json）一律不动。
 */
export function compactWhitespace(text) {
  return String(text)
    .replace(/[ \t]+$/gm, '') // 行尾空白
    .replace(/\n{3,}/g, '\n\n'); // 3+ 连续换行 → 保留一个空行
}

/** 单值：读控件当前值（含 checked / select 选中项 / contenteditable 文本）。 */
async function readValue(page, target) {
  if (!target) throw new BrowserError(ERROR_CODES.TARGET_INVALID, 'mode=value 需要 target');
  const { locator } = await locate(page, target);
  const handle = await locator.elementHandle();
  if (!handle) throw new BrowserError(ERROR_CODES.TARGET_NOT_FOUND, '定位不到元素');
  try {
    return await handle.evaluate((el) => {
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || tag).toLowerCase();
      if (type === 'checkbox' || type === 'radio') {
        return { value: Boolean(el.checked), checked: Boolean(el.checked), tag, type };
      }
      if (tag === 'select') {
        return { value: el.value, text: el.selectedOptions?.[0]?.text ?? null, tag, type: 'select' };
      }
      if (el.isContentEditable) return { value: el.innerText ?? '', tag, type: 'contenteditable' };
      return { value: el.value ?? null, tag, type };
    });
  } finally {
    await handle.dispose().catch(() => {});
  }
}

/** 列表提取：selector 是容器，字段选择器在容器内部查找。 */
async function extractOp(deps, ref, params) {
  if (!params.selector) {
    throw new BrowserError(ERROR_CODES.TARGET_INVALID, 'mode=extract 需要 selector（它是每一项的容器）', {
      hint: '常见错误：把字段选择器写进 selector。selector 要选「每一行/每一张卡片」的那个容器',
    });
  }
  const fieldNames = params.fields && typeof params.fields === 'object' ? Object.keys(params.fields) : [];
  if (fieldNames.length === 0) {
    throw new BrowserError(ERROR_CODES.TARGET_INVALID, 'mode=extract 需要 fields（字段名 → "选择器" 或 "选择器@属性"）');
  }
  const result = await runScript(deps, ref.page, EXTRACT_SCRIPT, { selector: params.selector, fields: params.fields });
  if (result?.ok === false) throw new BrowserError(ERROR_CODES.TARGET_INVALID, result.reason ?? 'extract 参数不合法');
  return { items: result.items, count: result.count, mode: 'extract' };
}

/**
 * @param {{driver: object, sessions: object}} deps
 * @param {{page: object}} ref
 * @param {object} params
 */
export async function readOp(deps, ref, params = {}) {
  const mode = params.mode ?? 'content';
  const maxChars = Number.isFinite(params.maxChars) ? params.maxChars : DEFAULT_MAX_CHARS;
  if (mode === 'value') return readValue(ref.page, params.target);
  if (mode === 'extract') return extractOp(deps, ref, params);
  const script = mode === 'markdown' ? MARKDOWN_SCRIPT : CONTENT_SCRIPT;
  const arg = mode === 'markdown'
    ? { selector: params.selector ?? null, maxChars }
    : { format: params.format ?? 'html', selector: params.selector ?? null, maxChars };
  const result = await runScript(deps, ref.page, script, arg);
  if (result?.ok === false) {
    throw new BrowserError(ERROR_CODES.TARGET_NOT_FOUND, `选择器选不到内容：${clipText(String(params.selector ?? ''))}`, {
      hint: 'selector 用来限定作用域，先确认页面上有这个选择器',
    });
  }
  const wantsCompact = params.compact === true
    && (mode === 'markdown' || (mode === 'content' && COMPACTABLE_FORMATS.has(String(params.format ?? 'html'))));
  return {
    content: wantsCompact ? compactWhitespace(result.content) : result.content,
    truncated: Boolean(result.truncated),
    mode,
    ...(wantsCompact ? { compacted: true } : {}),
  };
}
