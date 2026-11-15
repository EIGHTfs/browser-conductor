/**
 * 观察类能力：snapshot（可交互元素）/ a11y（无障碍树）/ challenge（人机校验检测）。
 *
 * 三者都只读页面、不改状态；返回结构见 docs/internal-api.md §2.3 与 contract-proposal 2.5/2.6。
 */
import { A11Y_SCRIPT, CHALLENGE_SCRIPT, SNAPSHOT_SCRIPT } from './scripts.mjs';
import { runScript } from './runtime.mjs';

const DEFAULT_MAX_ELEMENTS = 200;
const DEFAULT_MAX_NODES = 500;
/** a11y 走整棵 DOM 遍历，比 snapshot 慢；给它独立的宽裕超时。 */
const A11Y_TIMEOUT_MS = 60_000;

/** 可交互元素 + 坐标（坐标是页面 CSS 像素，可直接喂给 click）。 */
export async function snapshotOp(deps, ref, params = {}) {
  const maxElements = Number.isFinite(params.maxElements) ? params.maxElements : DEFAULT_MAX_ELEMENTS;
  const result = await runScript(deps, ref.page, SNAPSHOT_SCRIPT, { maxElements });
  return {
    url: result.url,
    title: result.title,
    elements: result.elements,
    truncated: Boolean(result.truncated),
  };
}

/** 无障碍树：role/name/value/states/depth/坐标。 */
export async function a11yOp(deps, ref, params = {}) {
  const maxNodes = Number.isFinite(params.maxNodes) ? params.maxNodes : DEFAULT_MAX_NODES;
  const includeHidden = params.includeHidden === true;
  const result = await runScript(deps, ref.page, A11Y_SCRIPT, { maxNodes, includeHidden }, A11Y_TIMEOUT_MS);
  return { count: result.count, nodes: result.nodes, truncated: Boolean(result.truncated) };
}

/** 人机校验检测：只报状态与标记，不尝试绕过（契约里它是状态而非动作）。 */
export async function challengeOp(deps, ref) {
  const result = await runScript(deps, ref.page, CHALLENGE_SCRIPT, {});
  return { blocked: Boolean(result.blocked), kind: result.kind ?? null, markers: result.markers ?? [] };
}
