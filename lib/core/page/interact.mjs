/**
 * 交互类能力：click / type / setValue / input。
 *
 * 两条行为约定（与旧实现对齐，别改成「差不多」）：
 *  - 文本输入走「先聚焦再逐字输入」，触发真实键盘事件序列（pressSequentially），
 *    这样输入框的 keydown/keyup/input 监听都会收到；key 走单次按下+抬起。
 *  - 表单赋值走**原生 setter + input/change 事件**，否则 React/Vue 受控组件拿不到值。
 */
import { BrowserError, ERROR_CODES } from '../errors.mjs';
import { clipText, locate } from './target.mjs';

const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * click 的默认超时：10s（不是 30s）。
 * 点错选择器时干等半分钟毫无收益——那段时间页面往往已经被别处重启掉了，
 * 报错给"现场"比多等 20s 有用。调用方显式传 timeoutMs 仍然生效。
 */
export const DEFAULT_CLICK_TIMEOUT_MS = 10_000;
const DEFAULT_BUTTON = 'left';

/** 点击：语义定位（target）或视口坐标（x/y）二选一。 */
export async function clickOp(ref, params = {}) {
  const page = ref.page;
  const timeout = params.timeoutMs ?? DEFAULT_CLICK_TIMEOUT_MS;
  const button = params.button ?? DEFAULT_BUTTON;
  const clickCount = params.clickCount ?? 1;
  if (params.target) {
    const { locator } = await locate(page, params.target);
    await locator.click({ button, clickCount, timeout });
    return { clicked: true, by: 'target', x: null, y: null };
  }
  const x = Number(params.x);
  const y = Number(params.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new BrowserError(ERROR_CODES.TARGET_INVALID, '点击需要 target 或 x/y 坐标', {
      hint: 'target 形如 { by:"css", value:"#submit" }；坐标用 browser_snapshot 返回的 x/y',
    });
  }
  await page.mouse.click(x, y, { button, clickCount });
  return { clicked: true, by: 'coordinates', x, y };
}

/** 文本或按键。text 与 key 二选一。 */
export async function typeOp(ref, params = {}) {
  const page = ref.page;
  const timeout = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (params.target) {
    const { locator } = await locate(page, params.target);
    await locator.click({ timeout });
    await locator.focus().catch(() => {});
  }
  if (typeof params.key === 'string' && params.key.length > 0) {
    await page.keyboard.press(params.key);
    return { pressed: params.key };
  }
  if (typeof params.text !== 'string') {
    throw new BrowserError(ERROR_CODES.TARGET_INVALID, 'type 需要 text 或 key');
  }
  // pressSequentially = 逐字输入（真实键盘事件序列）
  await page.keyboard.type(params.text);
  return { typed: params.text.length };
}

/** 在页面里完成一次「原生 setter + input/change」赋值。 */
const WRITE_VALUE_FN = (el, arg) => {
  const { value, checked, clear } = arg ?? {};
  const dispatch = () => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute('type') || '').toLowerCase();
  if (type === 'checkbox' || type === 'radio') {
    if (typeof checked === 'boolean') {
      el.checked = checked;
      dispatch();
    }
    return { method: checked === false ? 'uncheck' : 'check', value: el.checked, tag, type };
  }
  if (tag === 'select') {
    el.value = value ?? '';
    dispatch();
    return { method: 'select', value: el.value, tag, type: 'select' };
  }
  if (el.isContentEditable) {
    el.textContent = clear ? '' : String(value ?? '');
    dispatch();
    return { method: 'contenteditable', value: el.textContent, tag, type: 'contenteditable' };
  }
  const prototype = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  const write = (next) => {
    if (setter) setter.call(el, next);
    else el.value = next;
  };
  // **替换语义**：给了 value 就把控件值设成它（不是追加）。
  // clear:true 只在需要先触发一次"清空"事件时用（部分组件监听清空动作），默认 false 也照样替换。
  if (clear) {
    write('');
    dispatch();
  }
  write(String(value ?? ''));
  dispatch();
  return { method: 'input', value: el.value, tag, type };
};

/** 按字段描述定位批量填表的目标（selector / name / label / placeholder 四选一）。 */
async function fieldLocator(page, field) {
  if (field.selector) return page.locator(field.selector).first();
  if (field.name) return page.locator(`[name="${String(field.name).replace(/"/g, '\\"')}"]`).first();
  if (field.label) return page.getByLabel(field.label).first();
  if (field.placeholder) return page.getByPlaceholder(field.placeholder).first();
  throw new BrowserError(ERROR_CODES.TARGET_INVALID, 'fields[] 每项需要 selector / name / label / placeholder 之一');
}

/** 批量填表：逐字段返回结果（不因一个字段失败就整体放弃；submit 可带）。 */
async function fillFields(page, fields) {
  const results = [];
  for (const field of fields) {
    const name = field.selector ?? field.name ?? field.label ?? field.placeholder ?? '(未命名字段)';
    try {
      const locator = await fieldLocator(page, field);
      if (await locator.count() === 0) {
        results.push({ field: name, ok: false, reason: 'not-found' });
        continue;
      }
      const outcome = await locator.evaluate(WRITE_VALUE_FN, { value: field.value, checked: field.checked });
      results.push({ field: name, ok: true, ...outcome });
    } catch (error) {
      results.push({ field: name, ok: false, reason: error instanceof Error ? error.message.split('\n')[0] : String(error) });
    }
  }
  return results;
}

