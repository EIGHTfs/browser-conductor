/**
 * conductor 的步骤动作表：10 个动作 → `{ parameters, run }`。
 *
 * 为什么把动作实现搬进 `_internal/steps/`：这 10 个能力（open/navigate/wait/click/type/set_value/eval/tabs/screenshot/download）
 * 不再各自是工具，但**参数 schema 与实现一行都没变**——工具面合并的是"入口数量"，不是能力。
 * 搬到内部模块的好处：① conductor 可以直接复用；② 每个动作仍按契约第 2 节逐字段校验；
 * ③ 将来若要拆回多工具，只是重新注册一次，不用重写。
 *
 * 注意：`parameters` 里不含 `ctx` / `tab` 的语义重复——它们由 conductor 的顶层 `ctx` 或步骤级 `ctx/tab` 注入。
 */

import * as click from './click.mjs';
import * as download from './download.mjs';
import * as evaluate from './eval.mjs';
import * as navigate from './navigate.mjs';
import * as open from './open.mjs';
import * as screenshot from './screenshot.mjs';
import * as setValue from './set_value.mjs';
import * as tabs from './tabs.mjs';
import * as type from './type.mjs';
import * as wait from './wait.mjs';

/**
 * 动作名 → 模块。
 * 键名即 `steps[].action` 的合法取值（契约里 conductor 的 action 枚举就是这 10 个）。
 */
export const STEP_ACTIONS = {
  open,
  navigate,
  wait,
  click,
  type,
  set_value: setValue,
  // 对外动作名沿用 eval（旧工具名），落到能力层仍是 page.evaluate
  eval: evaluate,
  tabs,
  screenshot,
  download,
};

/** 合法 action 列表（错误提示与 schema 枚举共用，避免两处漂移）。 */
export const STEP_ACTION_NAMES = Object.keys(STEP_ACTIONS);
