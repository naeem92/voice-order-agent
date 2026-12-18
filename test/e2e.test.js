import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from '../server.js';
import { openDb, saveOrder } from '../src/db.js';
import { makeOrderTools, callApi, newOrderState, applyFormState, describeOrder, greeting, instructions, languageHint } from '../agent.js';

const dir = mkdtempSync(join(tmpdir(), 'voice-order-'));
const dbPath = join(dir, 'orders.db');
const env = { AGENT_API_KEY: 'test-agent-key', ADMIN_KEY: 'test-admin-key', LIVEKIT_URL: 'wss://example.livekit.cloud', LIVEKIT_API_KEY: 'APItest', LIVEKIT_API_SECRET: 'secret-that-is-long-enough-for-hs256-signing', LIVEKIT_AGENT_NAME: 'assistant-1a87' };
const admin = { authorization: 'Bearer test-admin-key' };
let server, base, api;

before(async () => {
  server = createServer({ dbPath, env });
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
  process.env.AGENT_API_KEY = env.AGENT_API_KEY;
  api = (p, b) => callApi(p, b, base);
});
after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const getJson = async (path, headers) => (await fetch(base + path, { headers })).json();
const dbRow = (id) => new DatabaseSync(dbPath).prepare('SELECT * FROM orders WHERE id = ?').get(id);

test('serves the site, dashboard, menu with offers, and the browser client', async () => {
  for (const p of ['/', '/app.js', '/style.css', '/vendor/livekit-client.js', '/orders', '/orders.js']) assert.equal((await fetch(base + p)).status, 200, p);
  assert.equal((await fetch(base + '/../package.json')).status, 404);
  const menu = await getJson('/api/menu');
  assert.equal(menu.products.length, 10);
  assert.equal(menu.products.find((p) => p.id === 'mango-lassi').available, false);
  assert.deepEqual(menu.products.filter((p) => p.popular).map((p) => p.id), ['chicken-biryani', 'chicken-karahi', 'zinger-burger']);
  assert.equal(menu.offers.length, 2);
  assert.equal(menu.restaurant.nameUr, 'دسترخوان کچن');
});

test('order API re-prices on the server, ignores client totals, and blocks duplicates', async () => {
  const body = { customer: { name: 'Web User', phone: '03001112222', address: 'Plot 1, DHA Phase 5, Lahore' }, items: [{ productId: 'seekh-kebab', quantity: 1 }], total: 1, clientKey: 'web-cart-1' };
  const first = await post('/api/orders', body);
  assert.equal(first.status, 201);
  const order = await first.json();
  assert.equal(order.total, 650 + 150 + 104);
  assert.equal(order.status, 'pending');
  const again = await post('/api/orders', body);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).id, order.id, 'same cart key returns the same order');

  const pickup = await (await post('/api/orders', { ...body, clientKey: 'web-cart-2', fulfillment: 'pickup', customer: { name: 'Walk In', phone: '03001112222' }, items: [{ productId: 'seekh-kebab', quantity: 2 }] })).json();
  assert.equal(pickup.fulfillment, 'pickup');
  assert.equal(pickup.discount, 100);
  assert.equal(pickup.deliveryFee, 0);

  assert.equal((await post('/api/orders', { customer: { name: 'X', phone: '1', address: '' }, items: [] })).status, 400);
  assert.equal((await post('/api/quote', { items: [{ productId: 'mango-lassi', quantity: 1 }] })).status, 400);
  assert.equal((await post('/api/orders', { ...body, clientKey: 'x'.repeat(101) })).status, 400);
});

test('token dispatches the named LiveKit agent', async () => {
  const { token, serverUrl } = await (await post('/api/token', {})).json();
  assert.equal(serverUrl, env.LIVEKIT_URL);
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  assert.equal(claims.roomConfig.agents[0].agentName, 'assistant-1a87');
  assert.match(claims.video.room, /^order-/);
  assert.equal(claims.video.canPublishData, true);
});

