const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rs = (n) => `Rs ${Number(n).toLocaleString('en-PK')}`;
const STATUSES = { pending: 'Pending', confirmed: 'Confirmed', preparing: 'Preparing', completed: 'Completed', cancelled: 'Cancelled' };
const ACTIVE = ['pending', 'confirmed', 'preparing'];
const when = (iso) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

let key = sessionStorage.getItem('adminKey');
let tab = 'orders';
let orders = [];
let seen = null; // order ids already shown, to highlight new arrivals
let known = null; // order ids already fetched, to chime once per new order

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const data = await res.json();
  if (res.status === 401) { logout(data.error); throw new Error(data.error); }
  if (!res.ok) throw new Error(data.error);
  return data;
}

// ---------- Sound alert ----------
let audio = null;
let soundOn = localStorage.getItem('orderSound') === 'on';
// Browsers only allow sound after a click on the page, so the AudioContext is created from a click.
function unlockSound() {
  audio ??= new AudioContext();
  return audio.resume();
}
function chime() {
  if (!soundOn || audio?.state !== 'running') return;
  const t = audio.currentTime;
  [880, 1320, 880, 1320].forEach((freq, i) => {
    const start = t + i * 0.18;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.5, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.16);
    osc.connect(gain).connect(audio.destination);
    osc.start(start);
    osc.stop(start + 0.17);
  });
}
function renderSound() {
  const ready = soundOn && audio?.state === 'running';
  $('sound').textContent = !soundOn ? '🔕 Sound off' : ready ? '🔔 Sound on' : '🔔 Click to enable sound';
  $('sound').setAttribute('aria-pressed', String(soundOn));
  $('sound').classList.toggle('chip-warn', soundOn && !ready);
}
$('sound').addEventListener('click', async () => {
  const ready = soundOn && audio?.state === 'running';
  soundOn = !ready; // a click while waiting for unlock turns sound on, not off
  localStorage.setItem('orderSound', soundOn ? 'on' : 'off');
  if (soundOn) { await unlockSound(); chime(); } // test chime
  renderSound();
});
// Any click on the page unlocks sound if staff left it on last time.
document.addEventListener('click', () => { if (soundOn && audio?.state !== 'running') unlockSound().then(renderSound); });

