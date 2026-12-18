// Real conversations with the production model through LiveKit Inference (text in place of audio).
// Costs a few cents. Run with: npm run test:live   (needs LIVEKIT_API_KEY/SECRET in .env)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inference, llm, voice, initializeLogger } from '@livekit/agents';
import { createServer } from '../server.js';
import { makeOrderTools, callApi, newOrderState, instructions, OrderAgent, greeting } from '../agent.js';

initializeLogger({ pretty: false, level: 'warn' });
const live = !!(process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET);
const dir = mkdtempSync(join(tmpdir(), 'voice-live-'));
let server, api, menu;

before(async () => {
  if (!live) return;
  server = createServer({ dbPath: join(dir, 'orders.db'), env: { ...process.env, AGENT_API_KEY: 'live-test' } });
  await new Promise((r) => server.listen(0, r));
  process.env.AGENT_API_KEY = 'live-test';
  const base = `http://localhost:${server.address().port}`;
  api = (p, b) => callApi(p, b, base);
  menu = await api('/api/menu');
});
after(() => { server?.close(); rmSync(dir, { recursive: true, force: true }); });

const text = (item) => (Array.isArray(item.content) ? item.content.filter((c) => typeof c === 'string').join(' ') : String(item.content ?? ''));
const URDU = /[\u0600-\u06FF]/;

/** Plays the customer's turns; keeps saying `confirm` (up to twice) if the assistant is still waiting for a yes. */
async function converse(turns, confirm) {
  const state = newOrderState();
  const session = new voice.AgentSession({ llm: new inference.LLM({ model: process.env.LLM_MODEL ?? 'openai/gpt-4.1-mini' }) });
  const chatCtx = llm.ChatContext.empty();
  chatCtx.addMessage({ role: 'assistant', content: greeting(menu) }); // what the agent says when the call opens
  await session.start({ agent: new OrderAgent({ state, chatCtx, instructions: instructions(menu), tools: makeOrderTools(state, api, async () => {}) }) });
  const replies = [];
  const calls = [];
  const say = async (input) => {
    const r = await session.run({ userInput: input }).wait();
    if (process.env.VERBOSE) console.log(`  CUSTOMER: ${input}`);
    for (const ev of r.events) {
      if (ev.type === 'message' && ev.item.role === 'assistant') replies.push(text(ev.item));
      if (ev.type === 'function_call') calls.push(ev.item.name);
      if (process.env.VERBOSE) {
        if (ev.type === 'message') console.log(`  AGENT: ${text(ev.item)}`);
        if (ev.type === 'function_call') console.log(`    -> ${ev.item.name}(${ev.item.args})`);
        if (ev.type === 'function_call_output') console.log(`    <- ${String(ev.item.output).slice(0, 220)}`);
      }
    }
  };
  for (const t of turns) await say(t);
  for (let i = 0; confirm && !state.order && i < 2; i++) await say(confirm);
  await session.close();
  console.log(`  tools: ${calls.join(', ')}\n  last reply: ${replies.at(-1)}`);
  return { state, replies, calls };
}

const ENGLISH_ONLY = (r) => !r || !URDU.test(r);
const URDU_ONLY = (r) => !r || URDU.test(r);

test('Urdu chosen: menu introduced in Urdu, order, details, confirmation', { skip: !live, timeout: 180_000 }, async () => {
  const { state, replies } = await converse([
    'اردو',
    'مجھے ایک فل چکن بریانی رائتہ کے ساتھ چاہیے اور دو گارلک نان',
    'بس یہی۔ ڈلیوری چاہیے۔ میرا نام نعیم ہے، فون نمبر 0300 1234567، پتہ ماڈل ٹاؤن مکان نمبر بارہ لاہور',
  ], 'جی ہاں، آرڈر کر دیں');
  assert.equal(state.language, 'urdu');
  assert.match(replies[0], /بریانی|کڑاہی|زنگر/, `menu introduced in Urdu: ${replies[0]}`);
  assert.ok(replies.every(URDU_ONLY), 'every reply in Urdu script');
  assert.ok(state.order, 'order placed');
  assert.match(state.order.customer.name, /^[A-Za-z .'-]+$/, `name in English letters, got "${state.order.customer.name}"`);
  assert.match(state.order.customer.name, /na[e]?e?m/i);
  assert.equal(state.order.customer.phone, '03001234567');
  const lines = state.order.lines.map((l) => `${l.quantity} ${l.productId} ${l.variationId} ${l.addonIds.join('+')}`).sort();
  assert.deepEqual(lines, ['1 chicken-biryani full raita', '2 naan garlic ']);
  assert.equal(state.order.fulfillment, 'delivery');
});

test('English chosen: stays English even with Urdu words; change, remove, pickup, confirm', { skip: !live, timeout: 180_000 }, async () => {
  const { state, replies } = await converse([
    'English please',
    'Hi, I want two zinger burger combos with cheese, aur ek large fries.',
    'Actually make it just one zinger, and remove the fries.',
    "It's for pickup. My name is Sarah Khan, phone 0321 555 7788.",
  ], 'Yes, please place it.');
  assert.equal(state.language, 'english');
  assert.match(replies[0], /Biryani|Karahi|Zinger/i, `menu introduced in English: ${replies[0]}`);
  assert.ok(replies.every(ENGLISH_ONLY), `every reply in English: ${replies.find((r) => !ENGLISH_ONLY(r))}`);
  assert.ok(state.order, 'order placed');
  assert.equal(state.order.fulfillment, 'pickup');
  assert.deepEqual(state.order.lines.map((l) => [l.productId, l.variationId, l.quantity, l.addonIds]), [['zinger-burger', 'combo', 1, ['cheese']]]);
  assert.equal(state.order.deliveryFee, 0);
  assert.equal(state.order.discount, 0, 'Rs 950 is under the Rs 1,000 pickup offer');
  assert.equal(state.order.customer.name, 'Sarah Khan');
});

test('Urdu chosen in Roman Urdu, then mixed speech: replies stay Urdu; sold-out refused; no order without a yes', { skip: !live, timeout: 180_000 }, async () => {
  const { state, replies } = await converse([
    'Urdu mein baat karte hain',
    'Mujhe ek half beef pulao chahiye aur ek mango lassi bhi',
    'Theek hai, pulao ka total kitna banega with delivery?',
  ]);
  assert.equal(state.language, 'urdu');
  assert.ok(replies.every(URDU_ONLY), `every reply in Urdu script: ${replies.find((r) => !URDU_ONLY(r))}`);
  assert.ok(!state.items.some((i) => i.productId === 'mango-lassi'), 'sold-out lassi not added');
  assert.ok(state.items.some((i) => i.productId === 'beef-pulao' && i.variationId === 'half'));
  // 500 + 150 delivery + 80 tax = 730
  assert.ok(replies.some((r) => /730|۷۳۰|سات سو تیس/.test(r)), `total quoted: ${replies.at(-1)}`);
  assert.equal(state.order, null, 'nothing placed without confirmation');
});

test('Customer skips the question and orders in English: language set, item added', { skip: !live, timeout: 180_000 }, async () => {
  const { state, replies } = await converse(["Hi, I'd like one seekh kebab with mint chutney please."]);
  assert.equal(state.language, 'english');
  assert.deepEqual(state.items.map((i) => [i.productId, i.addonIds]), [['seekh-kebab', ['mint-chutney']]]);
  assert.ok(replies.every(ENGLISH_ONLY));
});
