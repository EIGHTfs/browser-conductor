/**
 * 回环 TCP 代理：对外暴露 CDP 端口，转发到浏览器实际监听的内部端口。
 *
 * 为什么不让浏览器直接对外监听：
 *  1) 任何对外端口都等于把「完全操控浏览器（含读 cookie）」开放给同机任意进程。代理只绑
 *     127.0.0.1，强制 `Authorization: Bearer <token>`（token 每次启动随机生成、存 0600
 *     状态文件），且只放行读元数据与 /devtools 通道，挡掉 /json/new|close|activate。
 *  2) 代理知道「当前有没有客户端连着」⇒ 空闲回收可以精确判定，不必猜 CDP 活动。
 *  3) 元数据响应里的 webSocketDebuggerUrl 改写成代理自己的地址（带 token），否则调用方会
 *     直连内部端口，凭据门与连接计数同时失真。
 *
 * 每条连接只解析首个请求头（redesign 第五节第 2 条）：之后的字节按裸管道处理，所以
 * 非升级请求必须 pin 成 `connection: close`，否则同连接上的第二个请求就绕过凭据门。
 */
import net from 'node:net';

/** 放行的元数据路径（只读）。 */
const META_PATHS = new Set(['/json/version', '/json/list']);
/** 请求头攒这么多还没收全就当超大头拒绝。 */
const MAX_HEADER_BYTES = 16 * 1024;
/** 连上但一直不发请求的连接不能一直占着。 */
const HEAD_TIMEOUT_MS = 10_000;
/** 非升级连接在上游静止这么久就收尾（否则悬挂连接会把空闲回收钉死）。 */
const IDLE_FLUSH_MS = 2_000;
/** 任一侧半开时最多等这么久就强拆。 */
const HALF_OPEN_GRACE_MS = 5_000;

const REASONS = Object.freeze({
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  408: 'Request Timeout',
  431: 'Request Header Fields Too Large',
});

/** 单条连接的记账对象：计数、定时器、上游句柄都挂这里，避免闭包到处漏。 */
function newConnection(client) {
  return { client, upstream: null, counted: false, settled: false, headTimer: null, buffered: Buffer.alloc(0) };
}

/** 减连接计数（幂等：只有真的加过才减）。 */
function releaseConnection(state, stats) {
  if (!state.counted) return;
  state.counted = false;
  stats.connections = Math.max(0, stats.connections - 1);
}

/** 两侧都拆掉（幂等）。 */
function destroyBoth(state) {
  if (state.upstream && !state.upstream.destroyed) state.upstream.destroy();
  if (!state.client.destroyed) state.client.destroy();
}

/** 任一侧 close/error 时调用：立刻减计数，宽限期后强拆残留半开连接。 */
function settleConnection(state, stats) {
  if (state.settled) return;
  state.settled = true;
  releaseConnection(state, stats);
  if (state.headTimer) clearTimeout(state.headTimer);
  if (state.maxLifeTimer) clearTimeout(state.maxLifeTimer);
  const grace = setTimeout(() => destroyBoth(state), HALF_OPEN_GRACE_MS);
  grace.unref?.();
}

/** 拒绝请求：回一个自解释的短响应，然后收连接。 */
function rejectRequest(state, stats, ctx, code, message) {
  const body = `${message}\n`;
  ctx.log(`proxy: ${code} ${message}`);
  state.client.end(
    `HTTP/1.1 ${code} ${REASONS[code] ?? 'Error'}\r\n`
    + 'content-type: text/plain; charset=utf-8\r\n'
    + `content-length: ${Buffer.byteLength(body)}\r\n`
    + `connection: close\r\n\r\n${body}`,
  );
  settleConnection(state, stats);
}

/** 头部里的 connection 改写成 close（代理只检查首个请求头，keep-alive 等于免检裸管道）。 */
function pinClose(headText) {
  return /(^|\r\n)connection:[^\r\n]*/i.test(headText)
    ? headText.replace(/(^|\r\n)connection:[^\r\n]*/i, '$1connection: close')
    : `${headText}\r\nconnection: close`;
}

/** 同上，但只动头部、body 原样保留。 */
function pinCloseBuffer(buffer) {
  const split = buffer.indexOf('\r\n\r\n');
  if (split === -1) return buffer;
  const head = pinClose(buffer.subarray(0, split).toString('latin1'));
  return Buffer.concat([Buffer.from(head, 'latin1'), buffer.subarray(split)]);
}

