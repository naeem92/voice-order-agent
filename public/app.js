const { Room, RoomEvent, Track } = LivekitClient;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rs = (n) => `Rs ${Number(n).toLocaleString('en-PK')}`;
const form = $('checkout');

// ---------- Cart state (shared by the page and the voice agent) ----------
const blankCart = () => ({ items: [], fulfillment: 'delivery', customer: { name: '', phone: '', address: '', notes: '' }, clientKey: crypto.randomUUID() });
let cart = { ...blankCart(), ...JSON.parse(localStorage.getItem('cart') || '{}') };
let menu = null;
let quote = null;
let quoteError = '';
let lastOrder = null;
let room = null;

const sameLine = (a, b) => a.productId === b.productId && (a.variationId ?? null) === (b.variationId ?? null)
  && [...(a.addonIds ?? [])].sort().join() === [...(b.addonIds ?? [])].sort().join() && (a.note ?? '') === (b.note ?? '');

async function requote() {
  if (!cart.items.length) { quote = null; quoteError = ''; return; }
  try {
    const res = await fetch('/api/quote', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: cart.items, fulfillment: cart.fulfillment }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    quote = data;
    quoteError = '';
  } catch (e) {
    quote = null;
    quoteError = e.message;
  }
}

let sendTimer;
function sendFormToAgent() {
  if (!room) return;
  clearTimeout(sendTimer);
  sendTimer = setTimeout(() => {
    const msg = { items: cart.items, fulfillment: cart.fulfillment, customer: cart.customer };
    room?.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(msg)), { reliable: true, topic: 'order-form' });
  }, 300);
}

/** Every change made on the page goes through here: re-price, redraw, tell the agent. */
async function changed({ reprice = true } = {}) {
  localStorage.setItem('cart', JSON.stringify(cart));
  if (reprice) await requote();
  renderCart();
  sendFormToAgent();
}

// ---------- Menu ----------
const ICONS = { Rice: '🍛', Karahi: '🥘', BBQ: '🍢', 'Fast Food': '🍔', Bread: '🫓', Drinks: '🥤', Dessert: '🍮' };
let category = 'All';

function dishCard(p) {
  const price = p.variations.length ? `<small>from</small> ${rs(Math.min(...p.variations.map((v) => v.price)))}` : rs(p.price);
  const search = [p.name, p.nameUr, p.description, p.category].join(' ').toLowerCase();
  return `
    <article class="item ${p.available ? '' : 'sold-out'}" data-id="${esc(p.id)}" data-cat="${esc(p.category)}" data-search="${esc(search)}">
      <div class="item-top">
        <span class="dish-icon" aria-hidden="true">${ICONS[p.category] ?? '🍽️'}</span>
        <div class="item-title"><h3>${esc(p.name)}</h3><div class="ur" dir="rtl" lang="ur">${esc(p.nameUr)}</div></div>
        <span class="price">${price}</span>
      </div>
      <div class="item-tags"><span class="cat-tag">${esc(p.category)}</span>${p.popular ? '<span class="pop">★ Popular</span>' : ''}${p.available ? '' : '<span class="tag">Sold out today</span>'}</div>
      <p>${esc(p.description)}</p>
      ${p.available ? `
        ${p.variations.length ? `<div class="vars" role="radiogroup" aria-label="${esc(p.name)} size">${p.variations.map((v, i) => `<label class="var"><input type="radio" name="var-${esc(p.id)}" value="${esc(v.id)}" ${i ? '' : 'checked'}><span>${esc(v.name)}<small>${rs(v.price)}</small></span></label>`).join('')}</div>` : ''}
        ${p.addons.length ? `<div class="addons" aria-label="Add-ons">${p.addons.map((a) => `<label class="addon"><input type="checkbox" value="${esc(a.id)}"><span>+ ${esc(a.name)} <small>${rs(a.price)}</small></span></label>`).join('')}</div>` : ''}
        <button class="btn btn-solid add" type="button">Add to order</button>` : ''}
    </article>`;
}

