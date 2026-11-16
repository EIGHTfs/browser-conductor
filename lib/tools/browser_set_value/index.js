/**
 * browser_set_value —— 表单写入（契约 §2.10，五合一）。
 *
 * 合并了参考实现的 set_value / check / select / fill / clear 五个工具：
 * 它们本质都是「把某个控件的值改成 X」，只是控件类型不同。
 * 关键实现要求在能力层：写值必须走原生 setter + input/change 事件，
 * 否则 React/Vue 受控组件看起来「写了」但提交时是空值（参考实现踩过的坑）。
 */

export const description =
  '写表单值：target+value 写单个控件（select 用 value 或可见文本或序号），target+checked 勾选/取消勾选，clear=true 先清空；fields[] 批量填表（字段选择器/name/label/placeholder 任选其一 + value/checked），submit=true 填完提交所在表单。写值走原生 setter + input/change 事件，受控组件才生效。';

export const parameters = {
  type: 'object',
  properties: {
    target: { type: 'object', description: '单个控件（与 fields 二选一）' },
    value: { type: 'string', description: '文本值 / select 的 option value / 序号；多选 select 传数组' },
    label: { type: 'string', description: 'select 的可见文本（中文 label 友好）；与 value 二选一，给了 label 就按文本匹配' },
    checked: { type: 'boolean', description: 'checkbox/radio 的目标状态；给了就不看 value' },
    clear: { type: 'boolean', default: false, description: '先清空再写' },
    fields: {
      type: 'array',
      description: '批量填表',
      items: {
        type: 'object',
        properties: {
          selector: { type: 'string' },
          name: { type: 'string' },
          label: { type: 'string' },
          placeholder: { type: 'string' },
          value: { type: 'string' },
          checked: { type: 'boolean' },
        },
      },
    },
    submit: { type: 'boolean', default: false, description: 'fields 全部写完后提交所在表单' },
    ctx: { type: 'string' },
    tab: { type: 'string' },
  },
};

import { fail, ok } from '../_internal/result.mjs';
import { ctxRefOf, normalizeTarget, pageParams } from '../_internal/shape.mjs';

export async function run(args, { service }) {
  const hasFields = Array.isArray(args.fields) && args.fields.length > 0;
  const target = normalizeTarget(args.target);

  if (!hasFields && !target) {
    return fail('BROWSER_TARGET_INVALID', '要么给 target={by,value}（单个控件），要么给非空 fields[]（批量填表）', '批量填表每项至少给 selector/name/label/placeholder 之一');
  }
  if (hasFields && target) {
    // 同时给会让「到底先写哪个、submit 提交谁的表单」变成隐式规则，不猜。
    return fail('BROWSER_TARGET_INVALID', 'target 与 fields 只能给一个：单个控件用 target，多个用 fields');
  }
  if (!hasFields && args.checked === undefined && args.value === undefined && args.clear !== true) {
    return fail('BROWSER_TARGET_INVALID', '单个控件至少要给 value / checked / clear 之一，否则没有可执行的动作');
  }

  const params = pageParams(args);
  if (target) params.target = target;
  else delete params.target;

  return ok(await service.page.setValue(ctxRefOf(args), params));
}