// ---------- Orders ----------
const lineText = (l) => `${l.quantity} × ${esc(l.name)}${l.variation ? ` (${esc(l.variation)})` : ''}${l.addons.length ? `<small> + ${l.addons.map(esc).join(', ')}</small>` : ''}${l.note ? `<small class="inote"> “${esc(l.note)}”</small>` : ''}`;
const statusSelect = (o) => `<select data-id="${o.id}" aria-label="Status of ${o.orderNumber}">${Object.entries(STATUSES).map(([v, t]) => `<option value="${v}" ${v === o.status ? 'selected' : ''}>${t}</option>`).join('')}</select>`;
const NEXT = { pending: ['confirmed', 'Confirm order'], confirmed: ['preparing', 'Start preparing'], preparing: ['completed', 'Mark completed'] };
const TABS = [['active', 'Active'], ['pending', 'Pending'], ['confirmed', 'Confirmed'], ['preparing', 'Preparing'], ['completed', 'Completed'], ['cancelled', 'Cancelled'], ['all', 'All']];
let statusFilter = localStorage.getItem('orders:status-filter') ?? 'active';
if (!TABS.some(([v]) => v === statusFilter)) statusFilter = 'active';
const isToday = (iso) => new Date(iso).toDateString() === new Date().toDateString();
/** "just now", "12 min ago", "18:34" today, else the date. */
function ago(iso) {
  const min = Math.floor((Date.now() - new Date(iso)) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  return isToday(iso) ? new Date(iso).toLocaleTimeString([], { timeStyle: 'short' }) : new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short' });
}
const matchStatus = (o, st) => st === 'all' || (st === 'active' ? ACTIVE.includes(o.status) : o.status === st);

function filtered() {
  const q = $('search').value.trim().toLowerCase();
  const src = $('source-filter').value;
  return orders.filter((o) => matchStatus(o, statusFilter)
    && (src === 'all' || o.source === src)
    && (!q || [o.orderNumber, o.customer.name, o.customer.phone, o.customer.address, ...o.lines.map((l) => l.name)].some((f) => f?.toLowerCase().includes(q))));
}

function renderKpis() {
  const today = orders.filter((o) => isToday(o.createdAt) && o.status !== 'cancelled');
  const n = (st) => orders.filter((o) => o.status === st).length;
  const kpi = (label, value, cls = '') => `<div class="kpi ${cls}"><span>${label}</span><strong>${value}</strong></div>`;
  $('kpis').innerHTML = kpi('Needs confirming', n('pending'), n('pending') ? 'kpi-alert' : '')
    + kpi('In the kitchen', n('confirmed') + n('preparing'))
    + kpi("Today's orders", today.length)
    + kpi("Today's sales", rs(today.reduce((sum, o) => sum + o.total, 0)));
  $('status-tabs').innerHTML = TABS.map(([v, t]) => `<button class="btn chip" data-status="${v}" aria-pressed="${v === statusFilter}">${t} <span class="n">${orders.filter((o) => matchStatus(o, v)).length}</span></button>`).join('');
}

function orderCard(o) {
  const next = NEXT[o.status];
  return `
    <article class="order status-${o.status} ${seen && !seen.has(o.id) ? 'arrived' : ''}">
      <header>
        <div class="oid"><strong>${o.orderNumber}</strong> <span class="spill spill-${o.status}">${STATUSES[o.status]}</span></div>
        <time datetime="${o.createdAt}" title="${when(o.createdAt)}">${ago(o.createdAt)}</time>
      </header>
      <div class="meta"><span class="badge">${o.source === 'voice' ? '🎙️ Voice' : '🌐 Web'}</span><span class="badge">${o.fulfillment === 'pickup' ? '🛍️ Pickup' : '🛵 Delivery'}</span>${o.customer.notes ? '<span class="badge badge-note">📝 Note</span>' : ''}</div>
      <div class="cust"><strong><bdi>${esc(o.customer.name)}</bdi></strong> · <a href="tel:${esc(o.customer.phone)}">${esc(o.customer.phone)}</a>
        ${o.fulfillment === 'delivery' ? `<div class="addr" dir="auto" title="${esc(o.customer.address)}">📍 ${esc(o.customer.address)}</div>` : ''}</div>
      <ul class="lines">${o.lines.map((l) => `<li><span>${lineText(l)}</span><span>${rs(l.lineTotal)}</span></li>`).join('')}</ul>
      <div class="order-total"><span>Total</span><strong>${rs(o.total)}</strong></div>
      <div class="order-actions">
        ${next ? `<button class="btn btn-solid" data-id="${o.id}" data-next="${next[0]}">${next[1]}</button>` : ''}
        <button class="btn" data-details="${o.id}">Details</button>
      </div>
    </article>`;
}

function renderOrders() {
  const shown = filtered();
  const pending = orders.filter((o) => o.status === 'pending').length;
  document.title = `${pending ? `(${pending}) ` : ''}Orders — Dastarkhwan Kitchen`;
  $('count').textContent = `${shown.length} of ${orders.length} orders`;
  renderKpis();
  $('orders').innerHTML = shown.length ? shown.map(orderCard).join('')
    : `<p class="muted empty">${orders.length ? 'No orders match these filters.' : 'No orders yet. New orders appear here by themselves.'}</p>`;
  seen = new Set(orders.map((o) => o.id));
}

function openDetails(id) {
  const o = orders.find((x) => x.id === id);
  if (!o) return;
  $('details-title').innerHTML = `${o.orderNumber} <span class="spill spill-${o.status}">${STATUSES[o.status]}</span>`;
  $('details-body').innerHTML = `
    <dl class="dl">
      <dt>Placed</dt><dd>${when(o.createdAt)} · ${o.source === 'voice' ? 'Voice assistant' : 'Website form'}</dd>
      <dt>Customer</dt><dd><bdi>${esc(o.customer.name)}</bdi></dd>
      <dt>Phone</dt><dd><a href="tel:${esc(o.customer.phone)}">${esc(o.customer.phone)}</a></dd>
      <dt>${o.fulfillment === 'pickup' ? 'Pickup' : 'Delivery to'}</dt><dd dir="auto">${o.fulfillment === 'pickup' ? 'Customer will collect' : esc(o.customer.address)}</dd>
      ${o.customer.notes ? `<dt>Notes</dt><dd class="note" dir="auto">${esc(o.customer.notes)}</dd>` : ''}
    </dl>
    <table class="detail-lines">
      <thead><tr><th>Item</th><th>Qty</th><th>Each</th><th>Total</th></tr></thead>
      <tbody>${o.lines.map((l) => `<tr><td>${esc(l.name)}<div class="sub">${[l.variation, ...l.addons].filter(Boolean).map(esc).join(' · ')}${l.note ? ` · “${esc(l.note)}”` : ''}</div></td><td>${l.quantity}</td><td>${rs(l.unitPrice)}</td><td>${rs(l.lineTotal)}</td></tr>`).join('')}</tbody>
      <tfoot>
        <tr><td colspan="3">Subtotal</td><td>${rs(o.subtotal)}</td></tr>
        ${o.discount ? `<tr class="disc"><td colspan="3">${esc(o.offer?.title ?? 'Discount')}</td><td>−${rs(o.discount)}</td></tr>` : ''}
        <tr><td colspan="3">${o.fulfillment === 'pickup' ? 'Pickup' : 'Delivery'}</td><td>${o.deliveryFee ? rs(o.deliveryFee) : 'Free'}</td></tr>
        <tr><td colspan="3">Tax</td><td>${rs(o.tax)}</td></tr>
        <tr class="grand"><td colspan="3">Total</td><td>${rs(o.total)}</td></tr>
      </tfoot>
    </table>
    <label class="status-select">Status ${statusSelect(o)}</label>`;
  if (!$('details').open) $('details').showModal();
}

async function setStatus(id, status, control) {
  control.disabled = true;
  try {
    await api(`/api/admin/orders/${id}/status`, { status });
  } catch (err) {
    alert(`Could not update status: ${err.message}`);
  }
  await refresh();
  if ($('details').open) openDetails(id);
}

async function refresh() {
  if (!key) return;
  try {
    orders = (await api('/api/admin/orders')).orders;
    const arrived = known && orders.some((o) => !known.has(o.id));
    known = new Set(orders.map((o) => o.id));
    if (arrived) chime();
    renderOrders();
    $('updated').textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch (e) {
    $('updated').textContent = `Could not refresh: ${e.message}`;
  }
}

// ---------- Menu & offers ----------
// Toggles save at once; prices save with the card's Save button, which is enabled only after a price changes.
const priceField = (attrs, value, label) => `<label class="pfield"><span>${esc(label)}</span>
  <span class="rs-input"><span aria-hidden="true">Rs</span><input type="number" inputmode="numeric" min="0" step="1" required ${attrs} value="${value}" data-was="${value}"></span></label>`;
const toggle = (name, checked, label) => `<label class="toggle"><input type="checkbox" role="switch" name="${name}" ${checked ? 'checked' : ''}><span>${label}</span></label>`;
const offerMeta = (o) => [o.minSubtotal ? `Min. order ${rs(o.minSubtotal)}` : 'Any order', o.fulfillment === 'pickup' ? 'Pickup only' : o.fulfillment === 'delivery' ? 'Delivery only' : 'Delivery & pickup'].join(' · ');

function productCard(p) {
  const sizes = p.variations.length ? p.variations.map((v) => priceField(`data-var="${esc(v.id)}"`, v.price, v.name)).join('') : priceField('name="price"', p.price, 'Per item');
  return `
    <form class="pcard ${p.available ? '' : 'sold-out'}" data-product="${esc(p.id)}">
      <div class="pcard-head">
        <div><div class="cat">${esc(p.category)}</div><strong>${esc(p.name)}</strong> <span class="ur" dir="rtl" lang="ur">${esc(p.nameUr)}</span></div>
        <div class="pills"><span class="pill pill-out">Sold out</span><span class="pill pill-pop" ${p.popular ? '' : 'hidden'}>★ Popular</span></div>
      </div>
      <div class="pcard-toggles">${toggle('available', p.available, 'Available')}${toggle('popular', p.popular, 'Popular')}</div>
      <fieldset class="pgroup"><legend>${p.variations.length ? 'Sizes' : 'Price'}</legend><div class="pfields">${sizes}</div></fieldset>
      ${p.addons.length ? `<fieldset class="pgroup"><legend>Add-ons</legend><div class="pfields">${p.addons.map((a) => priceField(`data-addon="${esc(a.id)}"`, a.price, a.name)).join('')}</div></fieldset>` : ''}
      <div class="pcard-foot"><span class="saved" role="status"></span><button class="btn btn-solid" type="submit" disabled>Save prices</button></div>
    </form>`;
}

function renderStats(products, offers) {
  const n = (f) => products.filter(f).length;
  $('menu-stats').innerHTML = [`${products.length} dishes`, `${n((p) => p.available)} available`, `${n((p) => !p.available)} sold out`, `${n((p) => p.popular)} popular`, `${offers.filter((o) => o.active).length} of ${offers.length} offers on`]
    .map((t) => `<span class="stat">${t}</span>`).join('');
}

let adminMenu = { products: [], offers: [] };
async function loadMenuAdmin() {
  adminMenu = await api('/api/admin/menu');
  const { products, offers } = adminMenu;
  $('offers-admin').innerHTML = offers.map((o) => `
    <div class="ocard ${o.active ? 'on' : ''}">
      <div><strong>${esc(o.title)}</strong><div class="ur ur-block" dir="rtl" lang="ur">${esc(o.titleUr)}</div><div class="sub">${offerMeta(o)}</div></div>
      <label class="toggle"><input type="checkbox" role="switch" data-offer="${esc(o.id)}" ${o.active ? 'checked' : ''}><span>${o.active ? 'On' : 'Off'}</span></label>
    </div>`).join('');
  $('menu-admin').innerHTML = products.map(productCard).join(''); // already in menu (category) order
  renderStats(products, offers);
}

const flash = (form, text, ok = true) => {
  const el = form.querySelector('.saved');
  el.textContent = text;
  el.classList.toggle('err', !ok);
  clearTimeout(el.timer);
  if (ok) el.timer = setTimeout(() => { el.textContent = ''; }, 2500);
};
const syncProduct = (updated) => {
  adminMenu.products = adminMenu.products.map((p) => (p.id === updated.id ? updated : p));
  renderStats(adminMenu.products, adminMenu.offers);
};

$('menu-admin').addEventListener('input', (e) => {
  const f = e.target.form;
  if (!f || e.target.type !== 'number') return;
  const dirty = [...f.querySelectorAll('input[type=number]')].some((i) => i.value !== i.dataset.was);
  f.querySelector('[type=submit]').disabled = !dirty;
  f.classList.toggle('dirty', dirty);
});

$('menu-admin').addEventListener('change', async (e) => {
  const box = e.target;
  if (box.type !== 'checkbox') return;
  const f = box.form;
  try {
    const product = await api(`/api/admin/products/${f.dataset.product}`, { [box.name]: box.checked });
    f.classList.toggle('sold-out', !product.available);
    f.querySelector('.pill-pop').hidden = !product.popular;
    syncProduct(product);
    flash(f, 'Saved ✓');
  } catch (err) {
    box.checked = !box.checked;
    flash(f, err.message, false);
  }
});

$('menu-admin').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const btn = f.querySelector('[type=submit]');
  const int = (i) => Number(i.value);
  const body = {
    variationPrices: Object.fromEntries([...f.querySelectorAll('[data-var]')].map((i) => [i.dataset.var, int(i)])),
    addonPrices: Object.fromEntries([...f.querySelectorAll('[data-addon]')].map((i) => [i.dataset.addon, int(i)])),
  };
  if (f.elements.price) body.price = int(f.elements.price);
  btn.disabled = true;
  try {
    const product = await api(`/api/admin/products/${f.dataset.product}`, body);
    f.querySelectorAll('input[type=number]').forEach((i) => { i.dataset.was = i.value; });
    f.classList.remove('dirty');
    syncProduct(product);
    flash(f, 'Prices saved ✓');
  } catch (err) {
    btn.disabled = false;
    flash(f, err.message, false);
  }
});