/**
 * <select> 选中：支持按 value、按可见文本（label）、多选传数组。
 * 都不匹配时报 TARGET_NOT_FOUND，并带上 availableOptions（告诉调用方到底有哪些选项）。
 */
async function selectOption(locator, params) {
  const options = await locator.evaluate((el) => [...el.options].map((option) => ({
    value: option.value,
    label: (option.textContent ?? '').trim(),
  })));
  // 优先级（契约 §2.10）：value 与 label 同时给时**以 value 为准**；只给 label 才按可见文本匹配
  const useValue = params.value !== undefined;
  const wanted = Array.isArray(params.value) ? params.value : [useValue ? params.value : params.label];
  const matched = [];
  for (const request of wanted) {
    const hit = useValue
      ? options.find((option) => option.value === String(request) || option.label === String(request))
      : options.find((option) => option.label === String(request));
    if (!hit) {
      throw new BrowserError(ERROR_CODES.TARGET_NOT_FOUND, `select 里没有匹配的选项：${JSON.stringify(request)}`, {
        hint: `可用选项：${options.map((option) => `${option.value}(${option.label})`).join(', ')}`,
        context: { availableOptions: options },
      });
    }
    matched.push(hit);
  }
  await locator.selectOption(matched.map((option) => option.value));
  const selected = await locator.evaluate((el) => [...el.selectedOptions].map((option) => ({
    value: option.value,
    label: (option.textContent ?? '').trim(),
  })));
  return { method: 'selectOption', selected: Array.isArray(params.value) ? selected : (selected[0] ?? null) };
}

/** 表单写入：单控件（value/checked/clear）或 fields[] 批量。 */
export async function setValueOp(ref, params = {}) {
  const page = ref.page;
  const timeout = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (Array.isArray(params.fields) && params.fields.length > 0) {
    const fields = await fillFields(page, params.fields);
    let submitted = false;
    if (params.submit === true) {
      const first = await fieldLocator(page, params.fields[0]).catch(() => null);
      if (first) {
        const form = await first.evaluateHandle((el) => el.form).catch(() => null);
        const hasForm = form ? await form.evaluate((node) => Boolean(node && node.requestSubmit)) : false;
        if (hasForm) {
          await form.evaluate((node) => node.requestSubmit());
          submitted = true;
        }
        await form?.dispose().catch(() => {});
      }
    }
    return { fields, submitted };
  }
  if (!params.target) {
    throw new BrowserError(ERROR_CODES.TARGET_INVALID, 'setValue 需要 target，或 fields[] 批量填表');
  }
  const { locator } = await locate(page, params.target);
  // select 走专有路径：原生 setter 写 select 的 value 不会触发选项语义（多选更是无效）
  const tagName = await locator.evaluate((el) => el.tagName.toLowerCase());
  if (tagName === 'select') {
    const result = await selectOption(locator, params);
    return { ...result, target: clipText(String(params.target.value)) };
  }
  const outcome = await locator.evaluate(WRITE_VALUE_FN, {
    value: params.value,
    checked: params.checked,
    clear: params.clear === true,
  });
  return { ...outcome, target: clipText(String(params.target.value)) };
}

/** 原始输入转发（HTTP 的 input 路由用它）：down/up/move/wheel/text/key。 */
export async function inputOp(ref, params = {}) {
  const page = ref.page;
  const kind = params.type ?? params.kind;
  const x = Number(params.x);
  const y = Number(params.y);
  switch (kind) {
    case 'down':
      if (Number.isFinite(x) && Number.isFinite(y)) await page.mouse.move(x, y);
      await page.mouse.down({ button: params.button ?? DEFAULT_BUTTON });
      return { dispatched: 'down' };
    case 'up':
      await page.mouse.up({ button: params.button ?? DEFAULT_BUTTON });
      return { dispatched: 'up' };
    case 'move':
      await page.mouse.move(Number.isFinite(x) ? x : 0, Number.isFinite(y) ? y : 0);
      return { dispatched: 'move' };
    case 'wheel':
      await page.mouse.wheel(Number(params.deltaX) || 0, Number(params.deltaY) || 0);
      return { dispatched: 'wheel' };
    case 'text':
      await page.keyboard.insertText(String(params.text ?? ''));
      return { dispatched: 'text', length: String(params.text ?? '').length };
    case 'key':
      if (!params.key) throw new BrowserError(ERROR_CODES.TARGET_INVALID, 'type=key 需要 key');
      await page.keyboard.press(String(params.key));
      return { dispatched: 'key', key: params.key };
    default:
      throw new BrowserError(ERROR_CODES.TARGET_INVALID, `不支持的输入类型：${JSON.stringify(kind)}`, {
        hint: '可选 down / up / move / wheel / text / key',
      });
  }
}
