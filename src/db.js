import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { SAMPLE_MENU, SAMPLE_OFFERS } from './menu.js';
import { OrderError } from './orders.js';

export const ORDER_STATUSES = ['pending', 'confirmed', 'preparing', 'completed', 'cancelled'];

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, name_ur TEXT, category TEXT, description TEXT,
      price INTEGER NOT NULL, available INTEGER NOT NULL DEFAULT 1,
      variations TEXT NOT NULL DEFAULT '[]', addons TEXT NOT NULL DEFAULT '[]', sort INTEGER
    );
    CREATE TABLE IF NOT EXISTS offers (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, title_ur TEXT, type TEXT NOT NULL CHECK (type IN ('percent','flat')),
      value INTEGER NOT NULL, min_subtotal INTEGER NOT NULL DEFAULT 0, fulfillment TEXT, active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      status TEXT NOT NULL DEFAULT 'pending', source TEXT NOT NULL,
      customer_name TEXT NOT NULL, phone TEXT NOT NULL, address TEXT NOT NULL, notes TEXT,
      items TEXT NOT NULL, subtotal INTEGER NOT NULL, delivery_fee INTEGER NOT NULL,
      tax INTEGER NOT NULL, total INTEGER NOT NULL
    );`);

  // Columns added after the first release; existing databases get them here.
  const addColumn = (table, col, def) => {
    if (db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) return false;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    return true;
  };
  if (addColumn('products', 'popular', 'INTEGER NOT NULL DEFAULT 0')) {
    const mark = db.prepare('UPDATE products SET popular = 1 WHERE id = ?');
    SAMPLE_MENU.filter((p) => p.popular).forEach((p) => mark.run(p.id));
  }
  addColumn('orders', 'fulfillment', "TEXT NOT NULL DEFAULT 'delivery'");
  addColumn('orders', 'discount', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('orders', 'offer', 'TEXT');
  addColumn('orders', 'client_key', 'TEXT');
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS orders_client_key ON orders(client_key);
    UPDATE orders SET status = 'pending' WHERE status = 'new';
    UPDATE orders SET status = 'preparing' WHERE status = 'out-for-delivery';
    UPDATE orders SET status = 'completed' WHERE status = 'delivered';`);

  if (db.prepare('SELECT COUNT(*) AS n FROM products').get().n === 0) {
    const insert = db.prepare('INSERT INTO products (id, name, name_ur, category, description, price, available, variations, addons, sort, popular) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    SAMPLE_MENU.forEach((p, i) => insert.run(p.id, p.name, p.nameUr, p.category, p.description, p.price,
      p.available ? 1 : 0, JSON.stringify(p.variations), JSON.stringify(p.addons), i, p.popular ? 1 : 0));
  }
  if (db.prepare('SELECT COUNT(*) AS n FROM offers').get().n === 0) {
    const insert = db.prepare('INSERT INTO offers VALUES (?,?,?,?,?,?,?,?)');
    SAMPLE_OFFERS.forEach((o) => insert.run(o.id, o.title, o.titleUr, o.type, o.value, o.minSubtotal, o.fulfillment, o.active ? 1 : 0));
  }
  return db;
}

export const listProducts = (db) => db.prepare('SELECT * FROM products ORDER BY sort').all().map((r) => ({
  id: r.id, name: r.name, nameUr: r.name_ur, category: r.category, description: r.description,
  price: r.price, available: r.available === 1, popular: r.popular === 1,
  variations: JSON.parse(r.variations), addons: JSON.parse(r.addons),
}));

export const listOffers = (db, { activeOnly = false } = {}) => db.prepare(`SELECT * FROM offers ${activeOnly ? 'WHERE active = 1' : ''} ORDER BY min_subtotal`).all().map((r) => ({
  id: r.id, title: r.title, titleUr: r.title_ur, type: r.type, value: r.value,
  minSubtotal: r.min_subtotal, fulfillment: r.fulfillment, active: r.active === 1,
}));

const rupees = (v, label) => {
  if (!Number.isInteger(v) || v < 0 || v > 1_000_000) throw new OrderError(`${label} must be a whole number of rupees`);
  return v;
};

/** Staff menu edits: availability, popular flag, and prices of the existing base/options/add-ons. Null if no such product. */
export function updateProduct(db, id, { available, popular, price, variationPrices = {}, addonPrices = {} }) {
  const p = listProducts(db).find((x) => x.id === id);
  if (!p) return null;
  const setPrices = (list, prices, label) => list.map((x) => (x.id in prices ? { ...x, price: rupees(prices[x.id], `${label} ${x.name}`) } : x));
  db.prepare('UPDATE products SET available = ?, popular = ?, price = ?, variations = ?, addons = ? WHERE id = ?').run(
    (available ?? p.available) ? 1 : 0, (popular ?? p.popular) ? 1 : 0, price === undefined ? p.price : rupees(price, 'Price'),
    JSON.stringify(setPrices(p.variations, variationPrices, 'Option')), JSON.stringify(setPrices(p.addons, addonPrices, 'Add-on')), id);
  return listProducts(db).find((x) => x.id === id);
}

export const setOfferActive = (db, id, active) => db.prepare('UPDATE offers SET active = ? WHERE id = ?').run(active ? 1 : 0, id).changes === 1;

const toOrder = (r) => ({
  id: r.id, orderNumber: `ORD-${String(r.id).padStart(5, '0')}`, createdAt: `${r.created_at.replace(' ', 'T')}Z`,
  status: r.status, source: r.source, fulfillment: r.fulfillment,
  customer: { name: r.customer_name, phone: r.phone, address: r.address, notes: r.notes },
  lines: JSON.parse(r.items), subtotal: r.subtotal, discount: r.discount, offer: r.offer && JSON.parse(r.offer),
  deliveryFee: r.delivery_fee, tax: r.tax, total: r.total,
});

/** Saves an order. The same clientKey always returns the first order instead of creating a duplicate. */
export function saveOrder(db, { customer, quote, source, clientKey = null }) {
  const existing = clientKey && db.prepare('SELECT * FROM orders WHERE client_key = ?').get(clientKey);
  if (existing) return { ...toOrder(existing), duplicate: true };
  // status set explicitly: databases from the first version have DEFAULT 'new' on this column
  const { lastInsertRowid } = db.prepare(`INSERT INTO orders
    (status, source, customer_name, phone, address, notes, items, subtotal, delivery_fee, tax, total, fulfillment, discount, offer, client_key)
    VALUES ('pending',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(source, customer.name, customer.phone, customer.address, customer.notes,
    JSON.stringify(quote.lines), quote.subtotal, quote.deliveryFee, quote.tax, quote.total, quote.fulfillment,
    quote.discount, quote.offer && JSON.stringify(quote.offer), clientKey);
  return toOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(lastInsertRowid));
}

// shortcut: latest 500 orders, searched in the browser; page on the server if volume grows past that.
export const listOrders = (db, limit = 500) => db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT ?').all(limit).map(toOrder);

/** Returns false when no order has that id. */
export const setOrderStatus = (db, id, status) => db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(status, id).changes === 1;
