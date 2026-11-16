/**
 * read —— 读取页面内容（契约 §2.7，四合一）。
 *
 * 为什么合一个工具：content/markdown/extract/value 都是「读」，只是产物形态不同；
 * 拆成四个会让模型在「要正文还是列表」上多绕一轮。代价是 mode 分支要写清。
 *
 * 「selector 是容器」这个坑保留在 description 里：`selector` 是**容器**，
 * 字段选择器在容器内部查找——这是最常被误解的一处。
 */

export const description =
  '读页面内容（4 个 mode）：'
  + 'content=取 HTML/文本/JSON（format 选）；'
  + 'markdown=转结构化正文；'
  + 'extract=**抓列表用它，别写 eval 手搓 querySelectorAll**（selector 是容器、fields 是容器内字段、值写 "选择器@属性"，@href 得绝对地址，取不到给 null）；'
  + 'value=读某个控件的当前值。'
  + '例：read({mode:"extract", selector:"div.card", fields:{title:".t", href:"a@href"}}) → {items:[{title,href}]}';

// 工具裸名（前缀由各协议面自己加：MCP 面 → mcp__<server>__read）。
export const name = 'read';

export const parameters = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: ['content', 'markdown', 'extract', 'value'], default: 'content' },
    format: { type: 'string', enum: ['html', 'txt', 'json'], description: 'mode=content 时用' },
    selector: { type: 'string', description: '限定作用域（mode=content/extract 时作为容器）' },
    maxChars: { type: 'number', default: 200000 },
    fields: { type: 'object', description: 'mode=extract 用：字段名 → "选择器" 或 "选择器@属性"', additionalProperties: { type: 'string' } },
    target: { type: 'object', description: 'mode=value 用：读哪个控件的当前值' },
    ctx: { type: 'string' },
    tab: { type: 'string' },
  },
};

import { fail, ok } from '../_internal/result.mjs';
import { ctxRefOf, normalizeTarget, pageParams } from '../_internal/shape.mjs';

export async function run(args, { service }) {
  const params = pageParams(args);

  if (args.mode === 'value') {
    const target = normalizeTarget(args.target);
    // 定位参数不合法是调用方错误，直接给稳定码 BROWSER_TARGET_INVALID，别让能力层猜。
    if (!target) return fail('BROWSER_TARGET_INVALID', 'mode=value 需要 target={by,value}（by 取 css/text/xpath）');
    const result = await service.page.read(ctxRefOf(args), { ...params, target, mode: 'value' });
    return ok({ value: result?.value ?? '', tag: result?.tag ?? '', type: result?.type ?? '' });
  }

  if (args.mode === 'extract') {
    const result = await service.page.read(ctxRefOf(args), { ...params, mode: 'extract' });
    // §2.3 定死：items 是 Array<Record<string, string|null>>，取不到的字段给 null（不省略键）。
    return ok({ items: Array.isArray(result?.items) ? result.items : [] });
  }

  const result = await service.page.read(ctxRefOf(args), params);
  return ok({
    content: typeof result === 'string' ? result : result?.content ?? '',
    ...(result?.truncated !== undefined ? { truncated: result.truncated === true } : {}),
  });
}
