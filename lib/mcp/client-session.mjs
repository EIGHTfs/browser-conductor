/**
 * 每个 MCP 客户端会话的「隐式默认 ctx」。
 *
 * 要解决的具体故障：省略 `ctx` 时能力层会回落到「最近活跃上下文」——同一个守护上如果
 * 有多个客户端（同一进程里多个 HTTP 会话、或一个客户端开了好几个上下文），
 * 这个回落就可能把操作打到**别人刚开的页面**上。外部复测就踩到过一次。
 *
 * 设计取舍（三条，按重要性排）：
 *   1) **显式 `ctx` 永远优先**——老调用方传了 ctx 就走自己的，行为完全不变；
 *   2) **默认 ctx 是「钉住的」而不是「最近活跃的」**：第一次真正需要时才开一个，
 *      之后一直用它，不会因为别的客户端开了新上下文而漂移；
 *   3) **返回值必须回填实际生效的 ctx**（`payload.ctx`）——隐式状态已经够隐蔽了，
 *      不能让调用方再猜「我这次打到了哪个上下文」。
 *
 * 边界（诚实写清）：
 *   - stdio 壳之间本来就各自独立进程、各自的会话表（internal-api §2.1 的 ctx id 是**进程内**标签，
 *     两个壳都可能拿到 `c1`，但它们是不同的底层 BrowserContext）。所以这条改进对 stdio 的价值是
 *     「不再依赖最近活跃」的可预测性；真正防串的是同进程内多个客户端共享一个会话表的场景。
 *   - 多页面并行仍需要显式传 ctx（默认 ctx 只有一个）。
 */

/** 工具是否接受 ctx 参数（看它自己的 schema，不猜）。 */
function acceptsCtx(tool) {
  return Boolean(tool?.parameters?.properties?.ctx);
}

/**
 * conductor 的首步是 `open` 时**不注入**默认 ctx：`open` 的语义是「开一个新的上下文/标签」，
 * 注入会让它变成「在默认 ctx 里加一个标签」，与调用意图相反。
 * 反过来，调用成功后把 open 出来的 ctx 采纳为自己的默认 ctx（这样后续漏传 ctx 也有落脚点）。
 */
function conductorOpensNewContext(args) {
  if (!args || !('steps' in args)) return true; // 无 steps 时交给工具自己报错，不注入
  const steps = Array.isArray(args.steps) ? args.steps : [args.steps];
  return steps.length > 0 && String(steps[0]?.action ?? '') === 'open';
}

/**
 * 创建一个客户端会话。
 *
 * @param {{ service: object, clientId?: string, log?: Function }} options
 */
export function createClientSession({ service, clientId = 'client', log = () => {} }) {
  /** 已钉住的默认 ctx（懒创建）。 */
  let defaultCtx = null;
  /** 并发保险：多个请求同时需要默认 ctx 时只开一个。 */
  let opening = null;

  /** 懒开一个默认 ctx；失败不抛（让原调用照旧回落到能力层语义，并记一条日志）。 */
  async function ensureDefaultCtx() {
    if (defaultCtx) return defaultCtx;
    if (opening) return opening;
    if (typeof service?.sessions?.open !== 'function') return null;
    opening = (async () => {
      try {
        const opened = await service.sessions.open({});
        defaultCtx = typeof opened?.ctx === 'string' ? opened.ctx : null;
        log(`默认 ctx 已分配：${defaultCtx}（client=${clientId}）`);
        return defaultCtx;
      } catch (error) {
        log(`默认 ctx 分配失败（本次调用按能力层默认语义执行）：${error?.message ?? error}`);
        return null;
      } finally {
        opening = null;
      }
    })();
    return opening;
  }

  return {
    clientId,
    get defaultCtx() {
      return defaultCtx;
    },

    /**
     * 决定本次调用要不要注入默认 ctx。
     *
     * @returns {Promise<{ args: object, injectedCtx: string | null }>}
     *   `injectedCtx` 非 null 表示「这次用了隐式默认 ctx」，调用方要把它回填到返回值里。
     */
    async apply(tool, args = {}) {
      // 显式 ctx 优先（空串视同没给）
      if (typeof args?.ctx === 'string' && args.ctx) return { args, injectedCtx: null };
      if (!acceptsCtx(tool)) return { args, injectedCtx: null };
      // `status` 是只读探针：不能因为「看一眼状态」就开一个上下文（会白占一条 CDP 连接、
      // 还会让空闲回收永远等不到 0）。只有它真要用 ctx 的 challenge 动作才注入。
      if (tool?.name === 'status' && args?.action !== 'challenge') return { args, injectedCtx: null };
      if (tool?.name === 'conductor' && conductorOpensNewContext(args)) return { args, injectedCtx: null };

      const ctx = await ensureDefaultCtx();
      if (!ctx) return { args, injectedCtx: null };
      return { args: { ...args, ctx }, injectedCtx: ctx };
    },

    /**
     * 调用成功后更新会话状态：
     *  - `open` 类调用产出了新 ctx 而自己还没有默认 ctx 时，采纳它（后续漏传 ctx 有落脚点）；
     *  - 并把「实际生效的 ctx」回填到返回值，调用方不用猜。
     */
    observeResult(tool, payload) {
      if (!payload || payload.ok === false) return payload;
      const producedCtx = tool?.name === 'conductor' && typeof payload.ctx === 'string' && payload.ctx ? payload.ctx : null;
      if (producedCtx && !defaultCtx) {
        defaultCtx = producedCtx;
        log(`默认 ctx 采纳为 ${defaultCtx}（来自 open，client=${clientId}）`);
      }
      return payload;
    },

    /** 壳退出时释放默认 ctx（失败忽略：上下文可能已被空闲回收）。 */
    async release() {
      if (!defaultCtx) return;
      const closing = defaultCtx;
      defaultCtx = null;
      if (typeof service?.sessions?.close === 'function') {
        await Promise.resolve(service.sessions.close(closing)).catch(() => {});
      }
    },
  };
}
