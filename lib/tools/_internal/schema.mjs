/**
 * 极简 JSON Schema 校验 + 默认值填充。
 *
 * 为什么自己写：契约 §2 的 16 份 parameters 只用到 type/enum/items/properties/default 这几样，
 * 引一个校验库会为了 5% 的语法带进一整套依赖，而本项目是零依赖（package.json dependencies 为空）。
 *
 * 覆盖面故意收窄：只校验「类型 / 枚举 / 数组元素类型 / 一层嵌套对象属性」。
 * 多出来的字段一律放行——契约里没有 `additionalProperties: false`，擅自拒绝会让客户端无法前向扩展。
 */

/** JSON Schema 的 type → 判定函数。整数与数字不区分（契约里没有整数字段）。 */
const TYPE_CHECKS = {
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  boolean: (value) => typeof value === 'boolean',
  object: (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
  array: (value) => Array.isArray(value),
};

const TYPE_LABELS = { string: '字符串', number: '数字', boolean: '布尔', object: '对象', array: '数组' };

/**
 * 校验一层对象：返回逐字段的错误列表（空数组表示通过）。
 * @returns {{ path: string, message: string }[]}
 */
function checkObject(schema, value, prefix) {
  const errors = [];
  const properties = schema?.properties ?? {};
  for (const [key, propertySchema] of Object.entries(properties)) {
    if (!(key in value)) continue;
    const given = value[key];
    if (given === undefined || given === null) continue; // 省略与显式 null 同等对待（契约里没有 nullable）
    errors.push(...checkValue(propertySchema, given, `${prefix}${key}`));
  }

  // 未知字段：只有 schema 显式声明 `additionalProperties: false` 才拦。
  //
  // 为什么需要它：参数名写错时（比如把元素定位写成 `selector` 而不是 `target`），
  // 旧行为是**静默忽略**并「成功」返回整页图 —— 调用方以为截到了元素，拿到的是错的图，
  // 比直接报错难发现得多。默认仍不拦（免得给内部透传字段误伤），由各动作自己声明。
  if (schema.additionalProperties === false) {
    const allowed = new Set(Object.keys(properties));
    for (const key of Object.keys(value)) {
      if (allowed.has(key)) continue;
      errors.push({
        path: `${prefix}${key}`,
        message: `未知参数（允许：${[...allowed].join(', ')}）`,
      });
    }
  }
  return errors;
}

function checkValue(schema, value, path) {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;

  if (typeof schema.enum !== 'undefined' && Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push({ path, message: `只允许 ${schema.enum.map((item) => JSON.stringify(item)).join(' / ')}，收到 ${JSON.stringify(value)}` });
    return errors; // 枚举已不合法，再比类型没有意义
  }

  // `type` 允许写成数组（如 conductor 的 steps：既接受单个对象也接受数组），任一命中即通过。
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const checks = types.map((type) => TYPE_CHECKS[type]).filter(Boolean);
    if (checks.length > 0 && !checks.some((check) => check(value))) {
      const labels = types.map((type) => TYPE_LABELS[type] ?? type).join(' 或 ');
      errors.push({ path, message: `应为${labels}，收到 ${JSON.stringify(value)}` });
      return errors;
    }
  }

  // 嵌套校验按**值的实际形态**决定，而不是按 schema.type 的字面量（type 可能是数组）。
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    errors.push(...checkObject(schema, value, `${path}.`));
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, index) => {
      errors.push(...checkValue(schema.items, item, `${path}[${index}]`));
    });
  }
  return errors;
}

/**
 * 校验整份参数。
 * @returns {{ ok: true } | { ok: false, errors: { path: string, message: string }[] }}
 */
export function validateArgs(schema, args) {
  if (args === undefined || args === null) return { ok: true };
  if (typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, errors: [{ path: '', message: '参数必须是 JSON 对象' }] };
  }
  const errors = checkObject(schema, args, '');
  return errors.length ? { ok: false, errors } : { ok: true };
}

/** 把错误列表压成一句人话（MCP tools/call 的 isError 文本就靠它）。 */
export function describeErrors(errors) {
  return errors
    .map((item) => (item.path ? `${item.path}: ${item.message}` : item.message))
    .join('；');
}

/**
 * 顶层默认值填充。
 * 为什么需要：契约 §2 给每个可选参数都写了 default，但「默认值」必须有人真的用上，
 * 否则每个工具壳都要重复 `args.action ?? 'state'` 这类兜底，漏一个就是行为漂移。
 * 只填顶层——嵌套对象的默认值由能力层自己解释（嵌套字段语义归能力层）。
 */
export function applyDefaults(schema, args) {
  const given = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const filled = { ...given };
  for (const [key, propertySchema] of Object.entries(schema?.properties ?? {})) {
    if (filled[key] !== undefined) continue;
    if (propertySchema && Object.prototype.hasOwnProperty.call(propertySchema, 'default')) {
      filled[key] = propertySchema.default;
    }
  }
  return filled;
}
