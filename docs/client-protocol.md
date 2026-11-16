# 客户端接入协议（任何形态的客户端都走这一套）

> UI 外置是架构决策：主包只提供能力与协议，**不提供界面**。界面由客户端自己实现——
> 网页、移动 App、桌面壳、编辑器插件、`curl` 脚本，地位相同，协议层不做形态分支。

## 一、传输与安全边界

| 项 | 约定 |
|---|---|
| 传输 | HTTP/1.1，JSON 报文；帧用 `image/png` 或 `image/jpeg` |
| 默认监听 | **只绑回环**（`127.0.0.1`）。非回环来源一律 `403`，**即使 token 正确** |
| 远程接入 | 需显式放开监听 + 自备 TLS 反代。不要在公网裸奔（这是能给「完全操控浏览器」的入口） |
| 认证 | 除 `/health` 外全部要求 `Authorization: Bearer <token>`；token 来自 `daemon.status().token`（状态文件 0600） |
| 缓存 | 状态与截图响应都带 `cache-control: no-store`——客户端不要缓存 |

## 二、路由清单（10 条）

| 方法 | 路径 | 作用 | 认证 |
|---|---|---|---|
| `GET/HEAD` | `/api/v1/health` | 存活探针 → `{ ok: true }` | **免** |
| `GET/HEAD` | `/api/v1/state` | 守护状态 + 上下文清单 + `defaultCtx` + 视口 + 观测开关 | 要 |
| `POST` | `/api/v1/contexts` | 新建上下文 → `{ ctx }` | 要 |
| `DELETE` | `/api/v1/contexts/{ctx}` | 关闭上下文（cookie 一起丢） | 要 |
| `GET/HEAD` | `/api/v1/contexts/{ctx}/tabs` | 标签列表 → `{ tabs: [{id,url,title,active}] }` | 要 |
| `GET/HEAD` | `/api/v1/contexts/{ctx}/tabs/{tab}/screenshot` | **实时画面帧**（见 §三） | 要 |
| `POST` | `/api/v1/contexts/{ctx}/tabs/{tab}/input` | **输入转发**（见 §四） | 要 |
| `GET/HEAD` | `/api/v1/logs/{kind}?lines=N` | 观测日志（`kind` = `ops` / `console` / `network`） | 要 |
| `POST` | `/api/v1/logs/{kind}/clear` | 清空日志（`keep=N` 保留尾部 N 条） | 要 |
| `POST` | `/api/v1/mcp` | **MCP over HTTP**（`tools/call`），给想用工具语义的客户端 | 要 |

错误形状统一：`{ ok: false, error: { code, message, hint? } }`；HTTP 状态码 `400`（参数）/`401`（认证）/`403`（非回环）/`404`（路由或资源不存在）。

## 三、实时画面（帧长轮询）

```
GET /api/v1/contexts/{ctx}/tabs/{tab}/screenshot?since=<上次的 seq>
```

| 情况 | 响应 |
|---|---|
| 有新帧 | `200` + `image/png`（或 `image/jpeg`），响应头 `x-frame-seq` / `x-frame-w` / `x-frame-h` |
| 无新帧（画面没变） | `204 No Content` |

**`x-frame-seq` 是内容版本号，不是帧序号**：画面内容变化才递增，未变化时重复请求不会让它变大。所以客户端可以放心长轮询：

```js
let seq = 0;
async function poll() {
  const res = await fetch(`/api/v1/contexts/${ctx}/tabs/${tab}/screenshot?since=${seq}`, { headers: { authorization: `Bearer ${token}` } });
  if (res.status === 200) {
    seq = Number(res.headers.get('x-frame-seq'));
    const w = Number(res.headers.get('x-frame-w'));
    const h = Number(res.headers.get('x-frame-h'));
    const url = URL.createObjectURL(await res.blob());
    img.src = url;
    img.onload = () => URL.revokeObjectURL(url);
    // 用 w/h 换算点击坐标：客户端显示尺寸可能与服务端视口不同
  }
  setTimeout(poll, 0);           // 204 也要立刻再轮询（长轮询由服务端保持）
}
```

**坐标换算**：客户端把画面缩放显示时，必须按 `x-frame-w` / `x-frame-h` 反算真实坐标再发输入，否则点击会偏。

## 四、输入转发

```
POST /api/v1/contexts/{ctx}/tabs/{tab}/input
{ "kind": "down" | "up" | "move" | "wheel" | "text" | "key", ... }
```

