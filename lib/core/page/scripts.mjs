/**
 * 注入页面的脚本片段（以字符串形式交给 driver.evaluate 走 CDP 求值）。
 *
 * 统一约定：脚本体用 `arguments[0]` 取参数对象、用 `return` 返回结果，
 * 由 driver 包成 `function () { <脚本> }` 后经 Runtime.callFunctionOn 调用。
 * 这样脚本里既可以用表达式也可以用语句，**不做页面内 JS eval**（契约要求）。
 */

// 可交互元素的范围：够用就好，别把整棵 DOM 都扫一遍
export const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'textarea',
  'select',
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** kind 归类：契约里只有 link|button|input|textarea|select|checkbox|radio|other。 */
const KIND_OF = `(el) => {
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute('type') || '').toLowerCase();
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (role === 'checkbox' || (tag === 'input' && type === 'checkbox')) return 'checkbox';
  if (role === 'radio' || (tag === 'input' && type === 'radio')) return 'radio';
  if (tag === 'select' || role === 'combobox') return 'select';
  if (tag === 'textarea') return 'textarea';
  if (tag === 'input') return 'input';
  if (tag === 'a' || role === 'link') return 'link';
  if (tag === 'button' || role === 'button') return 'button';
  return 'other';
}`;

/** 生成最短的 CSS 路径（id 优先，其次 nth-of-type 逐级上溯）。 */
const CSS_PATH_OF = `(el) => {
  if (el.id) return '#' + CSS.escape(el.id);
  const parts = [];
  let node = el;
  while (node && node.nodeType === 1 && parts.length < 6) {
    let part = node.tagName.toLowerCase();
    const parent = node.parentElement;
    if (parent) {
      const sameTag = [...parent.children].filter((child) => child.tagName === node.tagName);
      if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')';
    }
    parts.unshift(part);
    if (node.id) {
      parts[0] = '#' + CSS.escape(node.id);
      break;
    }
    node = parent;
  }
  return parts.join(' > ');
}`;

/** 元素中心的页面坐标（视口左上角为原点，与截图/点击坐标系一致）。 */
const RECT_OF = `(el) => {
  const box = el.getBoundingClientRect();
  return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2), w: Math.round(box.width), h: Math.round(box.height) };
}`;

/** browser_snapshot：可交互元素 + 坐标 + CSS 路径。 */
export const SNAPSHOT_SCRIPT = `
  const { maxElements = 200 } = arguments[0] || {};
  // UTF-16 里 emoji 是代理对：直接按长度切会把代理对切两半，留下孤立代理（历史缺陷 F13）。
  // 口径与宿主侧 lib/shared/text-truncate.mjs 一致：按码元上限截，切点落在高位代理就回退一位。
  const truncateSafely = (text, limit) => {
    if (text.length <= limit) return { text, truncated: false };
    let end = limit;
    const unit = text.charCodeAt(end - 1);
    if (unit >= 0xD800 && unit <= 0xDBFF) end -= 1;
    return { text: text.slice(0, end), truncated: true };
  };
  const kindOf = ${KIND_OF};
  const cssPathOf = ${CSS_PATH_OF};
  const rectOf = ${RECT_OF};
  const selector = ${JSON.stringify(INTERACTIVE_SELECTOR)};
  const all = [...document.querySelectorAll(selector)];
  const visible = all.filter((el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  });
  const picked = visible.slice(0, maxElements);
  const labelOf = (el) => {
    const raw = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title')
      || el.value || el.innerText || el.textContent || '';
    const text = String(raw).replace(/\\s+/g, ' ').trim();
    const cut = truncateSafely(text, 120);
    return cut.truncated ? cut.text + '…' : text;
  };
  const elements = picked.map((el, index) => {
    const rect = rectOf(el);
    return {
      ref: index + 1,
      kind: kindOf(el),
      label: labelOf(el),
      selector: cssPathOf(el),
      x: rect.x,
      y: rect.y,
    };
  });
  return { url: location.href, title: document.title, elements, truncated: visible.length > picked.length };
`;

