# LAKOUBOLET — Live Lottery Results (fixed rebuild)

Replacement for the two ChatGPT Sites
`lakoubolet-live-results.jewom509.chatgpt.site` and
`lakoubolet-admin-center.jewom509.chatgpt.site`.

Same public page design, languages (EN / FR / HT), Telegram link, donate page,
and `/api/results` contract — but with working **live** data for all
20 daily draws: NY Numbers/Win 4, FL Pick 3/Pick 4, GA Cash 3/Cash 4,
NJ Pick 3/Pick 4, QC La Quotidienne 3/4.

## What was actually broken (verified Dec 22, 2026, ~10:40 PM ET)

| Draw | Old site | Truth |
|---|---|---|
| FL Pick 3/4 midday + evening | **0/4, blank all evening** | Florida Lottery's own site already had them (574 / 662, 9982 / 3333). The old feed relied on DrawAnalytics for Florida, which updates **next morning (~11:00 UTC)** — a full day late. |
| NY evening (10:30 PM) | blank at 10:40 PM | DrawAnalytics published 517 / 5170 at 10:45 PM ET. Works, but only if the server polls after the draw. |
| GA, NJ midday | OK | DrawAnalytics, ~15 min after each draw. |
| QC (10:30 PM cutoff) | blank | Loto-Québec publishes late (“Complete results to come” at 10:54 PM). No live API in the old stack except a paid RapidAPI. |
| History | only ~Dec 16–22 served | Nothing persisted the 30-day window reliably. |

## The fix

* **Florida → official Florida Lottery API** (`apim-website-prod-eastus.azure-api.net/drawgamesapp/searchgames`, game ids 104/108) — live within minutes, authoritative. DrawAnalytics is now only a low-tier fallback for FL.
* **New York → DrawAnalytics live** (minutes after the draw) **+ NY Open Data official** (`hsys-3def`) which confirms/upgrades the source label next day. Leading zeros padded (Socrata drops them: `892` → `0892`).
* **NJ → official NJ Lottery API** (`njlottery.com/api/v2/draw-games/draws`, game names must be title-case `"Pick 3,Pick 4"`). Tonight's evening draw (10:57 PM) was published officially by 11:07 PM: **704 / 6537**.
* **GA → official Georgia Lottery vendor API** (`gas-v2.p1.awc.lotteryservices.net`, same response shape; requires the public `x-esa-api-key` header galottery.com sends to every browser + `x-user-agent: portal`; override with `GA_ESA_API_KEY` if Georgia ever rotates it). Tonight's GA numbers matched DrawAnalytics exactly before the source label upgraded to official.
* **DrawAnalytics is now only a fallback** (tier 50) for GA/NJ if an official API changes, and the live feed for NY until NY Open Data confirms. Its own latency is ~15 min (midday) to ~30 min (evening) — the server polls every 20 s in draw windows so it catches publications within a minute. For instant numbers at any time, enter them in `/admin` — manual entries win instantly.
* **QC → Loto-Québec official results page** (polls until published) **+ official history backfill** via `?date=YYYY-MM-DD` (verified Dec 23 2026: full 30-day history, leading zeros preserved, cached 6 h per date) + Lottizen CSV as an extra low-tier backfill + **admin manual entry** as the guaranteed path (see below).
* **Fast polling in draw windows:** every 20 s from draw−2 min to draw+20 min ET, otherwise every 60 s. Public page polls every 30 s and on focus/visibility.
* **Persistence:** every accepted result is saved to `data/results.json` (90 days kept). On a fresh deploy the server re-seeds the last 30 days from the sources automatically, so history rebuilds by itself.
* **Conflict rules (`ingest` in `server.mjs`):** manual (100) > official (90) > DrawAnalytics (50) > history CSV (30). A higher-tier disagreement replaces the result and marks it `corrected`; a lower-tier disagreement is ignored. Manual admin entries always win.

## Run it (anywhere Node ≥ 18 runs — zero dependencies, no `npm install`)

```sh
# 1. Set a long random admin token (REQUIRED before publishing)
#    Windows PowerShell:  $env:ADMIN_TOKEN = "your-long-random-secret"
#    macOS/Linux:         export ADMIN_TOKEN="your-long-random-secret"
node server.mjs          # http://localhost:8080/
```

* Public page: `/` · Donate: `/donate` · **Admin Center: `/admin`**
* API: `/api/results` (same JSON contract as the old site), `/api/healthz`

Env vars: `PORT` (default `8080`), `ADMIN_TOKEN` (see `.env.example`).
**Without `ADMIN_TOKEN` the server warns and uses a public default token — do not publish like that.**

## Publishing

### Option A — any Node host (verified path)
Upload this whole folder to any always-on Node host (or a small VPS / Render / Railway / Fly.io), set `ADMIN_TOKEN` + `PORT`, run `node server.mjs`. Done — `/` is the live page, `/admin` is the admin center.

