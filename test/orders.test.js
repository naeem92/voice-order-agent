import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priceOrder, validateCustomer, OrderError } from '../src/orders.js';
import { SAMPLE_MENU, SAMPLE_OFFERS } from '../src/menu.js';

const price = (items) => priceOrder(SAMPLE_MENU, items);

test('prices variations, add-ons, quantity, delivery and tax', () => {
  const q = price([{ productId: 'chicken-biryani', quantity: 2, variationId: 'full', addonIds: ['raita', 'raita', 'salad'] }]);
  assert.equal(q.lines[0].unitPrice, 850 + 80 + 60); // duplicate add-on counted once
  assert.equal(q.subtotal, 1980);
  assert.equal(q.deliveryFee, 150);
  assert.equal(q.tax, Math.round(1980 * 0.16));
  assert.equal(q.total, 1980 + 150 + 317);
});

test('free delivery from Rs 2500', () => {
  const q = price([{ productId: 'chicken-karahi', quantity: 1, variationId: 'full' }, { productId: 'naan', quantity: 10, variationId: 'roghni' }]);
  assert.equal(q.subtotal, 2700);
  assert.equal(q.deliveryFee, 0);
});

test('rejects bad orders with a clear reason', () => {
  const bad = [
    [[], /empty/],
    [[{ productId: 'pizza', quantity: 1 }], /Unknown product/],
    [[{ productId: 'mango-lassi', quantity: 1 }], /not available/],
    [[{ productId: 'chicken-biryani', quantity: 1 }], /Choose an option.*Half/],
    [[{ productId: 'seekh-kebab', quantity: 1, variationId: 'large' }], /no options/],
    [[{ productId: 'seekh-kebab', quantity: 0 }], /Quantity/],
    [[{ productId: 'seekh-kebab', quantity: 1.5 }], /Quantity/],
    [[{ productId: 'seekh-kebab', quantity: 1, addonIds: ['cheese'] }], /no add-on/],
  ];
  for (const [items, msg] of bad) assert.throws(() => price(items), (e) => e instanceof OrderError && msg.test(e.message));
});

test('validates and cleans customer details', () => {
  assert.deepEqual(validateCustomer({ name: ' Ali ', phone: '0300-123 4567', address: 'House 5, Street 2, G-9 Islamabad' }),
    { name: 'Ali', phone: '03001234567', address: 'House 5, Street 2, G-9 Islamabad', notes: '' });
  assert.throws(() => validateCustomer({ name: 'Ali', phone: '123', address: 'House 5, G-9' }), /Phone/);
  assert.throws(() => validateCustomer({ name: '', phone: '03001234567', address: 'House 5, G-9' }), /name/);
  assert.throws(() => validateCustomer({ name: 'Ali', phone: '03001234567', address: '' }), /address/);
});

const withOffers = (items, fulfillment = 'delivery') => priceOrder(SAMPLE_MENU, items, { fulfillment, offers: SAMPLE_OFFERS });

test('best offer applies: 10% from Rs 3000, tax on discounted subtotal', () => {
  const q = withOffers([{ productId: 'chicken-karahi', quantity: 1, variationId: 'full' }, { productId: 'naan', quantity: 10, variationId: 'garlic' }]);
  assert.equal(q.subtotal, 3000);
  assert.equal(q.discount, 300);
  assert.equal(q.offer.id, 'big-order-10');
  assert.equal(q.deliveryFee, 0);
  assert.equal(q.tax, Math.round(2700 * 0.16));
  assert.equal(q.total, 2700 + 432);
});

test('pickup: no delivery fee, pickup-only offer, and the bigger offer wins', () => {
  const small = withOffers([{ productId: 'seekh-kebab', quantity: 2 }], 'pickup');
  assert.equal(small.deliveryFee, 0);
  assert.equal(small.discount, 100);
  assert.equal(small.total, 1300 - 100 + Math.round(1200 * 0.16));
  assert.equal(withOffers([{ productId: 'seekh-kebab', quantity: 2 }]).discount, 0, 'pickup offer not on delivery');
  assert.equal(withOffers([{ productId: 'seekh-kebab', quantity: 5 }], 'pickup').offer.id, 'big-order-10'); // 325 > 100
  assert.equal(priceOrder(SAMPLE_MENU, [{ productId: 'seekh-kebab', quantity: 5 }], { offers: SAMPLE_OFFERS.map((o) => ({ ...o, active: false })) }).discount, 0);
  assert.throws(() => withOffers([{ productId: 'seekh-kebab', quantity: 1 }], 'drone'), /delivery or pickup/);
});

test('item instructions are kept and limited', () => {
  assert.equal(price([{ productId: 'seekh-kebab', quantity: 1, note: '  extra spicy ' }]).lines[0].note, 'extra spicy');
  assert.throws(() => price([{ productId: 'seekh-kebab', quantity: 1, note: 'x'.repeat(121) }]), /too long/);
});

test('pickup orders need no address', () => {
  assert.equal(validateCustomer({ name: 'Ali', phone: '03001234567' }, 'pickup').address, '');
  assert.throws(() => validateCustomer({ name: 'Ali', phone: '03001234567' }, 'delivery'), /address/);
});
