// The one place totals are calculated. The server, the website and the voice agent all use it.
import { PRICING } from './menu.js';

export class OrderError extends Error {}
const fail = (msg) => { throw new OrderError(msg); };
export const FULFILLMENT = ['delivery', 'pickup'];

/** The best active offer for this subtotal and fulfillment, as { offer, amount }, or null. */
export function bestOffer(offers, subtotal, fulfillment) {
  return offers
    .filter((o) => o.active && subtotal >= o.minSubtotal && (!o.fulfillment || o.fulfillment === fulfillment))
    .map((o) => ({ offer: o, amount: Math.min(subtotal, o.type === 'percent' ? Math.round((subtotal * o.value) / 100) : o.value) }))
    .sort((a, b) => b.amount - a.amount)[0] ?? null;
}

/**
 * items: [{ productId, quantity, variationId?, addonIds?, note? }] -> priced lines and totals.
 * Delivery is free from `freeDeliveryFrom` (before discount); tax is on the discounted subtotal.
 */
export function priceOrder(products, items, { fulfillment = 'delivery', offers = [] } = {}, pricing = PRICING) {
  if (!FULFILLMENT.includes(fulfillment)) fail('Choose delivery or pickup');
  if (!Array.isArray(items) || items.length === 0) fail('The cart is empty');
  if (items.length > 30) fail('Too many lines in one order');
  const byId = new Map(products.map((p) => [p.id, p]));

  const lines = items.map((it) => {
    const p = byId.get(it?.productId) ?? fail(`Unknown product "${it?.productId}"`);
    if (!p.available) fail(`${p.name} is not available right now`);
    const quantity = it.quantity;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) fail(`Quantity for ${p.name} must be a whole number from 1 to 50`);

    let unitPrice = p.price;
    let variation = null;
    if (p.variations.length) {
      variation = p.variations.find((v) => v.id === it.variationId)
        ?? fail(`Choose an option for ${p.name}: ${p.variations.map((v) => `${v.name} (${v.id})`).join(', ')}`);
      unitPrice = variation.price;
    } else if (it.variationId) fail(`${p.name} has no options`);

    const addonIds = it.addonIds ?? [];
    if (!Array.isArray(addonIds)) fail('addonIds must be a list');
    const addons = [...new Set(addonIds)].map((id) => p.addons.find((a) => a.id === id) ?? fail(`${p.name} has no add-on "${id}"`));
    unitPrice += addons.reduce((sum, a) => sum + a.price, 0);

    const note = typeof it.note === 'string' ? it.note.trim() : '';
    if (note.length > 120) fail(`Instructions for ${p.name} are too long`);

    return {
      productId: p.id, name: p.name, nameUr: p.nameUr,
      variationId: variation?.id ?? null, variation: variation?.name ?? null,
      addonIds: addons.map((a) => a.id), addons: addons.map((a) => a.name), note,
      quantity, unitPrice, lineTotal: unitPrice * quantity,
    };
  });

  const subtotal = lines.reduce((sum, l) => sum + l.lineTotal, 0);
  const best = bestOffer(offers, subtotal, fulfillment);
  const discount = best?.amount ?? 0;
  const deliveryFee = fulfillment === 'pickup' || subtotal >= pricing.freeDeliveryFrom ? 0 : pricing.deliveryFee;
  const tax = Math.round((subtotal - discount) * pricing.taxRate);
  return {
    lines, fulfillment, subtotal, discount, offer: best ? { id: best.offer.id, title: best.offer.title } : null,
    deliveryFee, tax, total: subtotal - discount + deliveryFee + tax, currency: 'PKR',
  };
}

/** Returns a cleaned copy of the customer details, or throws OrderError naming what is wrong. */
export function validateCustomer(c, fulfillment = 'delivery') {
  if (!c || typeof c !== 'object') fail('Customer details are missing');
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const name = str(c.name);
  const phone = str(c.phone).replace(/[\s()-]/g, '');
  const address = str(c.address);
  const notes = str(c.notes);
  if (name.length < 2 || name.length > 80) fail('Customer name is missing or too long');
  if (!/^\+?\d{10,15}$/.test(phone)) fail('Phone number must have 10 to 15 digits, for example 03001234567');
  if (fulfillment === 'delivery' && (address.length < 5 || address.length > 300)) fail('Delivery address is missing or too long');
  if (address.length > 300) fail('Address is too long');
  if (notes.length > 300) fail('Order notes are too long');
  return { name, phone, address, notes };
}
