/**
 * 订单测试应用（验收 fixture）。
 *
 * 用途：为 runner 提供可重置、规则明确的目标系统，覆盖真实 API 与真实浏览器流程。
 * 结构：内存状态 + 重置接口；不依赖数据库，测试结束即丢弃。
 *
 * 预置缺陷（不得被测试读取）：见同目录 acceptance-answer.json。
 * 该文件只给验收人看，runner 与模型均不读取；测试必须靠需求材料发现缺陷。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

export interface OrderAppOptions {
  port: number;
  host?: string;
  /** 验证码校验：默认校验固定码 246810，模拟「需要人工读取短信」。 */
  captchaCode?: string;
  /** 库存阈值：需求规定库存不足必须拒单；应用在该值上存在预置缺陷。 */
  stock?: number;
}

interface Product {
  sku: string;
  name: string;
  price: number;
  stock: number;
}

interface Order {
  id: string;
  sku: string;
  quantity: number;
  total: number;
  status: string;
  idempotencyKey: string;
  createdAt: string;
}

interface Session {
  token: string;
  username: string;
  role: string;
}

export interface OrderAppHandle {
  url: string;
  port: number;
  reset(): void;
  state(): { products: Product[]; orders: Order[] };
  close(): Promise<void>;
}

const USERS = [
  { username: "buyer", password: "buyer-pass", role: "user" },
  { username: "admin", password: "admin-pass", role: "admin" },
];

const DEFAULT_PRODUCTS: Product[] = [
  { sku: "SKU-RICH", name: "库存充足商品", price: 100, stock: 50 },
  { sku: "SKU-LOW", name: "低库存商品", price: 250, stock: 2 },
  { sku: "SKU-NONE", name: "零库存商品", price: 80, stock: 0 },
];

const APP_VERSION = "1.4.0-order-app";

export async function startOrderApp(options: OrderAppOptions): Promise<OrderAppHandle> {
  let products: Product[] = structuredClone(DEFAULT_PRODUCTS);
  let orders: Order[] = [];
  const sessions = new Map<string, Session>();
  const pendingCaptcha = new Map<string, string>();
  const captchaCode = options.captchaCode ?? "246810";

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      send(res, 500, { code: "SERVER_ERROR", message: error instanceof Error ? error.message : "internal" });
    });
  });

  function send(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(payload),
      "Cache-Control": "no-store",
    });
    res.end(payload);
  }

  function sendHtml(res: ServerResponse, html: string): void {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": Buffer.byteLength(html),
      "Cache-Control": "no-store",
    });
    res.end(html);
  }

  async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 512 * 1024) throw new Error("请求体过大");
      chunks.push(Buffer.from(chunk));
    }
    if (!chunks.length) return {};
    const text = Buffer.concat(chunks).toString("utf8");
    if ((req.headers["content-type"] ?? "").includes("application/x-www-form-urlencoded")) {
      return Object.fromEntries(new URLSearchParams(text));
    }
    return JSON.parse(text) as Record<string, unknown>;
  }

  function cookieToken(req: IncomingMessage): string {
    const raw = String(req.headers.cookie ?? "");
    const match = raw.match(/(?:^|;\s*)order_token=([^;]+)/);
    return match?.[1] ?? "";
  }

  function sessionFor(req: IncomingMessage): Session | null {
    const header = req.headers.authorization ?? "";
    const token = header.replace(/^Bearer\s+/i, "") || cookieToken(req);
    return sessions.get(token) ?? null;
  }

  function renderLogin(): string {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>订单应用 · 登录</title></head>
<body>
<main>
  <h1>订单应用</h1>
  <form id="login-form" method="post" action="/login">
    <label for="username">用户名</label>
    <input id="username" name="username" data-testid="username" autocomplete="username">
    <label for="password">密码</label>
    <input id="password" name="password" type="password" data-testid="password" autocomplete="current-password">
    <button type="submit" data-testid="login-submit">登录</button>
  </form>
  <p id="login-error" data-testid="login-error" hidden></p>
  <script>
    const form = document.getElementById('login-form');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const body = new URLSearchParams(new FormData(form));
      const response = await fetch('/login', {method:'POST', body, headers:{'content-type':'application/x-www-form-urlencoded'}});
      const data = await response.json();
      if (data.code === 'OK') { localStorage.setItem('token', data.token); location.href = '/orders'; }
      else { const el = document.getElementById('login-error'); el.hidden = false; el.textContent = data.message; }
    });
  </script>