/** 把元数据 JSON 里的 WebSocket 地址改成走代理并附上 token。 */
function rewriteMetaBody(body, ctx, publicPort) {
  return Buffer.from(
    body
      .toString('utf8')
      .replace(/"webSocketDebuggerUrl"\s*:\s*"ws:\/\/[^/"]+(\/[^"]*)"/g, (_match, path) => {
        const separator = path.includes('?') ? '&' : '?';
        return `"webSocketDebuggerUrl":"ws://${ctx.host}:${publicPort}${path}${separator}token=${ctx.token}"`;
      }),
    'utf8',
  );
}

/** 凭据门：Authorization Bearer 或 ?token=（后者给不支持自定义头的 WebSocket 客户端用）。 */
function authorize(headers, url, token) {
  return headers.authorization === `Bearer ${token}` || url.searchParams.get('token') === token;
}

/** 路径白名单：只读元数据 + /devtools 通道。 */
function isAllowedPath(method, pathname) {
  if (pathname.startsWith('/devtools/')) return true;
  const readOnly = method === 'GET' || method === 'HEAD';
  return readOnly && (META_PATHS.has(pathname) || pathname === '/json/protocol');
}

/** 建上游连接、加计数、挂双关回调。 */
function forwardTo(state, stats, ctx) {
  const upstream = net.connect({ host: ctx.host, port: ctx.target });
  state.upstream = upstream;
  state.counted = true;
  stats.connections += 1;
  ctx.onConnect();
  upstream.on('error', () => {
    settleConnection(state, stats);
    destroyBoth(state);
  });
  upstream.on('close', () => {
    if (!state.client.destroyed) state.client.end();
    settleConnection(state, stats);
  });
  state.client.on('close', () => {
    if (upstream && !upstream.destroyed) upstream.end();
    settleConnection(state, stats);
  });
  return upstream;
}

/** WebSocket 升级：必须双向 pipe（唯一真正需要长连接的路径）。 */
function pipeUpgrade(state, stats, ctx, first) {
  const upstream = forwardTo(state, stats, ctx);
  state.client.unshift(first);
  state.client.pipe(upstream);
  upstream.pipe(state.client);
}

/** 普通 HTTP：只单向转发，绝不把客户端接回上游（首个请求头之后就是裸管道）。 */
function pipePlain(state, stats, ctx, first) {
  const upstream = forwardTo(state, stats, ctx);
  const finish = () => {
    if (!state.client.destroyed) state.client.end();
    settleConnection(state, stats);
  };
  let idle = setTimeout(finish, IDLE_FLUSH_MS);
  idle.unref?.();
  upstream.on('data', () => {
    clearTimeout(idle);
    idle = setTimeout(finish, IDLE_FLUSH_MS);
    idle.unref?.();
  });
  upstream.on('close', () => clearTimeout(idle));
  upstream.write(first);
  upstream.pipe(state.client);
}

/** 元数据响应：等 body 到齐，改写 webSocketDebuggerUrl 后再回给客户端。 */
function forwardMeta(state, stats, ctx, first) {
  const upstream = forwardTo(state, stats, ctx);
  let response = Buffer.alloc(0);
  const onResponse = (chunk) => {
    response = Buffer.concat([response, chunk]);
    const split = response.indexOf('\r\n\r\n');
    if (split === -1) {
      if (response.length > 64 * 1024) upstream.destroy();
      return;
    }
    const headText = response.subarray(0, split).toString('latin1');
    const length = Number(/content-length:\s*(\d+)/i.exec(headText)?.[1] ?? NaN);
    const body = response.subarray(split + 4);
    // 正常 chrome 一定带 content-length；拿不到就继续攒，别猜 body 边界
    if (!Number.isInteger(length) || body.length < length) return;
    upstream.off('data', onResponse);
    upstream.pause();
    const status = Number(headText.split('\r\n')[0].split(' ')[1] ?? 0);
    const payload = status === 200 ? rewriteMetaBody(body.subarray(0, length), ctx, ctx.publicPort()) : body.subarray(0, length);
    const head = pinClose(
      status === 200
        ? headText.replace(/content-length:\s*\d+/i, `content-length: ${payload.length}`)
        : headText,
    );
    state.client.write(`${head}\r\n\r\n`);
    state.client.write(payload);
    const rest = body.subarray(length);
    if (rest.length) state.client.write(rest);
    state.client.end();
    settleConnection(state, stats);
  };
  upstream.write(first);
  upstream.on('data', onResponse);
}

/** 首请求分派：校验 → 白名单 → 四条转发路径之一。 */
function dispatchRequest(state, stats, ctx, first, wantsMeta) {
  const split = first.indexOf('\r\n\r\n');
  const lines = first.subarray(0, split).toString('latin1').split('\r\n');
  const [method, rawPath] = (lines[0] ?? '').split(' ');
  if (!method || !rawPath) return rejectRequest(state, stats, ctx, 400, 'bad request line');
  const headers = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  let url;
  try {
    url = new URL(rawPath, `http://${ctx.host}`);
  } catch {
    return rejectRequest(state, stats, ctx, 400, 'bad request path');
  }
  if (!authorize(headers, url, ctx.token)) {
    return rejectRequest(state, stats, ctx, 401, `missing or invalid token for ${method} ${url.pathname}`);
  }
  const pathname = url.pathname.replace(/\/$/, '') || '/';
  if (!isAllowedPath(method, pathname)) {
    return rejectRequest(state, stats, ctx, 403, `path not allowed: ${url.pathname}`);
  }
  const isUpgrade = typeof headers.upgrade === 'string' && headers.upgrade.length > 0;
  if (isUpgrade) return pipeUpgrade(state, stats, ctx, first);
  return wantsMeta ? forwardMeta(state, stats, ctx, pinCloseBuffer(first)) : pipePlain(state, stats, ctx, pinCloseBuffer(first));
}

/** 收请求头（收全就撤头超时定时器，否则它会拆掉已建立的 WebSocket 长连接）。 */
function attachConnection(state, stats, ctx) {
  const onData = (chunk) => {
    state.buffered = Buffer.concat([state.buffered, chunk]);
    const split = state.buffered.indexOf('\r\n\r\n');
    if (split === -1) {
      if (state.buffered.length > MAX_HEADER_BYTES) {
        state.client.off('data', onData);
        rejectRequest(state, stats, ctx, 431, 'request headers too large');
      }
      return;
    }
    state.client.off('data', onData);
    if (state.headTimer) {
      clearTimeout(state.headTimer);
      state.headTimer = null;
    }
    const firstLine = state.buffered.subarray(0, split).toString('latin1').split('\r\n')[0] ?? '';
    const [method, rawPath] = firstLine.split(' ');
    let wantsMeta = false;
    try {
      const pathname = new URL(rawPath, `http://${ctx.host}`).pathname.replace(/\/$/, '') || '/';
      wantsMeta = (method === 'GET' || method === 'HEAD') && META_PATHS.has(pathname);
    } catch {
      wantsMeta = false; // 交给 dispatchRequest 统一拒绝
    }
    dispatchRequest(state, stats, ctx, state.buffered, wantsMeta);
  };
  state.headTimer = setTimeout(() => {
    state.client.off('data', onData);
    rejectRequest(state, stats, ctx, 408, 'request headers timeout');
  }, HEAD_TIMEOUT_MS);
  state.headTimer.unref?.();
  state.client.on('data', onData);
  state.client.on('error', () => {
    settleConnection(state, stats);
    destroyBoth(state);
  });
}

/**
 * 建代理（未 listen）。
 * @param {{listenPort: number, targetPort: number, host?: string, token: string,
 *          log?: (m: string) => void, onConnect?: () => void}} options
 */
/** 代理对外接口：读连接数、改上游指向、监听与关闭。单独成函数，避免 createProxy 变成大对象字面量。 */
function makeProxyApi({ server, stats, runtime, ctx, listenPort, sockets }) {
  return {
    get connections() {
      return stats.connections;
    },
    get targetPort() {
      return runtime.target;
    },
    /** 浏览器重启后会换内部端口，代理必须跟着改指向。 */
    setTarget(port) {
      runtime.target = port;
    },
    get listening() {
      return server.listening;
    },
    get port() {
      return ctx.publicPort();
    },
    listen() {
      return new Promise((resolve, rejectPromise) => {
        server.once('error', rejectPromise);
        server.listen(listenPort, ctx.host, () => {
          server.off('error', rejectPromise);
          resolve(ctx.publicPort());
        });
      });
    },
    close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * 建代理（未 listen）。
 * @param {{listenPort: number, targetPort: number, host?: string, token: string,
 *          log?: (m: string) => void, onConnect?: () => void}} options
 */
export function createProxy({
  listenPort,
  targetPort,
  host = '127.0.0.1',
  token,
  log = () => {},
  onConnect = () => {},
  maxConnectionMs = 0,
}) {
  if (!token) throw new Error('createProxy 需要 token（公开端口不允许无凭据开放）');
  const stats = { connections: 0 };
  const runtime = { target: targetPort };
  // publicPort 需要 server 已创建，所以先声明后用（闭包在 listen 之后才被调用）
  let server = null;
  const publicPort = () => {
    const address = server?.address();
    return address && typeof address === 'object' ? address.port : listenPort;
  };
  const ctx = {
    host,
    token,
    log,
    onConnect,
    publicPort,
    get target() {
      return runtime.target;
    },
  };
  const sockets = new Set();
  server = net.createServer((client) => {
    sockets.add(client);
    const state = newConnection(client);
    // 单条连接寿命上限：半开/僵尸连接占着 connections 计数会永久挡住守护的空闲回收。
    // 到点主动收连接，客户端若仍在用会重连，不会丢数据（只有长连接会被切断）。
    if (maxConnectionMs > 0) {
      state.maxLifeTimer = setTimeout(() => {
        if (state.settled) return;
        log(`proxy: 连接超过 ${maxConnectionMs}ms，主动回收`);
        settleConnection(state, stats);
        destroyBoth(state);
      }, maxConnectionMs);
      state.maxLifeTimer.unref?.();
    }
    attachConnection(state, stats, ctx);
  });
  server.on('error', (error) => log(`proxy error: ${error.message}`));
  return makeProxyApi({ server, stats, runtime, ctx, listenPort, sockets });
}