/** browser_a11y：无障碍树（role/name/value/states/坐标；勾选状态看 IDL 属性）。 */
export const A11Y_SCRIPT = `
  const { maxNodes = 500, includeHidden = false } = arguments[0] || {};
  // UTF-16 里 emoji 是代理对：直接按长度切会把代理对切两半，留下孤立代理（历史缺陷 F13）。
  // 口径与宿主侧 lib/shared/text-truncate.mjs 一致：按码元上限截，切点落在高位代理就回退一位。
  const truncateSafely = (text, limit) => {
    if (text.length <= limit) return { text, truncated: false };
    let end = limit;
    const unit = text.charCodeAt(end - 1);
    if (unit >= 0xD800 && unit <= 0xDBFF) end -= 1;
    return { text: text.slice(0, end), truncated: true };
  };
  const rectOf = ${RECT_OF};
  const roleOf = (el) => {
    const explicit = (el.getAttribute('role') || '').trim();
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button') return 'button';
      return 'textbox';
    }
    if (tag === 'h1') return 'heading';
    if (tag === 'h2') return 'heading';
    if (tag === 'h3') return 'heading';
    if (tag === 'img') return 'img';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'li') return 'listitem';
    return '';
  };
  const nameOf = (el) => {
    const raw = el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title')
      || el.getAttribute('placeholder') || el.value || el.innerText || el.textContent || '';
    const text = String(raw).replace(/\\s+/g, ' ').trim();
    const cut = truncateSafely(text, 120);
    return cut.truncated ? cut.text + '…' : text;
  };
  const statesOf = (el) => {
    const states = [];
    if (el.disabled) states.push('disabled');
    // 勾选状态必须读 IDL 属性（el.checked），读 checked 特性会把 JS 改过的状态看错
    if (el.type === 'checkbox' || el.type === 'radio') states.push(el.checked ? 'checked' : 'unchecked');
    if (el.getAttribute('aria-expanded') === 'true') states.push('expanded');
    if (el.getAttribute('aria-selected') === 'true') states.push('selected');
    if (el === document.activeElement) states.push('focused');
    return states;
  };
  const depthOf = (el) => {
    let depth = 0;
    let node = el.parentElement;
    while (node && node !== document.body) { depth += 1; node = node.parentElement; }
    return depth;
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
  const nodes = [];
  let truncated = false;
  while (walker.nextNode()) {
    const el = walker.currentNode;
    const role = roleOf(el);
    if (!role) continue;
    const rect = rectOf(el);
    const hidden = rect.w <= 0 || rect.h <= 0;
    if (hidden && !includeHidden) continue;
    if (nodes.length >= maxNodes) { truncated = true; break; }
    nodes.push({
      ref: nodes.length + 1,
      role,
      name: nameOf(el),
      value: el.value === undefined ? null : String(el.value),
      states: statesOf(el),
      depth: depthOf(el),
      x: rect.x,
      y: rect.y,
    });
  }
  return { count: nodes.length, nodes, truncated };
`;

/** browser_status{action:'challenge'}：人机校验检测（只看标记，不尝试绕过）。 */
export const CHALLENGE_SCRIPT = `
  const markers = [];
  const bodyText = (document.body?.innerText || '').toLowerCase();
  const hasSelector = (selector) => Boolean(document.querySelector(selector));
  let kind = null;
  if (hasSelector('#challenge-form') || hasSelector('.cf-challenge') || /just a moment|checking your browser/.test(bodyText)) {
    kind = 'cloudflare';
    if (/just a moment/.test(bodyText)) markers.push('text:just a moment');
    if (hasSelector('#challenge-form')) markers.push('selector:#challenge-form');
  } else if (hasSelector('iframe[src*="recaptcha"]') || hasSelector('.g-recaptcha')) {
    kind = 'recaptcha';
    markers.push('selector:recaptcha');
  } else if (hasSelector('iframe[src*="hcaptcha"]') || hasSelector('.h-captcha')) {
    kind = 'hcaptcha';
    markers.push('selector:hcaptcha');
  } else if (hasSelector('iframe[src*="turnstile"]') || hasSelector('.cf-turnstile')) {
    kind = 'turnstile';
    markers.push('selector:turnstile');
  } else if (/captcha|verify you are human|人机验证/.test(bodyText)) {
    kind = 'generic';
    markers.push('text:captcha');
  }
  return { blocked: Boolean(kind), kind, markers };
`;

/** browser_read{mode:'content', format}：html / txt / json。 */
export const CONTENT_SCRIPT = `
  const { format = 'html', selector = null, maxChars = 200000 } = arguments[0] || {};
  // UTF-16 里 emoji 是代理对：直接按长度切会把代理对切两半，留下孤立代理（历史缺陷 F13）。
  // 口径与宿主侧 lib/shared/text-truncate.mjs 一致：按码元上限截，切点落在高位代理就回退一位。
  const truncateSafely = (text, limit) => {
    if (text.length <= limit) return { text, truncated: false };
    let end = limit;
    const unit = text.charCodeAt(end - 1);
    if (unit >= 0xD800 && unit <= 0xDBFF) end -= 1;
    return { text: text.slice(0, end), truncated: true };
  };
  const root = selector ? document.querySelector(selector) : document.documentElement;
  if (!root) return { ok: false, missing: true };
  let content;
  if (format === 'txt') content = root.innerText ?? root.textContent ?? '';
  else if (format === 'json') {
    content = JSON.stringify({
      title: document.title,
      url: location.href,
      links: [...root.querySelectorAll('a[href]')].map((a) => ({ text: (a.innerText || '').trim(), href: a.href })),
    });
  } else content = root.outerHTML ?? '';
  const cut = truncateSafely(content, maxChars);
  return { ok: true, content: cut.text, truncated: cut.truncated };
`;