### Option B — update the ChatGPT Sites
Your two sites were built in ChatGPT; the `jewom509` account owns them. In ChatGPT, open each LAKOUBOLET Site project and replace its files with this project (`server.mjs` + `src/` = server code, `public/` = the public site, `admin/index.html` = served at `/admin`), set a secret named `ADMIN_TOKEN`, then republish. A ready-to-paste instruction for the ChatGPT Sites editor:

> Update this site using the attached `lakoubolet-live` project. `server.mjs` and `src/` (lib.mjs, sources.mjs) are the server; keep the existing `/api/results` JSON shape exactly. `public/` is the static site (index, donate, sw.js v10, manifest, assets, icons). Serve `admin/index.html` at `/admin`. Sources run server-side: Florida Lottery official APIM, NY Open Data Socrata `hsys-3def`, NJ Lottery official API (`game-names=Pick+3,Pick+4` title-case), Georgia Lottery vendor API (`gas-v2.p1.awc.lotteryservices.net`, public `x-esa-api-key` website header, overridable via `GA_ESA_API_KEY`), DrawAnalytics `/api/{state}/drawings?game=…` (fallback + NY live), Loto-Québec results page, Lottizen Québec CSVs. Poll every 20s in draw windows, 60s otherwise; persist results to disk. Set the `ADMIN_TOKEN` secret (ask me if missing) and republish both sites: live-results serves `/` + `/api/results`, admin-center should point admins to `/admin` on the live-results deployment (log in there with the token).

After publishing, verify:
1. `https://<your-site>/api/results` returns JSON with `today` = today’s ET date.
2. The homepage shows “Live feed” and today’s count rising after each draw time (ET): GA 12:29 PM, NJ 12:59, FL 1:30, NY 2:30, GA 6:59, FL 9:45, NY 10:30, QC ~10:30+, NJ 10:57, GA night 11:34.
3. `/admin` → log in with `ADMIN_TOKEN` → “Today's draws” checklist + source health all `ok`.

## Telegram announcements (optional)

When `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` (e.g. `@Lakoubolet`) are set, every newly verified draw from the last hour is posted to the channel:

```
LAKOUBOLET · FL Pick 3 · Evening
Dec 22, 2026: 6 6 2
```

Corrections are posted with `(CORRECTED)`. Sent draws are logged to `data/telegram-sent.json` so nothing is posted twice; after a redeploy the one-hour window prevents re-posting history. The bot must be an administrator of the channel. Use **Send Telegram test** in `/admin` to verify. If the variables are missing, announcements are simply off.

## Admin Center (`/admin`) — especially for Québec

Log in with the `ADMIN_TOKEN`. You get:

* **Today's 20-draw checklist** — result + source, or “not yet”.
* **Source health** — last OK time and errors per upstream source.
* **Manual entry / correction** — pick jurisdiction/game/session/date, type the numbers (`574` or `5-7-4`). It goes live on the public page instantly and overrides any automatic source. Deleting an override restores the automatic value.
* **Refresh all sources now** button.

Québec routine: after the 10:30 PM ET cutoff, if QC still shows “not yet” in the checklist, open Loto-Québec’s Quotidienne results (or a retailer/announcement), enter Q3 and Q4 numbers manually. The automatic scrape will keep trying and will not overwrite your manual numbers afterwards (tier 100 wins). The public page labels them “Admin-confirmed”.

## Files

```
server.mjs            HTTP server, store, ingest rules, /api/results, /api/admin/*, refresh loop
src/lib.mjs           ET dates, the 20-draw schedule, validation
src/sources.mjs       FL official APIM · NY Open Data · NJ official · GA official (vendor API) · DrawAnalytics fallback · Loto-Québec scrape · Lottizen CSV
public/index.html     public live page (HT/FR/EN, Telegram, install, copy results) — polls every 30s
public/donate.html    support page            public/sw.js  service worker (shell v10)
public/assets, icons  logo, flags, signature, QR, app icons (copied from the live site)
admin/index.html      Admin Center page (token login, checklist, manual entry, source health)
data/                 runtime only: results.json + overrides.json (created automatically; safe to delete — history re-seeds)
```

## Notes & limits

* DrawAnalytics has no public API key/documented SLA; its `/api/{state}/drawings` endpoints are what its own website calls. It is now only a fallback for GA/NJ and the live feed for NY (NY Open Data confirms next day; FL/NJ/QC are official-primary and unaffected if DrawAnalytics changes).
* Georgia's vendor API key (`x-esa-api-key`) is the public website key galottery.com sends to every browser; it is embedded in `src/sources.mjs` with a `GA_ESA_API_KEY` env override. If Georgia rotates it, that source will error in Admin → Source health, DrawAnalytics covers GA automatically, and setting the new key + restart restores the official feed.
* Florida’s APIM needs the `x-partner: web` header + `Origin: https://floridalottery.com` (already in `sources.mjs`). No key.
* All dates are **Eastern** (`America/New_York`). The public API’s `today` flips at midnight ET.
* Independent results service — the page already says “Check the official lottery before relying on any result.” Keep that.
