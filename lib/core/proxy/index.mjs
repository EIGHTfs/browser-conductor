/**
 * 回环 TCP 代理：对外暴露 CDP 端口，转发到浏览器实际监听的内部端口。
 *
 * 为什么不让浏览器直接对外监听：
 *  1) 任何对外端口都等于把「完全操控浏览器（含读 cookie）」开放给同机任意进程。代理只绑
 *     127.0.0.1，强制 `Authorization: Bearer <token>`（token 每次启动随机生成、存 0600 状态文件），
 *     且只放行读元数据与 /devtools 通道，挡掉 /json/new|close|activate 这类控制接口。
 *  2) 代理知道「当前有没有客户端连着」⇒ 空闲回收可以精确判定，不必猜 CDP 活动。
 *  3) 元数据响应里的 webSocketDebuggerUrl 改写成代理自己的地址（带 token），否则调用方会
 *     直连内部端口，凭据门与连接计数同时失真。
 *
 * 每条连接只解析首个请求头（见 docs/redesign-proposal.md 第五节第 2 条）。
 */
import net from 'node:net';

/** 放行的元数据路径（只读）。 */
const META_PATHS = new Set(['/json/version', '/json/list']);
/** 请求头攒这么多还没收全就当超大头拒绝，避免内存被慢慢吃掉。 */
const MAX_HEADER_BYTES = 16 * 1024;
/** 头超时：连上但一直不发请求的连接不能一直占着。 */
const HEAD_TIMEOUT_MS = 10_000;
/** 非升级连接在上游静止这么久就收尾，免得连接悬挂把空闲回收钉死。 */
const IDLE_FLUSH_MS = 2_000;
/** 任一侧半开时，最多等这么久就强拆。 */
const HALF_OPEN_GRACE_MS = 5_000;

const REASONS = Object.freeze({
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  408: 'Request Timeout',
  431: 'Request Header Fields Too Large',
  502: 'Bad Gateway',
});

/**
 * 建代理（未 listen）。
 * @param {{listenPort: number, targetPort: number, host?: string, token: string, log?: (m: string) => void, onConnect?: () => void}} options
 */