test('greeting asks Urdu or English; the menu is introduced in the chosen language', async () => {
  const menu = await getJson('/api/menu');
  assert.equal(greeting(menu), 'السلام علیکم! دسترخوان کچن میں خوش آمدید۔ آپ اردو میں بات کرنا پسند کریں گے یا انگریزی میں؟\nWould you like to continue in Urdu or English?');
  const prompt = instructions(menu);
  assert.match(prompt, /"chicken-biryani".*POPULAR/);
  assert.match(prompt, /mango-lassi.*SOLD OUT/);
  assert.match(prompt, /10% off orders of Rs 3,000/);

  const state = newOrderState();
  const tools = makeOrderTools(state, api, async () => {});
  assert.match(languageHint(state.language), /not chosen yet.*set_language/);
  const ur = await tools.set_language.execute({ language: 'urdu' }, {});
  assert.equal(state.language, 'urdu');
  assert.match(ur, /ONE short sentence.*Popular dishes: چکن بریانی, چکن کڑاہی, زنگر برگر\./);
  assert.match(ur, /Offer: تین ہزار روپے یا زیادہ کے آرڈر پر دس فیصد رعایت\.$/);
  assert.match(languageHint(state.language), /ONLY in Urdu/);
  const en = await tools.set_language.execute({ language: 'english' }, {});
  assert.match(en, /Popular dishes: Chicken Biryani, Chicken Karahi, Zinger Burger\. Offer: 10% off orders of Rs 3,000 or more\.$/);
  assert.match(languageHint(state.language), /ONLY in English/);
});

test('voice agent tools: search, edit, pickup, correct details, confirm, save once', async () => {
  const state = newOrderState();
  const published = [];
  const tools = makeOrderTools(state, api, async () => published.push(structuredClone({ ...state, queue: null })));
  const run = (name, args = {}) => tools[name].execute(args, {});
  const add = (product_id, quantity, variation_id = null, addon_ids = [], instructions = '') => run('add_to_cart', { product_id, quantity, variation_id, addon_ids, instructions });
  const upd = (line_number, changes) => run('update_cart_item', { line_number, quantity: null, variation_id: null, addon_ids: null, instructions: null, ...changes });

  assert.match(await run('search_menu', { query: 'biryani' }), /Chicken Biryani.*\n.*"half" Half Rs 450/);
  assert.match(await run('search_menu', { query: 'pizza' }), /No menu item matches/);
  assert.match(await add('chicken-biryani', 1), /Not done: Choose an option/);
  assert.match(await add('mango-lassi', 1), /not available/);
  assert.match(await add('chicken-biryani', 2, 'full', ['raita'], 'extra spicy'), /TOTAL Rs/);
  await add('naan', 4, 'garlic');
  await add('soft-drink', 2, 'cola');
  assert.match(await upd(1, { variation_id: 'half' }), /2 x Chicken Biryani \(Half\) \+ Raita \[instructions: extra spicy\] = Rs 1060/);
  assert.match(await run('remove_from_cart', { line_number: 3 }), /Done/);
  assert.match(await upd(2, { quantity: 6 }), /6 x Naan \(Garlic\) = Rs 540/);
  assert.match(await upd(9, { quantity: 1 }), /Not done: there is no line 9/);
  assert.equal(state.quote.subtotal, 1600);

  assert.match(await run('place_order', { customer_confirmed: true }), /Not done: Customer name/);
  // The bug from the live call: a misheard name must be correctable.
  assert.match(await run('set_customer_details', { name: 'NAA DIM', phone: '0300 123 4567', address: 'House 12, Model Town, Lahore', notes: null }), /Saved/);
  await run('set_customer_details', { name: 'Naeem', phone: null, address: null, notes: 'Less spicy' });
  assert.equal(state.customer.name, 'Naeem');
  assert.equal(state.customer.phone, '03001234567');

  await run('set_order_type', { type: 'pickup' });
  const summary = await run('view_order');
  assert.match(summary, /Rs 100 off pickup.*TOTAL Rs 1740/);
  assert.match(summary, /Order type: pickup. Customer: name "Naeem"/);

  assert.match(await run('place_order', { customer_confirmed: false }), /confirm first/);
  await run('set_customer_details', { name: null, phone: null, address: null, notes: 'Less spicy please' });
  assert.match(await run('place_order', { customer_confirmed: true }), /Not done: the order changed since you last read it/);
  await run('view_order');
  assert.match(await run('place_order', { customer_confirmed: true }), /Order placed. Order number ORD-\d{5}, total Rs 1740/);
  assert.match(await add('fries', 1, 'large'), /already placed/);
  assert.match(await run('place_order', { customer_confirmed: true }), /already placed/);
  assert.equal(published.at(-1).order.orderNumber, state.order.orderNumber);

  const row = dbRow(state.order.id);
  assert.equal(row.source, 'voice');
  assert.equal(row.status, 'pending');
  assert.equal(row.customer_name, 'Naeem');
  assert.equal(row.fulfillment, 'pickup');
  assert.equal(row.discount, 100);
  assert.equal(row.total, 1740);
  assert.equal(JSON.parse(row.items)[0].note, 'extra spicy');

  // Even if the tool lock were bypassed, the backend returns the same order for the same call.
  const replay = await api('/api/orders', { customer: state.customer, items: state.items, fulfillment: 'pickup', clientKey: state.clientKey });
  assert.equal(replay.id, state.order.id);
});