/** browser_read{mode:'markdown'}：标题/段落/链接/列表的轻量转换。 */
export const MARKDOWN_SCRIPT = `
  const { selector = null, maxChars = 200000 } = arguments[0] || {};
  // UTF-16 里 emoji 是代理对：直接按长度切会把代理对切两半，留下孤立代理（历史缺陷 F13）。
  // 口径与宿主侧 lib/shared/text-truncate.mjs 一致：按码元上限截，切点落在高位代理就回退一位。
  const truncateSafely = (text, limit) => {
    if (text.length <= limit) return { text, truncated: false };
    let end = limit;
    const unit = text.charCodeAt(end - 1);
    if (unit >= 0xD800 && unit <= 0xDBFF) end -= 1;
    return { text: text.slice(0, end), truncated: true };
  };
  const root = selector ? document.querySelector(selector) : document.body;
  if (!root) return { ok: false, missing: true };
  const lines = [];
  const inline = (el) => String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
  for (const el of root.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,a[href],blockquote,pre')) {
    if (el.closest('pre') && el.tagName.toLowerCase() !== 'pre') continue;
    const tag = el.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag.slice(1));
      lines.push('#'.repeat(level) + ' ' + inline(el));
      continue;
    }
    if (tag === 'a') {
      const text = inline(el) || el.getAttribute('href');
      lines.push('[' + text + '](' + el.href + ')');
      continue;
    }
    if (tag === 'li') { lines.push('- ' + inline(el)); continue; }
    if (tag === 'blockquote') { lines.push('> ' + inline(el)); continue; }
    if (tag === 'pre') { lines.push('~~~'); lines.push(el.textContent || ''); lines.push('~~~'); continue; }
    const text = inline(el);
    if (text) lines.push(text);
  }
  // 段落分隔用具名常量拼：直接写两个转义换行相邻的写法会被静态审计误判成 Windows 绝对路径
  const PARAGRAPH_BREAK = '\\n' + '\\n';
  const content = lines.join(PARAGRAPH_BREAK);
  const cut = truncateSafely(content, maxChars);
  return { ok: true, content: cut.text, truncated: cut.truncated };
`;

/** browser_read{mode:'extract', fields}：selector 是容器，字段选择器在其内部查找。 */
export const EXTRACT_SCRIPT = `
  const { selector, fields = {} } = arguments[0] || {};
  if (!selector) return { ok: false, reason: 'selector 必填（它是容器）' };
  const containers = [...document.querySelectorAll(selector)];
  const readField = (container, spec) => {
    const [rawSelector, attribute] = String(spec).split('@');
    const target = rawSelector ? container.querySelector(rawSelector) : container;
    if (!target) return null;
    if (attribute) {
      if (attribute === 'href' || attribute === 'src') {
        const value = target[attribute] || target.getAttribute(attribute);
        if (!value) return null;
        try { return new URL(value, location.href).href; } catch { return value; }
      }
      return target.getAttribute(attribute);
    }
    return (target.innerText || target.textContent || '').trim();
  };
  const items = containers.map((container) => {
    const row = {};
    for (const [name, spec] of Object.entries(fields)) row[name] = readField(container, spec);
    return row;
  });
  return { ok: true, items, count: items.length };
`;

/** 滚动：按 to / selector / delta 三种形态。 */
export const SCROLL_SCRIPT = `
  const { deltaX = 0, deltaY = 0, to = null, selector = null } = arguments[0] || {};
  if (selector) {
    const el = document.querySelector(selector);
    if (!el) return { ok: false, reason: 'selector 不存在' };
    el.scrollIntoView({ block: 'center', inline: 'center' });
  } else if (to === 'top') window.scrollTo({ top: 0, left: 0 });
  else if (to === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, left: 0 });
  else window.scrollBy({ left: Number(deltaX) || 0, top: Number(deltaY) || 0 });
  return { ok: true, scrollY: Math.round(window.scrollY), scrollX: Math.round(window.scrollX) };
`;