function filterMenu() {
  const q = $('menu-search').value.trim().toLowerCase();
  let shown = 0;
  document.querySelectorAll('#menu .item').forEach((card) => {
    const show = (category === 'All' || card.dataset.cat === category) && (!q || card.dataset.search.includes(q));
    card.hidden = !show;
    shown += show;
  });
  $('menu-empty').hidden = shown > 0;
  document.querySelectorAll('#cats [data-cat]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.cat === category)));
}

async function loadMenu() {
  try {
    menu = await (await fetch('/api/menu')).json();
    $('offers').innerHTML = (menu.offers ?? []).map((o) => `<span class="offer">🏷️ ${esc(o.title)}</span>`).join('');
    const cats = [...new Set(menu.products.map((p) => p.category))];
    $('cats').innerHTML = ['All', ...cats].map((c) => `<button type="button" class="btn chip" data-cat="${esc(c)}" aria-pressed="false">${c === 'All' ? 'All' : `${ICONS[c] ?? ''} ${esc(c)}`}</button>`).join('');
    // Available dishes first, so sold-out ones don't break up the menu.
    const products = [...menu.products].sort((x, y) => (y.available - x.available) || cats.indexOf(x.category) - cats.indexOf(y.category));
    $('menu').innerHTML = `<div class="grid">${products.map(dishCard).join('')}</div><p id="menu-empty" class="muted menu-empty" hidden>No dishes match your search.</p>`;
    filterMenu();
  } catch {
    $('menu').textContent = 'Could not load the menu. Please refresh.';
  }
}
$('cats').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cat]');
  if (!b) return;
  category = b.dataset.cat;
  filterMenu();
});
$('menu-search').addEventListener('input', filterMenu);

$('menu').addEventListener('click', (e) => {
  const btn = e.target.closest('.add');
  if (!btn) return;
  const card = btn.closest('.item');
  const item = {
    productId: card.dataset.id, quantity: 1, variationId: card.querySelector('.var input:checked')?.value,
    addonIds: [...card.querySelectorAll('.addons input:checked')].map((i) => i.value), note: '',
  };
  const same = cart.items.find((x) => sameLine(x, item));
  if (same) same.quantity += 1; else cart.items.push(item);
  card.querySelectorAll('.addons input').forEach((i) => { i.checked = false; });
  btn.textContent = '✓ Added';
  btn.classList.add('added');
  clearTimeout(btn.timer);
  btn.timer = setTimeout(() => { btn.textContent = 'Add to order'; btn.classList.remove('added'); }, 1200);
  changed();
});

// ---------- Cart & checkout ----------
function renderCart() {
  const lines = quote?.lines ?? [];
  $('cart-lines').innerHTML = cart.items.length ? cart.items.map((it, i) => {
    const l = lines[i];
    const p = menu?.products.find((x) => x.id === it.productId);
    return `<div class="cart-line" data-i="${i}">
      <div class="cl-top"><strong>${esc(l?.name ?? p?.name ?? it.productId)}</strong><span>${l ? rs(l.lineTotal) : ''}</span></div>
      <div class="sub">${[l?.variation, ...(l?.addons ?? [])].filter(Boolean).map(esc).join(' · ')}</div>
      <div class="cl-ctrl">
        <button type="button" class="qty" data-d="-1" aria-label="Fewer">−</button><span aria-live="polite">${it.quantity}</span><button type="button" class="qty" data-d="1" aria-label="More">+</button>
        <input class="note" value="${esc(it.note)}" placeholder="Instructions" aria-label="Instructions for ${esc(l?.name ?? '')}" maxlength="120">
        <button type="button" class="rm" aria-label="Remove">✕</button>
      </div>
    </div>`;
  }).join('') : '<div class="cart-empty"><span aria-hidden="true">🛒</span><strong>Your cart is empty</strong>Add dishes from the menu, or order by voice.</div>';

  // Don't overwrite a field the customer is typing in.
  form.querySelectorAll('input[name=fulfillment]').forEach((r) => { r.checked = r.value === cart.fulfillment; });
  for (const k of ['name', 'phone', 'address', 'notes']) if (document.activeElement !== form.elements[k]) form.elements[k].value = cart.customer[k] ?? '';
  $('address-field').hidden = cart.fulfillment === 'pickup';

  $('totals').innerHTML = quote ? totalsHTML(quote) : '';
  $('checkout-error').textContent = quoteError;
  $('place').disabled = !quote;
  const count = cart.items.reduce((n, it) => n + it.quantity, 0);
  $('cart-count').hidden = !count;
  $('cart-count').textContent = count;
  $('cart-fab').hidden = !count;
  $('cart-fab').textContent = `🛒 ${count} · ${quote ? rs(quote.total) : ''}`;
  renderSummary();
}