export function createProxy({ listenPort, targetPort, host = '127.0.0.1', token, log = () => {}, onConnect = () => {} }) {
  if (!token) throw new Error('createProxy 需要 token（公开端口不允许无凭据开放）');
  const sockets = new Set();
  let connections = 0;
  let target = targetPort;

  const server = net.createServer((client) => {
    sockets.add(client);
    let upstream = null;
    let counted = false;
    let settled = false;
    let headTimer = null;

    const release = () => {
      if (!counted) return;
      counted = false;
      connections = Math.max(0, connections - 1);
    };
    const destroyBoth = () => {
      if (upstream && !upstream.destroyed) upstream.destroy();
      if (!client.destroyed) client.destroy();
    };
    // 任一侧 close/error 时调用，幂等：立刻正确减计数，并在宽限期后强拆残留半开连接。
    const settle = () => {
      if (settled) return;
      settled = true;
      release();
      if (headTimer) clearTimeout(headTimer);
      const grace = setTimeout(destroyBoth, HALF_OPEN_GRACE_MS);
      grace.unref?.();
    };
    const abort = () => {
      settle();
      destroyBoth();
    };
    const reject = (code, message) => {
      const body = `${message}\n`;
      log(`proxy: ${code} ${message}`);
      client.end(
        `HTTP/1.1 ${code} ${REASONS[code] ?? 'Error'}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
      );
      settle();
    };

    const publicPort = () => {
      const address = server.address();
      return address && typeof address === 'object' ? address.port : listenPort;
    };
    /** 把 connection 改写成 close：代理只解析首个请求头，之后是裸管道，keep-alive
     *  会让同一连接上的第二个请求绕过凭据门与白名单。 */
    const pinClose = (headText) => (/(^|\r\n)connection:[^\r\n]*/i.test(headText)
      ? headText.replace(/(^|\r\n)connection:[^\r\n]*/i, '$1connection: close')
      : `${headText}\r\nconnection: close`);
    /** 同上，但保留 body：只动头部。 */
    const pinCloseBuffer = (buffer) => {
      const split = buffer.indexOf('\r\n\r\n');
      if (split === -1) return buffer;
      return Buffer.concat([
        Buffer.from(pinClose(buffer.subarray(0, split).toString('latin1')), 'latin1'),
        buffer.subarray(split),
      ]);
    };
    /** 元数据 JSON 里的 WebSocket 地址改成走代理并带 token。 */
    const rewriteMeta = (body) => Buffer.from(
      body
        .toString('utf8')
        .replace(/"webSocketDebuggerUrl"\s*:\s*"ws:\/\/[^/"]+(\/[^"]*)"/g, (_match, path) => {
          const separator = path.includes('?') ? '&' : '?';
          return `"webSocketDebuggerUrl":"ws://${host}:${publicPort()}${path}${separator}token=${token}"`;
        }),
      'utf8',
    );

    /** 建上游连接并开始计数；转发内容由调用方写入（三种路径写法不同）。 */
    const forward = () => {
      upstream = net.connect({ host, port: target });
      sockets.add(upstream);
      counted = true;
      connections += 1;
      onConnect();
      upstream.on('error', abort);
      upstream.on('close', () => {
        if (!client.destroyed) client.end();
        settle();
      });
      client.on('close', () => {
        if (upstream && !upstream.destroyed) upstream.end();
        settle();
      });
      return upstream;
    };

    const handle = (method, rawPath, headers, firstChunk, wantsMeta) => {
      let url;
      try {
        url = new URL(rawPath, `http://${host}`);
      } catch {
        return reject(400, 'bad request path');
      }
      const authed = headers.authorization === `Bearer ${token}` || url.searchParams.get('token') === token;
      if (!authed) return reject(401, `missing or invalid token for ${method} ${url.pathname}`);
      const path = url.pathname.replace(/\/$/, '') || '/';
      const readOnly = method === 'GET' || method === 'HEAD';
      const allowed = path.startsWith('/devtools/') || (readOnly && (META_PATHS.has(path) || path === '/json/protocol'));
      if (!allowed) return reject(403, `path not allowed: ${url.pathname}`);

      const isUpgrade = typeof headers.upgrade === 'string' && headers.upgrade.length > 0;
      const forwarded = isUpgrade ? firstChunk : pinCloseBuffer(firstChunk);
      const upstreamSocket = forward();
      if (isUpgrade) {
        // WebSocket 升级：必须双向 pipe（真正需要长连接的就是这条路径）。
        client.unshift(forwarded);
        client.pipe(upstreamSocket);
        upstreamSocket.pipe(client);
        return;
      }
      if (!wantsMeta) {
        // 普通 HTTP：只单向转发，绝不把客户端接回上游 —— 代理只看过首个请求头，
        // 再接回去等于同一连接上的后续请求全部免检。
        let idle = setTimeout(() => {
          if (!client.destroyed) client.end();
          settle();
        }, IDLE_FLUSH_MS);
        idle.unref?.();
        upstreamSocket.on('data', () => {
          clearTimeout(idle);
          idle = setTimeout(() => {
            if (!client.destroyed) client.end();
            settle();
          }, IDLE_FLUSH_MS);
          idle.unref?.();
        });
        upstreamSocket.on('close', () => clearTimeout(idle));
        upstreamSocket.write(forwarded);
        upstreamSocket.pipe(client);
        return;
      }

      // 元数据响应：等 body 到齐后改写 webSocketDebuggerUrl 再回给客户端。
      let response = Buffer.alloc(0);
      const onResponse = (chunk) => {
        response = Buffer.concat([response, chunk]);
        const split = response.indexOf('\r\n\r\n');
        if (split === -1) {
          if (response.length > 64 * 1024) upstreamSocket.destroy();
          return;
        }
        const headText = response.subarray(0, split).toString('latin1');
        const status = Number(headText.split('\r\n')[0].split(' ')[1] ?? 0);
        const length = Number(/content-length:\s*(\d+)/i.exec(headText)?.[1] ?? NaN);
        if (!Number.isInteger(length)) return; // 正常 chrome 一定带 content-length，拿不到就继续攒
        const body = response.subarray(split + 4);
        if (body.length < length) return;
        upstreamSocket.off('data', onResponse);
        upstreamSocket.pause();
        const payload = status === 200 ? rewriteMeta(body.subarray(0, length)) : body.subarray(0, length);
        const head = status === 200
          ? pinClose(headText.replace(/content-length:\s*\d+/i, `content-length: ${payload.length}`))
          : pinClose(headText);
        client.write(`${head}\r\n\r\n`);
        client.write(payload);
        const rest = body.subarray(length);
        if (rest.length) client.write(rest);
        // 这条连接不能交还 keep-alive：代理只解析过一个请求头，之后是裸管道。
        client.end();
        settle();
      };
      upstreamSocket.write(forwarded);
      upstreamSocket.on('data', onResponse);
    };

    let buffered = Buffer.alloc(0);
    const onData = (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      const split = buffered.indexOf('\r\n\r\n');
      if (split === -1) {
        if (buffered.length > MAX_HEADER_BYTES) {
          client.off('data', onData);
          reject(431, 'request headers too large');
        }
        return;
      }
      client.off('data', onData);
      // 头收全立即撤掉头超时：否则它会在 10s 后触发 408，把已建立的 WebSocket 长连接一起拆掉。
      if (headTimer) {
        clearTimeout(headTimer);
        headTimer = null;
      }
      const lines = buffered.subarray(0, split).toString('latin1').split('\r\n');
      const [method, rawPath] = (lines[0] ?? '').split(' ');
      const headers = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      if (!method || !rawPath) return reject(400, 'bad request line');
      let pathname = '/';
      try {
        pathname = new URL(rawPath, `http://${host}`).pathname.replace(/\/$/, '') || '/';
      } catch {
        /* 交给 handle 统一拒绝 */
      }
      handle(method, rawPath, headers, buffered, (method === 'GET' || method === 'HEAD') && META_PATHS.has(pathname));
    };

    headTimer = setTimeout(() => {
      client.off('data', onData);
      reject(408, 'request headers timeout');
    }, HEAD_TIMEOUT_MS);
    headTimer.unref?.();
    client.on('data', onData);
    client.on('error', abort);
  });

  server.on('error', (error) => log(`proxy error: ${error.message}`));

  return {
    get connections() {
      return connections;
    },
    get targetPort() {
      return target;
    },
    /** 浏览器重启后会换内部端口，代理必须跟着改指向。 */
    setTarget(port) {
      target = port;
    },
    get listening() {
      return server.listening;
    },
    get port() {
      const address = server.address();
      return address && typeof address === 'object' ? address.port : listenPort;
    },
    listen() {
      return new Promise((resolve, rejectPromise) => {
        server.once('error', rejectPromise);
        server.listen(listenPort, host, () => {
          server.off('error', rejectPromise);
          resolve(this.port);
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
