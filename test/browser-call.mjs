// Real call through LiveKit Cloud from headless Chrome with a simulated microphone.
// Needs the website (npm start) and the agent (npm run agent) running. Run: npm run test:call
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const SITE = process.env.SITE_URL ?? 'http://localhost:3000/';
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9333;
const profile = mkdtempSync(join(tmpdir(), 'call-test-'));
const chrome = spawn(CHROME, ['--headless=new', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
  '--autoplay-policy=no-user-gesture-required', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    target = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page')).catch(() => null);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); pending.get(m.id)?.(m); });
  const cdp = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
  const js = async (expression) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'page error');
    return r.result.result.value;
  };
  const waitFor = async (expression, ms, what) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) if (await js(expression)) return;
    throw new Error(`timed out waiting for ${what}`);
  };

  await cdp('Page.enable');
  // Keep every microphone stream the page opens, to check it is released after the call.
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `window.__streams = []; const g = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => { const s = await g(c); window.__streams.push(s); return s; };` });
  await cdp('Runtime.enable');
  await cdp('Page.navigate', { url: SITE });
  await waitFor("document.querySelectorAll('.item .add').length > 0", 10000, 'menu');
  await js("localStorage.removeItem('cart'); document.querySelector('.item .add').click()");
  await waitFor("document.querySelectorAll('.cart-line').length === 1 && !!document.querySelector('#totals table')", 5000, 'item in cart');
  console.log('✔ menu loaded and an item added to the cart from the page');

  const t0 = Date.now();
  await js("document.querySelector('[data-open-voice]').click()");
  await waitFor("document.getElementById('voice').open", 3000, 'voice modal');
  await waitFor("[...document.querySelectorAll('.bubble.agent')].some((b) => b.textContent.length > 10)", 30000, 'agent greeting');
  const greet = await js("document.querySelector('.bubble.agent').textContent");
  console.log(`✔ agent joined and greeted after ${((Date.now() - t0) / 1000).toFixed(1)}s: ${greet}`);
  assert.match(greet, /السلام علیکم/);

  await waitFor("/listening|speaking|thinking/.test(document.getElementById('state-dot').className)", 15000, 'agent state indicator');
  console.log(`✔ state indicator: "${await js("document.getElementById('voice-status').textContent")}"`);
  const waveDrawn = await js(`(() => { const c = document.getElementById('wave'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; return d.some((v, i) => i % 4 === 3 && v > 0); })()`);
  assert.ok(waveDrawn, 'waveform drawn');
  console.log('✔ live waveform is drawing');
  assert.equal(await js("document.querySelectorAll('#summary .sum-lines li').length > 0"), true, 'order summary shows the cart');
  console.log('✔ order summary in the modal shows the cart built before the call');

  await js("document.getElementById('voice-mute').click()");
  await waitFor("document.getElementById('voice-status').textContent === 'Microphone muted'", 3000, 'mute');
  await js("document.getElementById('voice-mute').click()");
  console.log('✔ mute and unmute work');

  await js("document.getElementById('voice-end').click()");
  await waitFor("!document.getElementById('voice').open", 2000, 'modal to close');
  await waitFor("room === null && window.__streams.every((s) => s.getTracks().every((t) => t.readyState === 'ended'))", 5000, 'disconnect and microphone release');
  assert.equal(await js("document.querySelectorAll('body > audio').length"), 0, 'agent audio removed');
  assert.equal(await js("document.querySelectorAll('.cart-line').length"), 1, 'cart kept after the call');
  console.log('✔ End call closed the modal, left the LiveKit room, stopped the microphone and kept the cart');

  // Second call: once the backend has saved the order, the page hangs up by itself after the agent's last words.
  await js("document.querySelector('[data-open-voice]').click()");
  await waitFor("room?.state === 'connected'", 20000, 'second call to connect');
  await waitFor("room.localParticipant.isMicrophoneEnabled", 10000, 'microphone on');
  await js(`applyAgentState({ items: [], fulfillment: 'pickup', customer: { name: 'Test' }, quote: null,
    order: { orderNumber: 'ORD-TEST', total: 1234, lines: [], fulfillment: 'pickup', customer: { name: 'Test', phone: '03001234567' } } })`);
  assert.equal(await js("document.getElementById('voice').open"), true, 'still on the call while the agent speaks');
  await js("agentStateChanged('speaking')");
  await sleep(300);
  assert.equal(await js("document.getElementById('voice').open"), true, 'does not cut the agent off mid-sentence');
  await js("agentStateChanged('listening')");
  await waitFor("!document.getElementById('voice').open && room === null", 3000, 'automatic hang-up');
  await waitFor("window.__streams.every((s) => s.getTracks().every((t) => t.readyState === 'ended'))", 5000, 'microphone release');
  assert.equal(await js("document.querySelectorAll('body > audio').length"), 0, 'agent audio removed');
  assert.match(await js("document.getElementById('placed').hidden ? '' : document.getElementById('placed').textContent"), /ORD-TEST/);
  assert.equal(await js("document.activeElement.id"), 'placed', 'confirmation focused');
  console.log('✔ after the order was saved, the call ended by itself: modal closed, room left, microphone stopped, confirmation shown');

  console.log('\nBROWSER CALL TEST PASSED');
} catch (e) {
  console.error(`✖ ${e.message}`);
  process.exitCode = 1;
} finally {
  chrome.kill();
  await sleep(500); // let Chrome finish writing its profile before removing it
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
