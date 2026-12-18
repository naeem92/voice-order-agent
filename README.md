# Voice order agent (Urdu / English)

A restaurant website with a voice ordering assistant on LiveKit Cloud.

- **Voice:** the assistant greets with "Assalam-o-Alaikum", names the popular dishes and today's offer, and takes the order in Urdu, English or a mix: items, options, add-ons, per-item instructions, quantity changes, removals, delivery or pickup, name, phone and address. It reads back the items and total and places the order only after a clear yes.
- **Website:** menu with add-to-cart, cart and checkout form. During a call the cart and form stay in sync with the assistant both ways, and totals (offer discount, delivery, tax) are recalculated by the backend after every change.
- **`/orders` dashboard** (staff, admin key): live order list with sound alert, search, status and source filters, full order details, statuses Pending, Confirmed, Preparing, Completed, Cancelled. The **Menu & offers** tab edits prices, availability, popular dishes and offers; the website and calls in progress pick up changes within 10 seconds.

| File | What it does |
|---|---|
| `src/menu.js` | Sample menu, delivery fee and tax rate. Seeded into the database on first run. |
| `src/orders.js` | `priceOrder` and `validateCustomer`: the only place totals and customer checks happen. |
| `src/db.js` | SQLite tables `products` and `orders` (built into Node, no database server needed). |
| `server.js` | Website, menu/quote/order API and LiveKit access tokens. |
| `agent.js` | The LiveKit voice agent and its order tools. |
| `public/` | Menu page, voice-assistant pop-up, and the staff orders screen (`/orders`). |

## Run it locally

Needs Node 22.13 or newer.

```bash
npm install
cp .env.example .env      # fill in LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET, AGENT_API_KEY
npm start                 # website on http://localhost:3000
npm run agent             # in a second terminal: the voice agent, connected to your LiveKit Cloud project
```

Open http://localhost:3000, click **Order by voice** and allow the microphone.

Staff see incoming orders at http://localhost:3000/orders (log in with `ADMIN_KEY` from `.env`). The screen refreshes every 5 seconds and lets staff set each order to New, Preparing, Out for delivery, Delivered or Cancelled.

Speech-to-text, the language model and text-to-speech run on LiveKit Inference and are billed to your LiveKit Cloud project, so no OpenAI or Google keys are needed. Defaults:
`google/gemini-3.5-transcribe-live` (Urdu + English), `openai/gpt-4.1-mini`, `google/gemini-3.8-flash-tts`. Change them with `STT_MODEL`, `LLM_MODEL`, `TTS_MODEL` and `TTS_VOICE` in `.env`.

## Tests

```bash
npm test
```

`npm test` (no keys needed) checks pricing, offers and pickup, input validation, duplicate-order protection, the agent's tools end to end into the database, parallel tool calls, form-to-voice sync, live menu/price/offer edits, the dashboard API and migration of older databases.

```bash
npm run test:live   # real Urdu, English and mixed conversations with the production model (uses LiveKit Inference, a few cents)
npm run test:call   # real call from headless Chrome with a simulated microphone; needs npm start and npm run agent running
```

## Troubleshooting

**The assistant never speaks, and the page says voice ordering isn't available.** The agent log will show `LiveKit Inference refused the call (… 429): the project's AI credit quota is used up`. Speech recognition, the AI model and the voice all run on LiveKit Inference and are billed to your LiveKit project; when its credits run out, every request is refused. Fix: LiveKit Cloud → your project → Billing, upgrade the plan (or wait for the next billing cycle). No code change is needed; the next call works once credits are available.

## Changing the menu

Prices, availability, popular dishes and offers: use the **Menu & offers** tab on `/orders`. To add or remove dishes or options, edit the `products` table (or `src/menu.js` and delete `data/orders.db` to re-seed, which also deletes saved orders).

```bash
sqlite3 data/orders.db "UPDATE products SET available = 0 WHERE id = 'beef-pulao';"
```

## Deploying

1. **Website** (`server.js`): any Node host with a persistent disk for `data/orders.db`, served over HTTPS (browsers only allow microphone access on HTTPS). Set the same environment variables as `.env`.
2. **Agent** (`agent.js`): deploy to LiveKit Cloud with the LiveKit CLI (`lk agent create`, then `lk agent deploy` for updates). Set `BACKEND_URL` to the website's **public** URL, plus `AGENT_API_KEY`, as agent secrets.
3. The website asks LiveKit to send the agent named `assistant-1a87` (`LIVEKIT_AGENT_NAME`) into each call. Only one deployment should use that name. Retire or rename the existing `assistant-1a87` agent in the LiveKit console, otherwise calls are split between it and this one.