test('parallel tool calls do not lose cart changes (bug found in live test)', async () => {
  const state = newOrderState();
  const tools = makeOrderTools(state, api, async () => {});
  const add = (product_id, quantity, variation_id) => tools.add_to_cart.execute({ product_id, quantity, variation_id, addon_ids: [], instructions: '' }, {});
  await Promise.all([add('chicken-biryani', 1, 'full'), add('naan', 2, 'garlic'), add('seekh-kebab', 1, null),
    applyFormState(state, { customer: { name: 'Ali' } }, api), tools.remove_from_cart.execute({ line_number: 3 }, {})]);
  assert.deepEqual(state.items.map((i) => i.productId), ['chicken-biryani', 'naan']);
  assert.equal(state.quote.subtotal, 850 + 180);
  assert.match(await tools.view_order.execute({}, {}), /TOTAL Rs 1345.*name "Ali"/);
});

test('mis-heard Pakistani mobile numbers and Urdu-script names are flagged', async () => {
  const state = newOrderState();
  const tools = makeOrderTools(state, api, async () => {});
  assert.match(await tools.set_customer_details.execute({ name: 'Naeem', phone: '030012345678', address: null, notes: null }, {}), /WARNING: Pakistani mobile numbers have 11 digits but "030012345678" has 12/);
  assert.doesNotMatch(await tools.set_customer_details.execute({ name: null, phone: '0300 1234567', address: null, notes: null }, {}), /WARNING/);
  assert.match(await tools.set_customer_details.execute({ name: 'نعیم', phone: null, address: 'جوہر ٹاؤن', notes: null }, {}), /Not saved yet: transliterate the name and address into English letters YOURSELF/);
  assert.equal(state.customer.name, 'Naeem');
});

test('form-to-voice: cart and details typed on the website reach the agent', async () => {
  const state = newOrderState();
  await applyFormState(state, { items: [{ productId: 'seekh-kebab', quantity: 2, note: 'well done' }], fulfillment: 'delivery', customer: { name: 'Ali', phone: '03001234567', address: 'House 1, Street 2, F-8' } }, api);
  assert.equal(state.quote.subtotal, 1300);
  assert.match(describeOrder(state), /2 x Seekh Kebab \(4 pcs\) \[instructions: well done\].*name "Ali"/);
  await applyFormState(state, { items: [{ productId: 'nope', quantity: 1 }] }, api);
  assert.match(describeOrder(state), /Cart has a problem: Unknown product/);
  await applyFormState(state, { items: [{ productId: 'seekh-kebab', quantity: 1 }], customer: { notes: 'call on arrival' } }, api);
  const tools = makeOrderTools(state, api, async () => {});
  assert.match(await tools.place_order.execute({ customer_confirmed: true }, {}), /changed since you last read it/, 'a form edit must be read back');
  assert.match(await tools.view_order.execute({}, {}), /notes "call on arrival"/);
  assert.match(await tools.place_order.execute({ customer_confirmed: true }, {}), /Order placed/);
  assert.equal(dbRow(state.order.id).notes, 'call on arrival');
  await applyFormState(state, { items: [] }, api); // ignored once placed
  assert.equal(state.items.length, 1);
});