const totalsHTML = (q) => `<table>
  <tr><td>Subtotal</td><td>${rs(q.subtotal)}</td></tr>
  ${q.discount ? `<tr class="disc"><td>${esc(q.offer.title)}</td><td>−${rs(q.discount)}</td></tr>` : ''}
  <tr><td>${q.fulfillment === 'pickup' ? 'Pickup' : 'Delivery'}</td><td>${q.deliveryFee ? rs(q.deliveryFee) : 'Free'}</td></tr>
  <tr><td>Tax</td><td>${rs(q.tax)}</td></tr>
  <tr class="grand"><td>Total</td><td>${rs(q.total)}</td></tr></table>`;

$('cart-lines').addEventListener('click', (e) => {
  const i = Number(e.target.closest('.cart-line')?.dataset.i);
  if (e.target.matches('.qty')) {
    cart.items[i].quantity += Number(e.target.dataset.d);
    if (cart.items[i].quantity < 1) cart.items.splice(i, 1);
  } else if (e.target.matches('.rm')) cart.items.splice(i, 1);
  else return;
  changed();
});
$('cart-lines').addEventListener('change', (e) => {
  if (!e.target.matches('.note')) return;
  cart.items[Number(e.target.closest('.cart-line').dataset.i)].note = e.target.value;
  changed();
});
form.addEventListener('input', (e) => {
  const { name, value } = e.target;
  if (name === 'fulfillment') { cart.fulfillment = value; changed(); return; }
  if (name in cart.customer) { cart.customer[name] = value; changed({ reprice: false }); }
});
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  $('place').disabled = true;
  $('checkout-error').textContent = '';
  try {
    const res = await fetch('/api/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cart) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    orderPlaced(data);
  } catch (err) {
    $('checkout-error').textContent = err.message;
    $('place').disabled = false;
  }
});

function orderPlaced(order) {
  lastOrder = order;
  $('placed').hidden = false;
  $('placed').innerHTML = `✓ Order <strong>${esc(order.orderNumber)}</strong> confirmed — total ${rs(order.total)}. Thank you! <button class="icon-btn" aria-label="Dismiss">✕</button>`;
  cart = blankCart(); // a new clientKey, so the next order is not taken for a duplicate
  quote = null;
  quoteError = '';
  localStorage.removeItem('cart');
  renderCart();
}
$('placed').addEventListener('click', (e) => { if (e.target.matches('button')) $('placed').hidden = true; });

// ---------- Voice call ----------
const dialog = $('voice');
const AGENT_STATES = { initializing: 'Connecting…', listening: 'Listening — speak now / بولیے', thinking: 'Thinking…', speaking: 'Speaking…' };
let agentState = '';
let callTimer = 0;
const setStatus = (text, state = '') => {
  $('voice-status').textContent = text;
  $('state-dot').className = `state-dot ${state}`;
  $('orb').className = `orb ${state}`;
};
const HINT = `<div class="hint"><strong>Speak naturally in Urdu or English.</strong> For example:
  <span>“Ek full chicken biryani raita ke saath”</span><span>“Two zinger burgers for pickup”</span><span>“What offers do you have?”</span></div>`;

// ---------- Order summary in the call screen ----------
let prevLines = new Map(); // line key -> "qty|total", to flash lines the voice agent just changed
const lineKey = (l) => [l.name, l.variation, ...l.addons, l.note].join('|');

// "Add Rs X more …": the nearest of free delivery, or an offer worth more than the one already applied.
function nudges(q) {
  const out = [];
  const free = menu?.pricing?.freeDeliveryFrom;
  if (q.fulfillment === 'delivery' && q.deliveryFee && free > q.subtotal) out.push([free - q.subtotal, 'for free delivery']);
  const worth = (o) => (o.type === 'percent' ? Math.round((o.minSubtotal * o.value) / 100) : o.value);
  const next = (menu?.offers ?? [])
    .filter((o) => (!o.fulfillment || o.fulfillment === q.fulfillment) && o.minSubtotal > q.subtotal && worth(o) > q.discount)
    .sort((x, y) => x.minSubtotal - y.minSubtotal)[0];
  if (next) out.push([next.minSubtotal - q.subtotal, `to get ${next.title}`]);
  out.sort((x, y) => x[0] - y[0]); // only the closest one, to keep it short
  return out.slice(0, 1).map(([gap, what]) => `Add ${rs(gap)} more ${what}`);
}