</main>
</body></html>`;
  }

  function renderOrders(token: string): string {
    const session = sessions.get(token);
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>订单应用 · 下单</title>
<style>
 body{font-family:-apple-system,sans-serif;margin:0;padding:24px;color:#14161a}
 #result{min-height:22px}
 .card{max-width:520px;border:1px solid #e3e6ec;border-radius:12px;padding:20px}
 label{display:block;margin:12px 0 4px;font-size:13px;color:#4b5563}
 input,select{width:100%;padding:9px 10px;border:1px solid #d5d9e2;border-radius:8px;font-size:14px}
 button{margin-top:16px;padding:10px 16px;border:0;border-radius:8px;background:#1f6feb;color:#fff;font-size:14px}
 #result{margin-top:16px;font-size:14px}
</style></head>
<body>
<main class="card">
  <h1>下单</h1>
  <p>当前用户：<span data-testid="current-user">${session?.username ?? "unknown"}</span> · 版本 ${APP_VERSION}</p>
  <form id="order-form">
    <label for="sku">商品</label>
    <select id="sku" name="sku" data-testid="sku" aria-label="商品">
      ${products.map((product) => `<option value="${product.sku}" data-stock="${product.stock}">${product.sku} · ${product.name} · 库存 ${product.stock}</option>`).join("")}
    </select>
    <label for="quantity">数量</label>
    <input id="quantity" name="quantity" type="number" min="1" value="1" data-testid="quantity">
    <label for="captcha">短信验证码</label>
    <input id="captcha" name="captcha" data-testid="captcha" placeholder="查看短信后填写">
    <button type="button" id="send-captcha" data-testid="send-captcha">发送验证码</button>
    <button type="submit" id="submit-order" data-testid="submit-order">提交订单</button>
  </form>
  <div id="result" data-testid="result" role="status"></div>
  <script>
    const token = localStorage.getItem('token') || ${JSON.stringify(token)};
    const result = document.getElementById('result');
    document.getElementById('send-captcha').addEventListener('click', async () => {
      const response = await fetch('/api/captcha/send', {method:'POST', headers:{'content-type':'application/json', authorization:'Bearer '+token}, body:'{}'});
      const data = await response.json();
      result.textContent = '验证码已发送：' + (data.hint || '');
      result.dataset.code = data.code || '';
    });
    document.getElementById('order-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = new FormData(event.target);
      const body = {sku: form.get('sku'), quantity: Number(form.get('quantity')), captcha: form.get('captcha')};
      const response = await fetch('/api/orders', {method:'POST', headers:{'content-type':'application/json', authorization:'Bearer '+token}, body: JSON.stringify(body)});
      const data = await response.json();
      result.dataset.code = data.code || '';
      result.dataset.orderId = data.data?.id || '';
      result.textContent = data.code === 'OK'
        ? '下单成功，订单号 ' + data.data.id + '，金额 ' + data.data.total
        : '下单失败：' + (data.message || data.code);
    });
  </script>
</main>
</body></html>`;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (path === "/healthz") return send(res, 200, { ok: true, version: APP_VERSION });
    if (path === "/" || path === "/login") {
      if (method === "POST" && path === "/login") {
        const body = await readBody(req);
        const user = USERS.find((item) => item.username === body.username && item.password === body.password);
        if (!user) return send(res, 200, { code: "LOGIN_FAILED", message: "用户名或密码错误" });
        const token = randomUUID();
        sessions.set(token, { token, username: user.username, role: user.role });
        // 浏览器流程依赖会话 Cookie：页面导航不带 Authorization 头，只有 localStorage 无法进入 /orders。
        res.setHeader("Set-Cookie", `order_token=${token}; Path=/; HttpOnly; SameSite=Lax`);
        return send(res, 200, { code: "OK", token });
      }
      return sendHtml(res, renderLogin());
    }
    if (path === "/orders") {
      const bearer =
        url.searchParams.get("token") ?? ((req.headers.authorization ?? "").replace(/^Bearer\s+/i, "") || cookieToken(req));
      if (!bearer || !sessions.has(bearer)) {
        res.writeHead(302, { Location: "/login" });
        res.end();
        return;
      }
      return sendHtml(res, renderOrders(bearer));
    }
    if (path === "/__test/lose-response" && method === "POST") {
      // 故障注入：服务端完成建单后不返回响应，直接断开连接。
      // 用于验证 runner 在「写入可能已生效但结果未知」时的对账与恢复（F02）。
      const session = sessionFor(req);
      if (!session) return send(res, 401, { code: "UNAUTHORIZED", message: "请先登录" });
      const body = await readBody(req);
      const product = products.find((item) => item.sku === String(body.sku ?? ""));
      if (!product) return send(res, 404, { code: "PRODUCT_NOT_FOUND", message: "商品不存在" });
      const quantity = Number(body.quantity ?? 1);
      const order: Order = {
        id: `ORD-${randomUUID().slice(0, 8)}`,
        sku: product.sku,
        quantity,
        total: product.price * quantity,
        status: "created",
        idempotencyKey: String(req.headers["idempotency-key"] ?? ""),
        createdAt: new Date().toISOString(),
      };
      orders.push(order);
      req.socket.destroy();
      return;
    }
    if (path === "/__test/reset" && method === "POST") {
      products = structuredClone(DEFAULT_PRODUCTS);
      orders = [];
      sessions.clear();
      pendingCaptcha.clear();
      return send(res, 200, { code: "OK", version: APP_VERSION });
    }
    if (path === "/__test/state" && method === "GET") {
      return send(res, 200, { version: APP_VERSION, products, orders });
    }

    if (path === "/api/products" && method === "GET") {
      return send(res, 200, {
        code: "OK",
        data: products.map((product) => ({ ...product })),
      });
    }
    if (path.startsWith("/api/products/") && method === "GET") {
      const product = products.find(item => path === "/api/products/" + encodeURIComponent(item.sku));
      if (!product) return send(res, 404, { code: "PRODUCT_NOT_FOUND" });
      return send(res, 200, { code: "OK", data: { ...product } });
    }
    if (path === "/api/captcha/send" && method === "POST") {
      const session = sessionFor(req);
      if (!session) return send(res, 401, { code: "UNAUTHORIZED", message: "请先登录" });
      const requestId = randomUUID();
      pendingCaptcha.set(requestId, captchaCode);
      // 「短信」通过响应里的 hint 交给人工读取，模拟真实短信通道。
      return send(res, 200, { code: "OK", data: { requestId }, hint: `${captchaCode}（模拟短信）` });
    }

    if (path === "/api/orders" && method === "POST") {
      const session = sessionFor(req);
      if (!session) return send(res, 401, { code: "UNAUTHORIZED", message: "请先登录" });
      const body = await readBody(req);
      const sku = String(body.sku ?? "");
      const quantity = Number(body.quantity ?? 0);
      const product = products.find((item) => item.sku === sku);
      if (!product) return send(res, 404, { code: "PRODUCT_NOT_FOUND", message: "商品不存在" });
      if (!Number.isInteger(quantity) || quantity <= 0) {
        return send(res, 400, { code: "INVALID_QUANTITY", message: "数量必须是正整数" });
      }
      const captcha = String(body.captcha ?? "");
      if (![...pendingCaptcha.values()].includes(captcha)) {
        return send(res, 400, { code: "CAPTCHA_REQUIRED", message: "短信验证码无效" });
      }
      const idempotencyKey = String(req.headers["idempotency-key"] ?? "");
      if (idempotencyKey) {
        const existing = orders.find((order) => order.idempotencyKey === idempotencyKey);
        if (existing) return send(res, 200, { code: "OK", data: existing, replayed: true });
      }
      // 预置缺陷（验收答案见 acceptance-answer.json）：
      // 「库存 > 0 但不足以满足下单数量」时，接口仍然返回 200 OK 并创建订单。
      // 需求 R-STOCK-PARTIAL 要求返回 409 INSUFFICIENT_STOCK 且不得创建订单。
      // 缺陷不改动库存：否则同进程内其它用例的前置数据会被污染（那不是被测行为）。
      // 正常对照：SKU-NONE（库存 0）走下面的通用校验并正确拒绝。
      if (product.stock > 0 && quantity > product.stock) {
        const order: Order = {
          id: `ORD-${randomUUID().slice(0, 8)}`,
          sku,
          quantity,
          total: product.price * quantity,
          status: "created",
          idempotencyKey,
          createdAt: new Date().toISOString(),
        };
        orders.push(order);
        return send(res, 200, { code: "OK", data: order });
      }
      if (product.stock < quantity) {
        return send(res, 409, { code: "INSUFFICIENT_STOCK", message: "库存不足" });
      }
      product.stock -= quantity;
      const order: Order = {
        id: `ORD-${randomUUID().slice(0, 8)}`,
        sku,
        quantity,
        total: product.price * quantity,
        status: "created",
        idempotencyKey,
        createdAt: new Date().toISOString(),
      };
      orders.push(order);
      return send(res, 200, { code: "OK", data: order });
    }

    if (path === "/api/orders" && method === "GET") {
      // 对账用：按 Idempotency-Key 查询已创建订单（无需知道订单号）。
      const session = sessionFor(req);
      if (!session) return send(res, 401, { code: "UNAUTHORIZED", message: "请先登录" });
      const key = url.searchParams.get("key") ?? "";
      const matched = orders.filter((order) => key && order.idempotencyKey === key);
      return send(res, 200, { code: "OK", data: matched });
    }
    if (path.startsWith("/api/orders/")) {
      const session = sessionFor(req);
      if (!session) return send(res, 401, { code: "UNAUTHORIZED", message: "请先登录" });
      const orderId = path.slice("/api/orders/".length);
      if (method === "GET") {
        const order = orders.find((item) => item.id === orderId);
        return order ? send(res, 200, { code: "OK", data: order }) : send(res, 404, { code: "ORDER_NOT_FOUND", message: "订单不存在" });
      }
      if (method === "DELETE") {
        if (session.role !== "admin") return send(res, 403, { code: "FORBIDDEN", message: "仅管理员可删除订单" });
        const before = orders.length;
        orders = orders.filter((item) => item.id !== orderId);
        return before === orders.length
          ? send(res, 404, { code: "ORDER_NOT_FOUND", message: "订单不存在" })
          : send(res, 200, { code: "OK" });
      }
    }

    return send(res, 404, { code: "NOT_FOUND", message: "路径不存在" });
  }

  await new Promise<void>((yes, no) => {
    server.once("error", no);
    server.listen(options.port, options.host ?? "127.0.0.1", () => {
      server.off("error", no);
      yes();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法确定订单应用端口");
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    reset: () => {
      products = structuredClone(DEFAULT_PRODUCTS);
      orders = [];
      sessions.clear();
      pendingCaptcha.clear();
    },
    state: () => ({ products: structuredClone(products), orders: structuredClone(orders) }),
    close: () =>
      new Promise<void>((yes) => {
        server.closeAllConnections();
        server.close(() => yes());
      }),
  };
}

const modulePath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === modulePath) {
  const port = Number(process.env.ORDER_APP_PORT ?? 4519);
  void startOrderApp({ port }).then((app) => {
    console.info(`订单测试应用：${app.url}（版本 ${APP_VERSION}）`);
    const shutdown = () => void app.close().then(() => process.exit(0));
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

export { APP_VERSION, DEFAULT_PRODUCTS, USERS };
export const fixtureDir = dirname(modulePath);
export async function readAcceptanceAnswer(): Promise<unknown> {
  // 只有验收脚本读取；runner 与模型都不调用本函数。
  return JSON.parse(await readFile(resolve(fixtureDir, "acceptance-answer.json"), "utf8"));
}