test('menu, price and offer changes from the dashboard reach the site and the agent', async () => {
  const tools = makeOrderTools(newOrderState(), api, async () => {});
  assert.equal((await post('/api/admin/products/seekh-kebab', { price: 700 })).status, 401);
  assert.equal((await post('/api/admin/products/seekh-kebab', { price: -5 }, admin)).status, 400);
  assert.equal((await post('/api/admin/products/nope', { price: 5 }, admin)).status, 404);

  assert.equal((await post('/api/admin/products/seekh-kebab', { price: 700, addonPrices: { 'mint-chutney': 60 } }, admin)).status, 200);
  assert.equal((await getJson('/api/menu')).products.find((p) => p.id === 'seekh-kebab').price, 700);
  assert.match(await tools.search_menu.execute({ query: 'kebab' }, {}), /Price Rs 700\n.*\+Rs 60/);
  assert.equal((await (await post('/api/quote', { items: [{ productId: 'seekh-kebab', quantity: 1, addonIds: ['mint-chutney'] }] })).json()).subtotal, 760);

  await post('/api/admin/products/chicken-biryani', { available: false, variationPrices: { full: 900 } }, admin);
  assert.match(await tools.add_to_cart.execute({ product_id: 'chicken-biryani', quantity: 1, variation_id: 'full', addon_ids: [], instructions: '' }, {}), /not available/);
  await post('/api/admin/products/chicken-biryani', { available: true }, admin);
  assert.match(await tools.add_to_cart.execute({ product_id: 'chicken-biryani', quantity: 1, variation_id: 'full', addon_ids: [], instructions: '' }, {}), /= Rs 900/);

  assert.equal((await post('/api/admin/offers/pickup-100', { active: false }, admin)).status, 200);
  assert.equal((await getJson('/api/menu')).offers.length, 1);
  assert.equal((await (await post('/api/quote', { items: [{ productId: 'seekh-kebab', quantity: 2 }], fulfillment: 'pickup' })).json()).discount, 0);
  assert.equal((await post('/api/admin/offers/pickup-100', { active: 'yes' }, admin)).status, 400);
  await post('/api/admin/offers/pickup-100', { active: true }, admin);
  const all = await getJson('/api/admin/menu', admin);
  assert.equal(all.offers.length, 2);
});

test('orders dashboard API: admin key, newest first, statuses', async () => {
  assert.equal((await fetch(base + '/api/admin/orders')).status, 401);
  assert.equal((await fetch(base + '/api/admin/orders', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await post('/api/admin/orders/1/status', { status: 'completed' })).status, 401);

  const { orders } = await getJson('/api/admin/orders', admin);
  assert.ok(orders.length >= 4);
  assert.ok(orders[0].id > orders[1].id, 'newest first');
  assert.ok(!Number.isNaN(Date.parse(orders[0].createdAt)));
  assert.equal(orders[0].status, 'pending');

  for (const status of ['confirmed', 'preparing', 'completed', 'cancelled']) {
    assert.equal((await post(`/api/admin/orders/${orders[0].id}/status`, { status }, admin)).status, 200);
  }
  assert.equal((await post(`/api/admin/orders/${orders[0].id}/status`, { status: 'eaten' }, admin)).status, 400);
  assert.equal((await post('/api/admin/orders/99999/status', { status: 'pending' }, admin)).status, 404);
  assert.equal((await getJson('/api/admin/orders', admin)).orders[0].status, 'cancelled');
});

test('old databases are migrated: statuses renamed, new columns added', () => {
  const old = join(dir, 'old.db');
  const db = new DatabaseSync(old);
  db.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT (datetime('now')), status TEXT NOT NULL DEFAULT 'new', source TEXT NOT NULL,
    customer_name TEXT NOT NULL, phone TEXT NOT NULL, address TEXT NOT NULL, notes TEXT, items TEXT NOT NULL, subtotal INTEGER NOT NULL, delivery_fee INTEGER NOT NULL, tax INTEGER NOT NULL, total INTEGER NOT NULL);
    INSERT INTO orders (source, customer_name, phone, address, items, subtotal, delivery_fee, tax, total) VALUES ('voice','A','03001234567','House 1','[]',1,0,0,1);
    INSERT INTO orders (status, source, customer_name, phone, address, items, subtotal, delivery_fee, tax, total) VALUES ('delivered','web','B','03001234567','House 2','[]',1,0,0,1);`);
  db.close();
  const s = createServer({ dbPath: old, env }); // opening runs the migration
  s.close();
  const rows = new DatabaseSync(old).prepare('SELECT status, fulfillment, discount FROM orders ORDER BY id').all();
  assert.deepEqual(rows.map((r) => r.status), ['pending', 'completed']);
  // New orders in an old database must not pick up its old DEFAULT 'new' (bug seen on the dashboard).
  const saved = saveOrder(openDb(old), { customer: { name: 'C', phone: '03001234567', address: 'House 3', notes: '' }, quote: { lines: [], subtotal: 1, deliveryFee: 0, tax: 0, total: 1, fulfillment: 'delivery', discount: 0, offer: null }, source: 'web' });
  assert.equal(saved.status, 'pending');
  assert.equal(rows[0].fulfillment, 'delivery');
  assert.equal(rows[0].discount, 0);
});