$('offers-admin').addEventListener('change', async (e) => {
  const box = e.target;
  const label = box.nextElementSibling;
  try {
    await api(`/api/admin/offers/${box.dataset.offer}`, { active: box.checked });
    adminMenu.offers = adminMenu.offers.map((o) => (o.id === box.dataset.offer ? { ...o, active: box.checked } : o));
    renderStats(adminMenu.products, adminMenu.offers);
  } catch (err) { alert(err.message); box.checked = !box.checked; }
  label.textContent = box.checked ? 'On' : 'Off';
  box.closest('.ocard').classList.toggle('on', box.checked);
});

// ---------- Login, tabs, wiring ----------
function show() {
  $('login').hidden = !!key;
  $('tab-orders').hidden = !key || tab !== 'orders';
  $('tab-menu').hidden = !key || tab !== 'menu';
  document.querySelectorAll('[data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
}

function logout(msg = '') {
  key = null;
  sessionStorage.removeItem('adminKey');
  orders = [];
  seen = null;
  known = null;
  show();
  $('login-error').textContent = msg;
  $('key').focus();
}

$('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  key = $('key').value.trim();
  sessionStorage.setItem('adminKey', key);
  $('login-error').textContent = '';
  show();
  if (soundOn) await unlockSound();
  renderSound();
  await refresh();
});
$('logout').addEventListener('click', () => logout());
document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => {
  tab = b.dataset.tab;
  show();
  if (tab === 'menu') loadMenuAdmin().catch((err) => { $('menu-admin').textContent = err.message; });
}));
// Filters: some browsers only send 'change' for dropdowns, so listen to both. Choices survive a reload.
$('source-filter').value = localStorage.getItem('orders:source-filter') ?? 'all';
for (const ev of ['input', 'change']) {
  $('search').addEventListener(ev, renderOrders);
  $('source-filter').addEventListener(ev, () => { localStorage.setItem('orders:source-filter', $('source-filter').value); renderOrders(); });
}
$('status-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-status]');
  if (!b) return;
  statusFilter = b.dataset.status;
  localStorage.setItem('orders:status-filter', statusFilter);
  renderOrders();
});
$('orders').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b?.dataset.next) setStatus(Number(b.dataset.id), b.dataset.next, b);
  if (b?.dataset.details) openDetails(Number(b.dataset.details));
});
$('details-body').addEventListener('change', (e) => { if (e.target.matches('select[data-id]')) setStatus(Number(e.target.dataset.id), e.target.value, e.target); });
$('details-close').addEventListener('click', () => $('details').close());

show();
renderSound();
refresh();
setInterval(refresh, 5000);
