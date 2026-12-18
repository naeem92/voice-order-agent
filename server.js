import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AccessToken, RoomAgentDispatch, RoomConfiguration } from 'livekit-server-sdk';
import { openDb, listProducts, listOffers, saveOrder, listOrders, setOrderStatus, updateProduct, setOfferActive, ORDER_STATUSES } from './src/db.js';
import { priceOrder, validateCustomer, OrderError } from './src/orders.js';
import { RESTAURANT, PRICING } from './src/menu.js';

const root = (p) => fileURLToPath(new URL(p, import.meta.url));
// Only these files are served: no path from the request ever reaches the filesystem.
const STATIC = {
  '/': ['public/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['public/app.js', 'text/javascript'],
  '/style.css': ['public/style.css', 'text/css'],
  '/orders': ['public/orders.html', 'text/html; charset=utf-8'],
  '/orders.js': ['public/orders.js', 'text/javascript'],
  '/vendor/livekit-client.js': ['node_modules/livekit-client/dist/livekit-client.umd.js', 'text/javascript'],
};

const sameSecret = (a, b) => !!a && !!b && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 32_000) throw new OrderError('Request body too large');
  }
  try { return JSON.parse(body || '{}'); } catch { throw new OrderError('Invalid JSON'); }
}

export function createServer({ dbPath = process.env.DB_PATH ?? root('data/orders.db'), env = process.env } = {}) {
  const db = openDb(dbPath);
  const tokenHits = new Map(); // ip -> [count, windowStart]; shortcut: per-process memory, use a shared store if you run several server instances

  return http.createServer(async (req, res) => {
    const send = (status, data, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type, 'x-content-type-options': 'nosniff' });
      res.end(type === 'application/json' ? JSON.stringify(data) : data);
    };
    const { pathname } = new URL(req.url, 'http://x');
    try {
      if (req.method === 'GET' && STATIC[pathname]) {
        const [file, type] = STATIC[pathname];
        return send(200, await readFile(root(file)), type);
      }
      const quote = ({ items, fulfillment }) => priceOrder(listProducts(db), items, { fulfillment, offers: listOffers(db, { activeOnly: true }) });
      if (req.method === 'GET' && pathname === '/api/menu') {
        return send(200, { restaurant: RESTAURANT, pricing: PRICING, products: listProducts(db), offers: listOffers(db, { activeOnly: true }) });
      }
      if (req.method === 'POST' && pathname === '/api/quote') {
        return send(200, quote(await readJson(req)));
      }
      if (req.method === 'POST' && pathname === '/api/orders') {
        const body = await readJson(req);
        const priced = quote(body); // client totals are never trusted
        const customer = validateCustomer(body.customer, priced.fulfillment);
        const clientKey = body.clientKey ?? null;
        if (clientKey !== null && (typeof clientKey !== 'string' || clientKey.length > 100)) throw new OrderError('Invalid clientKey');
        const source = sameSecret(req.headers['x-agent-key'], env.AGENT_API_KEY) ? 'voice' : 'web';
        const order = saveOrder(db, { customer, quote: priced, source, clientKey });
        return send(order.duplicate ? 200 : 201, order);
      }
      if (pathname.startsWith('/api/admin/')) {
        if (!sameSecret(req.headers.authorization?.replace(/^Bearer /, ''), env.ADMIN_KEY)) return send(401, { error: 'Wrong or missing admin key' });
        if (req.method === 'GET' && pathname === '/api/admin/orders') return send(200, { orders: listOrders(db) });
        if (req.method === 'GET' && pathname === '/api/admin/menu') return send(200, { products: listProducts(db), offers: listOffers(db) });
        let m = pathname.match(/^\/api\/admin\/orders\/(\d+)\/status$/);
        if (req.method === 'POST' && m) {
          const { status } = await readJson(req);
          if (!ORDER_STATUSES.includes(status)) throw new OrderError(`Status must be one of: ${ORDER_STATUSES.join(', ')}`);
          return setOrderStatus(db, Number(m[1]), status) ? send(200, { ok: true }) : send(404, { error: 'Order not found' });
        }
        m = pathname.match(/^\/api\/admin\/products\/([\w-]+)$/);
        if (req.method === 'POST' && m) {
          const product = updateProduct(db, m[1], await readJson(req));
          return product ? send(200, product) : send(404, { error: 'Product not found' });
        }
        m = pathname.match(/^\/api\/admin\/offers\/([\w-]+)$/);
        if (req.method === 'POST' && m) {
          const { active } = await readJson(req);
          if (typeof active !== 'boolean') throw new OrderError('active must be true or false');
          return setOfferActive(db, m[1], active) ? send(200, { ok: true }) : send(404, { error: 'Offer not found' });
        }
        return send(404, { error: 'Not found' });
      }
      if (req.method === 'POST' && pathname === '/api/token') {
        if (!env.LIVEKIT_URL || !env.LIVEKIT_API_KEY || !env.LIVEKIT_API_SECRET) return send(503, { error: 'Voice ordering is not configured' });
        const ip = req.socket.remoteAddress;
        const now = Date.now();
        const [count, start] = tokenHits.get(ip) ?? [0, now];
        const fresh = now - start > 60_000;
        if (!fresh && count >= 10) return send(429, { error: 'Too many voice sessions, try again in a minute' });
        tokenHits.set(ip, fresh ? [1, now] : [count + 1, start]);

        const room = `order-${randomUUID()}`;
        const at = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, { identity: `customer-${randomUUID().slice(0, 8)}`, ttl: '30m' });
        at.addGrant({ room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true });
        at.roomConfig = new RoomConfiguration({ agents: [new RoomAgentDispatch({ agentName: env.LIVEKIT_AGENT_NAME ?? 'assistant-1a87' })] });
        return send(200, { serverUrl: env.LIVEKIT_URL, token: await at.toJwt() });
      }
      send(404, { error: 'Not found' });
    } catch (e) {
      if (e instanceof OrderError) return send(400, { error: e.message });
      console.error(e);
      send(500, { error: 'Server error' });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3000);
  createServer().listen(port, () => console.log(`Restaurant site on http://localhost:${port}`));
}