| `kind` | 必填字段 | 说明 |
|---|---|---|
| `down` / `up` / `move` | `x`, `y`（可选 `button`） | 鼠标；坐标用服务端视口坐标系 |
| `wheel` | `x`, `y`, `deltaY`（可选 `deltaX`） | 滚轮 |
| `text` | `text` | 输入文本（走原生 setter + input 事件，受控组件也吃） |
| `key` | `key` | 单键（`Enter` / `Tab` / `Escape` / 方向键…） |

## 五、接入流程（推荐顺序）

```
1. GET /health                    → 确认服务活着
2. GET /state                     → 拿 token 校验结果、defaultCtx、视口
3. （需要新上下文时）POST /contexts → 拿 ctx
   （或直接用 state.defaultCtx）
4. GET .../tabs                   → 拿活动 tab
5. 循环：GET .../screenshot?since=N → 画到 canvas/img
         用户操作 → POST .../input
6. 需要看观测数据时：GET /logs/{kind}
```

## 六、断线与恢复（客户端必须处理）

| 现象 | 语义 | 客户端该做什么 |
|---|---|---|
| `401` | token 错/过期 | 提示用户重新填 token，不要无限重试 |
| `403` | 非回环来源 | 提示「必须走本机或反代」，**不要试图绕过** |
| `404` + `code: BROWSER_CONTEXT_UNKNOWN` | 上下文被回收（空闲 5 分钟自动回收） | 重新 `POST /contexts` 或回到 `state.defaultCtx`，**重新开始，不要复用旧 ctx** |
| 连接被拒 / 超时 | 守护没起或正在重启 | 指数退避重连（1s→2s→4s，上限 30s）；期间显示「浏览器服务离线」 |
| `204` 持续很久 | 画面没变化 | **正常**，继续轮询即可，不要当成故障 |

**帧 `seq` 断档不是错误**：`seq` 只是内容版本号，客户端不需要「补齐中间帧」，拿到新帧直接替换即可。

## 七、多客户端

- 同一守护可同时服务多个客户端；每个 MCP 客户端有**自己的默认 ctx**（`state.defaultCtx`），不带 `ctx` 的调用不会串到别人那里
- HTTP 面目前只有 token、没有会话标识 → **多个 HTTP 客户端共用一个默认 ctx**。需要隔离时显式传 `ctx`（各自 `POST /contexts`）
- **显式 ctx 可跨客户端操作**是特性不是 bug
- `ctxId` 是**进程内标签**，不能跨进程比较（两个独立进程都从 `c1` 开始）

## 八、最小客户端（约 40 行，纯原生）

```html
<!doctype html><meta charset="utf-8">
<img id="v" style="border:1px solid #ccc">
<script>
const base = 'http://127.0.0.1:9333';
const token = prompt('token');
const h = { authorization: `Bearer ${token}` };
let ctx, tab, seq = 0;

const img = document.getElementById('v');

async function boot() {
  const st = await (await fetch(`${base}/api/v1/state`, { headers: h })).json();
  ctx = st.defaultCtx ?? (await (await fetch(`${base}/api/v1/contexts`, { method: 'POST', headers: h })).json()).ctx;
  const tabs = await (await fetch(`${base}/api/v1/contexts/${ctx}/tabs`, { headers: h })).json();
  tab = (tabs.tabs.find((t) => t.active) ?? tabs.tabs[0])?.id;
  poll();
}

async function poll() {
  try {
    const res = await fetch(`${base}/api/v1/contexts/${ctx}/tabs/${tab}/screenshot?since=${seq}`, { headers: h });
    if (res.status === 200) {
      seq = Number(res.headers.get('x-frame-seq'));
      img.src = URL.createObjectURL(await res.blob());
    }
  } catch { /* 服务离线：稍后重试 */ }
  setTimeout(poll, 100);
}

img.addEventListener('click', (e) => {
  const r = img.getBoundingClientRect();
  // 换算到服务端视口坐标（这里假设 img 已按原始比例显示）
  const x = Math.round((e.clientX - r.left) * (img.naturalWidth / r.width));
  const y = Math.round((e.clientY - r.top) * (img.naturalHeight / r.height));
  fetch(`${base}/api/v1/contexts/${ctx}/tabs/${tab}/input`, {
    method: 'POST', headers: { ...h, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'down', x, y }),
  });
});

boot();
</script>
```

## 九、不做的事

- **不提供 `output.render`**：那是 DSH 工具行的展示层，属宿主专用。主包只回 JSON，UI 自己决定怎么画
- **不在主包里放 UI**：界面代码不进 npm 包（与 `docs/` 同理），客户端各自实现
- **不做形态分支**：不为「网页」和「手机」走不同路由；差异全部在客户端侧