// Customer details as a checklist: each row shows the value, or that it is still needed.
function detailsCard(c, fulfillment) {
  const rows = [
    ['👤', 'Name', c.name && `<bdi>${esc(c.name)}</bdi>`],
    ['📞', 'Phone', c.phone && esc(c.phone)],
    fulfillment === 'pickup' ? ['🛍️', 'Pickup', 'Collect from the restaurant'] : ['🛵', 'Delivery to', c.address && `<span dir="auto">${esc(c.address)}</span>`],
  ];
  if (c.notes) rows.push(['📝', 'Note', `<span dir="auto">${esc(c.notes)}</span>`]);
  const done = rows.filter((r) => r[2]).length;
  return `<section class="sum-details" aria-label="Your details">
    <div class="sum-head"><span>Your details</span><span class="muted">${done} of ${rows.length}</span></div>
    ${rows.map(([icon, label, value]) => `<div class="drow ${value ? 'done' : ''}"><span class="dicon" aria-hidden="true">${icon}</span>
      <div><div class="dlabel">${label}</div><div class="dvalue">${value || 'Not given yet'}</div></div><span class="dcheck" aria-label="${value ? 'done' : 'needed'}">${value ? '✓' : ''}</span></div>`).join('')}
  </section>`;
}

function renderSummary() {
  const order = room ? lastOrder : null;
  const q = order ?? quote;
  const c = order?.customer ?? cart.customer;
  const fulfillment = q?.fulfillment ?? cart.fulfillment;
  const count = q ? q.lines.reduce((n, l) => n + l.quantity, 0) : 0;
  $('order-mini').textContent = q ? `${count} item${count === 1 ? '' : 's'} · ${rs(q.total)}` : '';
  if (!q) {
    prevLines = new Map();
    $('summary').innerHTML = `<div class="empty-order"><span aria-hidden="true">🍽️</span><strong>Your order is empty</strong>Items you ask for appear here as you speak.</div>${detailsCard(c, fulfillment)}`;
    return;
  }
  const lines = q.lines.map((l) => {
    const key = lineKey(l);
    const changed = room && !order && prevLines.get(key) !== `${l.quantity}|${l.lineTotal}`;
    const opts = [l.variation, ...l.addons.map((a) => `+ ${a}`)].filter(Boolean);
    return `<li class="${changed ? 'changed' : ''}"><span class="qty-badge">${l.quantity}×</span>
      <div class="lname"><strong>${esc(l.name)}</strong>${opts.length ? `<div class="opts">${opts.map((o) => `<span>${esc(o)}</span>`).join('')}</div>` : ''}${l.note ? `<div class="lnote">“${esc(l.note)}”</div>` : ''}</div>
      <span class="lprice">${rs(l.lineTotal)}</span></li>`;
  }).join('');
  prevLines = new Map(q.lines.map((l) => [lineKey(l), `${l.quantity}|${l.lineTotal}`]));
  const tips = order ? [] : nudges(q);
  $('summary').innerHTML = `
    ${order ? `<div class="confirmed"><span class="ok-icon" aria-hidden="true">✓</span><div><strong>Order ${esc(order.orderNumber)} confirmed</strong><div>Thank you! We’re on it.</div></div></div>` : ''}
    <div class="sum-head"><span>${count} item${count === 1 ? '' : 's'}</span><span class="muted">${fulfillment === 'pickup' ? '🛍️ Pickup' : '🛵 Delivery'}</span></div>
    <ul class="sum-lines">${lines}</ul>
    ${tips.map((t) => `<div class="nudge">💡 ${esc(t)}</div>`).join('')}
    <div class="sum-totals">
      <div><span>Subtotal</span><span>${rs(q.subtotal)}</span></div>
      ${q.discount ? `<div class="good"><span>🏷️ ${esc(q.offer?.title ?? 'Discount')}</span><span>−${rs(q.discount)}</span></div>` : ''}
      <div class="${q.deliveryFee ? '' : 'good'}"><span>${q.fulfillment === 'pickup' ? 'Pickup' : 'Delivery'}</span><span>${q.deliveryFee ? rs(q.deliveryFee) : 'Free'}</span></div>
      <div><span>Tax</span><span>${rs(q.tax)}</span></div>
      <div class="grand"><span>Total</span><span>${rs(q.total)}</span></div>
    </div>
    ${detailsCard(c, fulfillment)}`;
}

function bubble(who) {
  $('transcript').querySelector('.hint')?.remove();
  const row = document.createElement('div');
  row.className = `msg ${who}`;
  row.innerHTML = `<span class="who">${who === 'agent' ? 'Assistant' : 'You'}</span>`;
  const el = document.createElement('div');
  el.className = `bubble ${who}`;
  el.dir = 'auto';
  row.append(el);
  $('transcript').append(row);
  return el;
}

