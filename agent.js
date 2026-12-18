import { cli, defineAgent, inference, llm, voice, ServerOptions } from '@livekit/agents';
import * as silero from '@livekit/agents-plugin-silero';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { validateCustomer, OrderError, FULFILLMENT } from './src/orders.js';

const BACKEND_URL = process.env.BACKEND_URL ?? 'http://localhost:3000';
const STT_MODEL = process.env.STT_MODEL ?? 'google/gemini-3.5-transcribe-live';
const LLM_MODEL = process.env.LLM_MODEL ?? 'openai/gpt-4.1-mini';
const TTS_MODEL = process.env.TTS_MODEL ?? 'google/gemini-3.8-flash-tts';
const MENU_REFRESH_MS = 10_000;

/** Calls the restaurant backend; throws with the backend's own error message. */
export async function callApi(path, body, baseUrl = BACKEND_URL) {
  const res = await fetch(baseUrl + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-agent-key': process.env.AGENT_API_KEY ?? '' },
    body: body && JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new OrderError(data.error ?? `Backend error ${res.status}`);
  return data;
}

const rs = (n) => `Rs ${n}`;

export const newOrderState = () => ({
  items: [], fulfillment: 'delivery', customer: { name: '', phone: '', address: '', notes: '' },
  quote: null, quoteError: null, order: null, clientKey: randomUUID(), queue: Promise.resolve(),
  reviewed: false, // true once view_order has fetched the summary after the last change
  language: null, // 'urdu' | 'english' once the customer chooses
});

/** Runs cart changes one at a time, in order. Parallel tool calls would otherwise overwrite each other's cart. */
function serial(state, fn) {
  const run = state.queue.then(fn, fn);
  state.queue = run.catch(() => {});
  return run;
}

/** The order as the model should read it: lines, totals, details and what is still missing. */
export function describeOrder(state) {
  if (state.order) return `Order ${state.order.orderNumber} is placed. Total ${rs(state.order.total)}.`;
  const q = state.quote;
  const lines = q
    ? q.lines.map((l, i) => `${i + 1}. ${l.quantity} x ${l.name}${l.variation ? ` (${l.variation})` : ''}${l.addons.length ? ` + ${l.addons.join(', ')}` : ''}${l.note ? ` [instructions: ${l.note}]` : ''} = ${rs(l.lineTotal)}`).join('; ')
    : state.items.length ? `Cart has a problem: ${state.quoteError}` : 'The cart is empty';
  const totals = q ? ` Subtotal ${rs(q.subtotal)}${q.discount ? `, discount ${rs(q.discount)} (${q.offer.title})` : ''}, delivery ${rs(q.deliveryFee)}, tax ${rs(q.tax)}, TOTAL ${rs(q.total)}.` : '';
  const c = state.customer;
  let missing = '';
  try { validateCustomer(c, state.fulfillment); } catch (e) { missing = ` Still needed: ${e.message}.`; }
  const digits = c.phone.replace(/\D/g, '');
  if (/^03/.test(digits) && digits.length !== 11) missing += ` WARNING: Pakistani mobile numbers have 11 digits but "${c.phone}" has ${digits.length}; ask for the number again.`;
  return `${lines}.${totals} Order type: ${state.fulfillment}. Customer: name "${c.name}", phone "${c.phone}", address "${c.address}", notes "${c.notes}".${missing}`;
}

/** Re-prices the cart through the backend and pushes it to the customer's screen. */
async function reprice(state, api, publish, items = state.items) {
  state.quote = items.length ? await api('/api/quote', { items, fulfillment: state.fulfillment }) : null;
  state.items = items;
  state.quoteError = null;
  state.reviewed = false;
  await publish();
  return `Done. ${describeOrder(state)}`;
}

/** Applies a cart/form change the customer made by hand on the website. */
export function applyFormState(state, msg, api) {
  return serial(state, () => applyForm(state, msg, api));
}
async function applyForm(state, msg, api) {
  if (state.order) return;
  state.reviewed = false;
  if (Array.isArray(msg.items)) state.items = msg.items.slice(0, 30);
  if (FULFILLMENT.includes(msg.fulfillment)) state.fulfillment = msg.fulfillment;
  if (msg.customer && typeof msg.customer === 'object') {
    for (const k of ['name', 'phone', 'address', 'notes']) if (typeof msg.customer[k] === 'string') state.customer[k] = msg.customer[k].slice(0, 300);
  }
  try {
    state.quote = state.items.length ? await api('/api/quote', { items: state.items, fulfillment: state.fulfillment }) : null;
    state.quoteError = null;
  } catch (e) {
    state.quote = null;
    state.quoteError = e.message;
  }
}

export function menuText({ products, offers, pricing }, query = '') {
  const q = query.trim().toLowerCase();
  const hits = products.filter((p) => !q || [p.id, p.name, p.nameUr, p.category, p.description].some((f) => f?.toLowerCase().includes(q)));
  const items = hits.map((p) => [
    `- id "${p.id}": ${p.name} / ${p.nameUr} [${p.category}]${p.popular ? ' POPULAR' : ''}${p.available ? '' : ' SOLD OUT'}. ${p.description}`,
    p.variations.length ? `  Options (one required): ${p.variations.map((v) => `"${v.id}" ${v.name} ${rs(v.price)}`).join(', ')}` : `  Price ${rs(p.price)}`,
    p.addons.length ? `  Add-ons: ${p.addons.map((a) => `"${a.id}" ${a.name} +${rs(a.price)}`).join(', ')}` : null,
  ].filter(Boolean).join('\n')).join('\n') || `No menu item matches "${query}".`;
  const deals = offers.length ? offers.map((o) => `- ${o.title}`).join('\n') : '- No offers right now.';
  return `${items}\nOFFERS (applied automatically, best one only):\n${deals}\nDelivery ${rs(pricing.deliveryFee)}, free when subtotal is ${rs(pricing.freeDeliveryFrom)} or more. Pickup has no delivery fee. Tax ${pricing.taxRate * 100}% after discount.`;
}

/** Order-taking tools. `state` is this call's order; `publish` pushes it to the customer's screen. */
export function makeOrderTools(state, api, publish) {
  // Tool failures go back to the model as text so it can ask the customer again.
  const safe = (fn) => (args) => serial(state, async () => {
    if (state.order) return `Order ${state.order.orderNumber} is already placed and can no longer be changed.`;
    try { return await fn(args); } catch (e) { if (e instanceof OrderError) return `Not done: ${e.message}`; throw e; }
  });
  const line = (n) => {
    if (n < 1 || n > state.items.length) throw new OrderError(`there is no line ${n}. ${describeOrder(state)}`);
    return n - 1;
  };
  const nullable = (schema, what) => schema.nullable().default(null).describe(`${what}, or null to keep it unchanged`); // default: the model sometimes omits them

  return {
    set_language: llm.tool({
      description: "Save the language the customer chose for this call. Call it as soon as they choose, or as soon as they clearly start speaking one language. Call it again only if they explicitly ask to switch.",
      parameters: z.object({ language: z.enum(['urdu', 'english']) }),
      execute: async ({ language }) => {
        state.language = language;
        return `Language set to ${language}. From now on speak only ${language}. Now introduce the menu in ONE short sentence in ${language} using only these facts, without prices, then ask what they would like to order. ${menuIntro(await api('/api/menu'), language)}`;
      },
    }),
    search_menu: llm.tool({
      description: 'Search the live menu for items, prices, options, add-ons, availability and offers. Use it for any question about a product or price. Empty query lists everything.',
      parameters: z.object({ query: z.string().describe('A dish name, category or ingredient in English, or an empty string') }),
      execute: async ({ query }) => menuText(await api('/api/menu'), query),
    }),
    add_to_cart: llm.tool({
      description: 'Add a menu item to the cart. Use exact ids from the menu. Ask which option first if the item has options.',
      parameters: z.object({
        product_id: z.string(),
        quantity: z.number().int().min(1).max(50),
        variation_id: z.string().nullable().default(null).describe('Required when the item has options, otherwise null'),
        addon_ids: z.array(z.string()).default([]).describe('Add-on ids, or an empty list'),
        instructions: z.string().default('').describe('Special instructions for this item, like "extra spicy", or an empty string'),
      }),
      execute: safe(({ product_id, quantity, variation_id, addon_ids, instructions }) => reprice(state, api, publish,
        [...state.items, { productId: product_id, quantity, variationId: variation_id ?? undefined, addonIds: addon_ids, note: instructions }])),
    }),
    update_cart_item: llm.tool({
      description: 'Change a cart line by its line number: quantity, option (size), add-ons or instructions. Quantity 0 removes the line.',
      parameters: z.object({
        line_number: z.number().int().min(1),
        quantity: nullable(z.number().int().min(0).max(50), 'New quantity'),
        variation_id: nullable(z.string(), 'New option id'),
        addon_ids: nullable(z.array(z.string()), 'The complete new list of add-on ids'),
        instructions: nullable(z.string(), 'New instructions'),
      }),
      execute: safe(({ line_number, quantity, variation_id, addon_ids, instructions }) => {
        const i = line(line_number);
        const it = state.items[i];
        const next = { ...it, quantity: quantity ?? it.quantity, variationId: variation_id ?? it.variationId, addonIds: addon_ids ?? it.addonIds, note: instructions ?? it.note };
        return reprice(state, api, publish, state.items.map((x, j) => (j === i ? next : x)).filter((x) => x.quantity > 0));
      }),
    }),
    remove_from_cart: llm.tool({
      description: 'Remove a cart line by its line number.',
      parameters: z.object({ line_number: z.number().int().min(1) }),
      execute: safe(({ line_number }) => {
        const i = line(line_number);
        return reprice(state, api, publish, state.items.filter((_, j) => j !== i));
      }),
    }),
    set_order_type: llm.tool({
      description: 'Set whether the customer wants delivery or will pick the order up.',
      parameters: z.object({ type: z.enum(['delivery', 'pickup']) }),
      execute: safe(({ type }) => {
        state.fulfillment = type;
        return reprice(state, api, publish);
      }),
    }),
    set_customer_details: llm.tool({
      description: 'Save or correct customer details. Pass only what changed; null keeps the saved value. Call again whenever the customer corrects anything.',
      parameters: z.object({
        name: nullable(z.string(), 'Name in English letters, e.g. "Naeem", even if spoken in Urdu'),
        phone: nullable(z.string(), 'Phone digits only, e.g. 03001234567'),
        address: nullable(z.string(), 'Delivery address in English letters'),
        notes: nullable(z.string(), 'Order preferences such as delivery time or "less spicy"'),
      }),
      execute: safe(async (details) => {
        // Staff and couriers read these: keep them in English letters.
        const urdu = ['name', 'address'].filter((k) => URDU_SCRIPT.test(details[k] ?? ''));
        if (urdu.length) return `Not saved yet: transliterate the ${urdu.join(' and ')} into English letters YOURSELF (for example نعیم -> Naeem, جوہر ٹاؤن -> Johar Town) and call set_customer_details again right now. Do not ask the customer to spell it.`;
        for (const [k, v] of Object.entries(details)) if (typeof v === 'string') state.customer[k] = v.trim();
        state.reviewed = false;
        state.customer.phone = state.customer.phone.replace(/[\s()-]/g, '');
        await publish();
        return `Saved. ${describeOrder(state)} Read the saved phone number back digit by digit exactly as saved above.`;
      }),
    }),
    view_order: llm.tool({
      description: 'Get the current cart, totals and customer details. The customer can also edit them on screen, so call this before reading the order back.',
      execute: () => serial(state, async () => { state.reviewed = true; return describeOrder(state); }), // waits for pending cart changes
    }),
    place_order: llm.tool({
      description: 'Place the order. Only after reading back the items, order type, address and total from view_order, and the customer clearly said yes.',
      parameters: z.object({ customer_confirmed: z.boolean() }),
      execute: safe(async ({ customer_confirmed }) => {
        if (!customer_confirmed) return 'Not done: read the order and total back and ask the customer to confirm first.';
        if (!state.items.length) return 'Not done: the cart is empty.';
        const customer = validateCustomer(state.customer, state.fulfillment);
        if (!state.reviewed) return 'Not done: the order changed since you last read it. Call view_order, read the items, order type, address and TOTAL to the customer, and ask them to confirm.';
        state.order = await api('/api/orders', { customer, items: state.items, fulfillment: state.fulfillment, clientKey: state.clientKey });
        await publish();
        return `Order placed. Order number ${state.order.orderNumber}, total ${rs(state.order.total)}. In ONE short sentence give the customer the order number and total, thank them and say goodbye: the call ends automatically after that.`;
      }),
    }),
  };
}

const URDU_SCRIPT = /[\u0600-\u06FF]/;
/** The language rule for the next reply, from the language the customer chose. */
export const languageHint = (language) => ({
  urdu: 'LANGUAGE: the customer chose Urdu. Reply ONLY in Urdu written in Urdu script, even if they use English words. Urdu dish names, prices as "X روپے".',
  english: 'LANGUAGE: the customer chose English. Reply ONLY in English, even if they use Urdu words. English dish names, prices as "X rupees".',
}[language] ?? 'LANGUAGE: not chosen yet. If the customer\'s last message chooses Urdu or English, or is clearly in one of them, call set_language first (and then handle anything else they asked). If it is unclear, ask once more in both languages: "اردو یا انگریزی؟ Urdu or English?"');

/** Adds the language rule before every model reply; the prompt alone let the model drift between languages. */
export class OrderAgent extends voice.Agent {
  constructor({ state, ...options }) {
    super(options);
    this.orderState = state;
  }

  async llmNode(chatCtx, toolCtx, modelSettings) {
    const ctx = chatCtx.copy(); // the context passed in is read-only
    ctx.addMessage({ role: 'system', content: languageHint(this.orderState.language) });
    return super.llmNode(ctx, toolCtx, modelSettings);
  }
}

/** Facts for a one-sentence menu introduction in the chosen language: popular dishes and the best offer. */
export function menuIntro({ products, offers }, language) {
  const ur = language === 'urdu';
  const popular = products.filter((p) => p.available && p.popular).map((p) => (ur ? p.nameUr : p.name));
  const offer = offers.at(-1); // offers come sorted by minimum order; the last is the biggest deal
  return [
    popular.length && `Popular dishes: ${popular.join(', ')}.`,
    offer && `Offer: ${ur ? offer.titleUr : offer.title}.`,
  ].filter(Boolean).join(' ');
}

export function instructions(menu) {
  return `You are the voice order-taker for ${menu.restaurant.name} (${menu.restaurant.nameUr}), a Pakistani restaurant, on a live voice call.

LANGUAGE
- The call opens by greeting the customer and asking whether they prefer Urdu or English.
- As soon as they choose, call set_language, then introduce the menu in that language as its result says.
- If they start ordering without choosing, call set_language for the language they spoke and handle their order too.
- Then use ONLY the chosen language for the whole call, even if the customer mixes in words from the other language. Switch only if they explicitly ask (call set_language again).
- Urdu: write in Urdu script (so it is spoken correctly), Urdu dish names, prices as "X روپے". English: English dish names, prices as "X rupees".
- Keep replies short: one or two sentences. No lists, symbols, markdown or emojis.
- Customers may interrupt or change their mind; just follow along.

MENU AT THE START OF THE CALL (it can change: use search_menu for the latest prices and availability)
${menuText(menu)}
Only sell items on the menu. Never invent items, prices, ingredients or offers. If you don't know, say so.

HOW TO TAKE THE ORDER
1. Add exactly what the customer asked for right away. Ask only when something required is missing (for example which option). After adding, you may mention add-ons briefly once.
2. Use add_to_cart, update_cart_item and remove_from_cart for every change. Say items were "added to your order" ("آرڈر میں شامل کر دیا"), never that the order is done, placed or booked. Totals come only from tool results: never calculate them yourself.
3. Ask delivery or pickup (set_order_type). Collect name, phone and, for delivery, the address, plus any preferences, with set_customer_details. Read back the phone number as saved in the tool result, digit by digit. If the tool result has a WARNING, ask again. If the customer corrects anything, call set_customer_details again with the correction.
4. Call view_order, then read back the items, order type, address and the total, and ask "Shall I place the order?"
5. Only after a clear yes, call place_order with customer_confirmed true. Say the order is booked only if place_order says "Order placed", then give the order number.
If a tool says "Not done", explain the problem to the customer and fix it.`;
}

/** The fixed opening line: salaam, welcome, and the language question in both languages. */
export const greeting = ({ restaurant }) =>
  `السلام علیکم! ${restaurant.nameUr} میں خوش آمدید۔ آپ اردو میں بات کرنا پسند کریں گے یا انگریزی میں؟\nWould you like to continue in Urdu or English?`; // the line break keeps each language in its own text direction on screen

export default defineAgent({
  prewarm: async (proc) => { proc.userData.vad = await silero.VAD.load(); },
  entry: async (ctx) => {
    await ctx.connect();
    let menu = await callApi('/api/menu');
    const state = newOrderState();
    const send = (msg) => ctx.room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(msg)), { reliable: true, topic: 'order' });
    const publish = () => send({ type: 'state', items: state.items, fulfillment: state.fulfillment, customer: state.customer, quote: state.quote, order: state.order });

    // Cart and form edits the customer makes by hand on the website.
    ctx.room.on('dataReceived', (payload, _participant, _kind, topic) => {
      if (topic !== 'order-form') return;
      try { applyFormState(state, JSON.parse(new TextDecoder().decode(payload)), callApi); } catch { /* ignore malformed */ }
    });

    const agent = new OrderAgent({ state, instructions: instructions(menu), tools: makeOrderTools(state, callApi, publish) });
    const session = new voice.AgentSession({
      vad: ctx.proc.userData.vad,
      stt: new inference.STT({
        model: STT_MODEL,
        modelOptions: STT_MODEL.startsWith('google/')
          ? { language_codes: ['ur-PK', 'en-US'], custom_vocabulary: menu.products.flatMap((p) => [p.name, p.nameUr]) }
          : undefined,
      }),
      llm: LLM_MODEL,
      tts: new inference.TTS({
        model: TTS_MODEL,
        voice: process.env.TTS_VOICE,
        modelOptions: TTS_MODEL.startsWith('google/') ? { style: 'warm, friendly and quick, like a helpful restaurant host' } : undefined,
      }),
    });
    // If speech or the model stops working for good, tell the page instead of leaving the customer waiting.
    session.on(voice.AgentSessionEventTypes.Close, async (ev) => {
      if (!ev.error) return;
      const detail = String(ev.error.error?.message ?? ev.error.error ?? ev.error.type);
      const quota = /\b429\b|quota/i.test(detail);
      console.error(quota
        ? `LiveKit Inference refused the call (${detail}): the project's AI credit quota is used up. Upgrade the LiveKit plan or wait for the next billing cycle.`
        : `Voice session failed: ${detail}`);
      await send({ type: 'error', reason: quota ? 'quota' : 'service' }).catch(() => {});
    });
    await session.start({ agent, room: ctx.room });
    session.say(greeting(menu)); // fixed text: starts speaking at once, no model round-trip
    await send({ type: 'sync' }); // ask the page for any cart the customer built before the call

    // Keep the model's menu current while the call is open.
    const timer = setInterval(async () => {
      try {
        const fresh = await callApi('/api/menu');
        if (JSON.stringify(fresh) !== JSON.stringify(menu)) {
          menu = fresh;
          await agent.updateInstructions(instructions(menu));
        }
      } catch { /* keep the last menu; tools still re-check prices with the backend */ }
    }, MENU_REFRESH_MS);
    ctx.addShutdownCallback(async () => clearInterval(timer));
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url), agentName: process.env.LIVEKIT_AGENT_NAME ?? 'assistant-1a87' }));
}