// Waveform: draws whichever side is louder, the assistant (orange) or the customer's mic (green).
let audioCtx = null;
let raf = 0;
const analysers = {};
function analyse(who, mediaStreamTrack) {
  audioCtx ??= new AudioContext();
  const a = audioCtx.createAnalyser();
  a.fftSize = 128;
  audioCtx.createMediaStreamSource(new MediaStream([mediaStreamTrack])).connect(a);
  analysers[who] = a;
  if (!raf) draw();
}
// Bars are mirrored around the centre (loudest in the middle) and eased so they move smoothly.
const BARS = 36;
const bars = new Float32Array(BARS);
const SPEAKER = { agent: ['speaking', 'Assistant speaking'], user: ['user', 'You’re speaking'], idle: ['', 'Waiting for voice…'] };
let speaker = '';
function draw() {
  const c = $('wave');
  const dpr = devicePixelRatio || 1;
  const w = c.clientWidth;
  const h = c.clientHeight;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); } // sharp on any screen
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const top = Object.entries(analysers).map(([who, a]) => {
    const d = new Uint8Array(a.frequencyBinCount);
    a.getByteFrequencyData(d);
    return { who, d, level: d.reduce((s, v) => s + v, 0) / d.length };
  }).sort((x, y) => y.level - x.level)[0];
  const who = top && top.level > 6 ? top.who : 'idle';
  if (who !== speaker) {
    speaker = who;
    $('speaker').className = `speaker ${SPEAKER[who][0]}`;
    $('speaker').textContent = SPEAKER[who][1];
  }
  const slot = w / BARS;
  const bw = Math.max(2, slot * 0.5);
  g.fillStyle = who === 'agent' ? '#c2410c' : who === 'user' ? '#15803d' : '#d6cbbf';
  for (let i = 0; i < BARS; i++) {
    const dist = Math.abs(i - (BARS - 1) / 2) / (BARS / 2); // 0 in the middle, 1 at the edges
    const v = who === 'idle' ? 0 : top.d[Math.floor(dist * top.d.length * 0.45)] / 255;
    bars[i] += (v * (1 - dist * 0.35) - bars[i]) * 0.3;
    const bh = Math.max(bw, bars[i] * h);
    g.beginPath();
    g.roundRect(i * slot + (slot - bw) / 2, (h - bh) / 2, bw, bh, bw / 2);
    g.fill();
  }
  raf = requestAnimationFrame(draw);
}

function sendFullForm() {
  const msg = { items: cart.items, fulfillment: cart.fulfillment, customer: cart.customer };
  room?.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(msg)), { reliable: true, topic: 'order-form' });
}

function applyAgentState(msg) {
  cart.items = msg.items;
  cart.fulfillment = msg.fulfillment;
  cart.customer = { ...cart.customer, ...msg.customer };
  quote = msg.quote;
  quoteError = '';
  localStorage.setItem('cart', JSON.stringify(cart));
  if (msg.order) { orderPlaced(msg.order); scheduleHangup(); } else renderCart();
}

// After the backend saves a voice order (msg.order only exists then), let the agent finish
// saying the order number, then hang up and show the confirmation on the page.
let hangup = null; // { spoke, timer } while waiting to hang up
function scheduleHangup() {
  if (hangup || !room) return;
  hangup = { spoke: false, timer: setTimeout(finishCall, 20000) }; // fallback if the agent never speaks
}
async function finishCall() {
  await endVoice();
  $('placed').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('placed').focus();
}

// The agent reports that speech or the AI model stopped working: hang up and point to the order form.
async function voiceFailed() {
  await endVoice();
  const n = $('voice-notice');
  n.innerHTML = 'Sorry, voice ordering isn’t available right now. Please use the order form below — your cart is kept. <button class="icon-btn" aria-label="Dismiss">✕</button>';
  n.hidden = false;
  n.focus();
}
$('voice-notice').addEventListener('click', (e) => { if (e.target.matches('button')) $('voice-notice').hidden = true; });

function agentStateChanged(state) {
  if (!state) return;
  agentState = state;
  if (room?.localParticipant.isMicrophoneEnabled) setStatus(AGENT_STATES[state] ?? state, state);
  if (!hangup) return;
  if (state === 'speaking') hangup.spoke = true;
  if (state === 'listening' && hangup.spoke) { clearTimeout(hangup.timer); hangup.timer = setTimeout(finishCall, 600); } // let the last words play out
}

async function startVoice() {
  if (room) { dialog.showModal(); return; }
  dialog.showModal();
  $('voice-notice').hidden = true;
  $('transcript').innerHTML = HINT;
  if (!raf) requestAnimationFrame(() => { if (!raf && dialog.open) draw(); }); // idle bars until audio arrives
  $('order-pane').open = !matchMedia('(max-width: 700px)').matches; // on phones the order folds into one line
  $('call-time').textContent = '';
  lastOrder = null;
  renderSummary();
  setStatus('Connecting…');
  try {
    const res = await fetch('/api/token', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);

    room = new Room({ adaptiveStream: true, dynacast: true });
    const segments = new Map();
    room.registerTextStreamHandler('lk.transcription', async (reader, participant) => {
      const id = reader.info.attributes?.['lk.segment_id'] ?? reader.info.id;
      const who = participant.identity === room.localParticipant.identity ? 'user' : 'agent';
      const el = segments.get(id) ?? segments.set(id, bubble(who)).get(id);
      let text = '';
      for await (const chunk of reader) {
        text += chunk;
        el.textContent = text; // each stream carries the segment's full text so far
        $('transcript').scrollTop = $('transcript').scrollHeight;
      }
    });
    room.on(RoomEvent.DataReceived, (payload, _p, _k, topic) => {
      if (topic !== 'order') return;
      const msg = JSON.parse(new TextDecoder().decode(payload));
      if (msg.type === 'sync') sendFullForm();
      if (msg.type === 'state') applyAgentState(msg);
      if (msg.type === 'error') voiceFailed();
    });
    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind !== Track.Kind.Audio) return;
      document.body.append(track.attach());
      analyse('agent', track.mediaStreamTrack);
    });
    room.on(RoomEvent.ParticipantAttributesChanged, (changedAttrs) => agentStateChanged(changedAttrs['lk.agent.state']));
    room.on(RoomEvent.ParticipantConnected, (p) => agentStateChanged(p.attributes['lk.agent.state'] ?? 'initializing'));
    room.on(RoomEvent.Disconnected, () => endVoice());

    await room.connect(data.serverUrl, data.token);
    const t0 = Date.now();
    const tick = () => { const s = Math.floor((Date.now() - t0) / 1000); $('call-time').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
    tick();
    callTimer = setInterval(tick, 1000);
    await room.localParticipant.setMicrophoneEnabled(true);
    await room.startAudio();
    const mic = room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
    if (mic) analyse('user', mic.mediaStreamTrack);
    const agent = [...room.remoteParticipants.values()][0];
    if (agent) agentStateChanged(agent.attributes['lk.agent.state'] ?? 'initializing'); else setStatus('Waiting for the assistant…');
  } catch (e) {
    setStatus(e.name === 'NotAllowedError' ? 'Microphone access is needed to order by voice.' : `Could not start: ${e.message}`);
    const r = room;
    room = null;
    await r?.disconnect();
  }
}

/** Hang up: leave the room, release the microphone and audio, close the modal. Saved orders stay saved. */
async function endVoice() {
  const r = room;
  room = null;
  clearTimeout(hangup?.timer);
  hangup = null;
  clearInterval(callTimer);
  clearTimeout(sendTimer);
  cancelAnimationFrame(raf);
  raf = 0;
  for (const k of Object.keys(analysers)) delete analysers[k];
  bars.fill(0);
  speaker = '';
  audioCtx?.close();
  audioCtx = null;
  document.querySelectorAll('body > audio').forEach((a) => a.remove());
  $('voice-mute').textContent = '🎙️ Mute';
  $('voice-mute').setAttribute('aria-pressed', 'false');
  if (dialog.open) dialog.close();
  await r?.disconnect(true); // true = stop local tracks, which turns the microphone off
}

document.querySelectorAll('[data-open-voice]').forEach((b) => b.addEventListener('click', startVoice));
$('voice-end').addEventListener('click', endVoice);
$('voice-close').addEventListener('click', endVoice);
dialog.addEventListener('close', () => { if (room) endVoice(); }); // Esc key
$('voice-mute').addEventListener('click', async (e) => {
  if (!room) return;
  const wasOn = room.localParticipant.isMicrophoneEnabled;
  await room.localParticipant.setMicrophoneEnabled(!wasOn);
  e.target.textContent = wasOn ? '🔇 Unmute' : '🎙️ Mute';
  e.target.setAttribute('aria-pressed', String(wasOn));
  if (wasOn) setStatus('Microphone muted', 'muted'); else setStatus(AGENT_STATES[agentState] ?? '', agentState);
});

loadMenu().then(() => changed());
