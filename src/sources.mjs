// Live upstream sources. Each fetcher returns normalized candidates:
// { jurisdiction_code, game_code, game, draw_date, draw_session, winning_numbers, source, tier }
// Higher tier wins when numbers disagree (see ingest() in server.mjs).
//   official (90)  Florida Lottery APIM, NY Open Data, Loto-Québec results page
//   manual   (100) admin entries (stored separately, applied in server.mjs)
//   drawanalytics (50) live within minutes for NY / GA / NJ (but ~1 day late for FL — never trusted over FL official)
//   lottizen_history (30) Québec CSV backfill (dataset updated periodically, not live)

import { SCHEDULE, addDays, etDateKey, etTimeHMS, isDateStr, validNumbers } from "./lib.mjs";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

async function fetchText(url, headers = {}, timeoutMs = 15000) {
  // One retry: the official lottery APIs occasionally time out on a single call.
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
      if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).hostname}`);
      return await r.text();
    } catch (e) {
      if (attempt >= 2) throw e;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

async function fetchJson(url, headers = {}) {
  return JSON.parse(await fetchText(url, { Accept: "application/json", ...headers }));
}

function slot(jur, gameCode, session) {
  return SCHEDULE.find((s) => s.jurisdiction_code === jur && s.game_code === gameCode && s.draw_session === session);
}

function candidate(jur, gameCode, session, drawDate, numbers, source, tier) {
  const s = slot(jur, gameCode, session);
  if (!s || !isDateStr(drawDate)) return null;
  const winning = validNumbers(numbers, s.digit_count);
  if (!winning) return null;
  return {
    jurisdiction_code: jur, game_code: gameCode, game: s.game, draw_date: drawDate,
    draw_session: session, winning_numbers: winning, source, tier,
  };
}

// ---------------------------------------------------------------- Florida (official, live)
const FL_APIM = "https://apim-website-prod-eastus.azure-api.net/drawgamesapp/searchgames";
const FL_GAMES = [
  { gameCode: "pick3", id: 104 },
  { gameCode: "pick4", id: 108 },
];
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
function flDateParam(dateStr) {
  const [, m, d] = dateStr.split("-");
  return `${d}-${MONTHS[Number(m) - 1]}-${dateStr.slice(0, 4)}`;
}

async function fetchFloridaOfficial() {
  const today = etDateKey();
  const start = addDays(today, -30);
  const headers = {
    Accept: "application/json", "x-partner": "web",
    Origin: "https://floridalottery.com", Referer: "https://floridalottery.com/",
  };
  const out = [];
  for (const g of FL_GAMES) {
    const url = `${FL_APIM}?id=${g.id}&startDate=${flDateParam(start)}&endDate=${flDateParam(today)}`;
    const rows = await fetchJson(url, headers);
    if (!Array.isArray(rows)) throw new Error(`FL APIM ${g.gameCode}: unexpected shape`);
    for (const row of rows) {
      // DrawDate like "12/22/2026 12:00:00 AM"; DrawType MIDDAY | EVENING
      const m = /^(\d{2})\/(\d{2})\/(\d{4})/.exec(String(row.DrawDate || ""));
      if (!m) continue;
      const drawDate = `${m[3]}-${m[1]}-${m[2]}`;
      const session = String(row.DrawType || "").toLowerCase();
      const numbers = (row.DrawNumbers || [])
        .filter((n) => /^wn\d+$/.test(String(n.NumberType || "")))
        .sort((a, b) => a.NumberType.localeCompare(b.NumberType, undefined, { numeric: true }))
        .map((n) => n.NumberPick);
      const c = candidate("FL", g.gameCode, session, drawDate, numbers, "fl_official", 90);
      if (c) out.push(c);
    }
  }
  return out;
}

// ---------------------------------------------------------------- New York (official Open Data, lags ~1 day)
async function fetchNYOpenData() {
  const url = "https://data.ny.gov/resource/hsys-3def.json?$limit=45&$order=draw_date%20DESC";
  const rows = await fetchJson(url);
  if (!Array.isArray(rows)) throw new Error("NY Open Data: unexpected shape");
  const out = [];
  const pad = (v, n) => (v == null || v === "" ? null : String(v).padStart(n, "0").split(""));
  for (const row of rows) {
    const drawDate = String(row.draw_date || "").slice(0, 10);
    const defs = [
      ["numbers", "midday", pad(row.midday_daily, 3)],
      ["win4", "midday", pad(row.midday_win_4, 4)],
      ["numbers", "evening", pad(row.evening_daily, 3)],
      ["win4", "evening", pad(row.evening_win_4, 4)],
    ];
    for (const [gameCode, session, numbers] of defs) {
      if (!numbers) continue;
      const c = candidate("NY", gameCode, session, drawDate, numbers, "ny_open_data", 90);
      if (c) out.push(c);
    }
  }
  return out;
}

// ---------------------------------------------------------------- New Jersey (official vendor API, live)
// Game names must be title-case with a space ("Pick 3,Pick 4") — codes like
// PICK3 return null. Regular-result `primary` is a digit string ("296" / "7806");
// drawTime is midnight ET of the draw date; the FIREBALL entry is ignored.
async function fetchNJOfficial() {
  const url = "https://www.njlottery.com/api/v2/draw-games/draws/?previous-draws=65&next-draws=0&game-names=Pick+3,Pick+4";
  const j = await fetchJson(url, { Origin: "https://www.njlottery.com", Referer: "https://www.njlottery.com/" });
  if (!j || !Array.isArray(j.draws)) throw new Error("NJ official: unexpected shape");
  const gameMap = { "Pick 3": "pick3", "Pick 4": "pick4" };
  const out = [];
  for (const d of j.draws) {
    const gameCode = gameMap[d.gameName];
    if (!gameCode) continue;
    const session = String(d.name || "").toLowerCase(); // MIDDAY | EVENING
    const regular = (d.results || []).find((r) => r.drawType === "Regular") || (d.results || [])[0];
    if (!regular || !Array.isArray(regular.primary)) continue;
    const numbers = regular.primary.join("").split("");
    const c = candidate("NJ", gameCode, session, etDateKey(new Date(d.drawTime)), numbers, "nj_official", 90);
    if (c) out.push(c);
  }
  return out;
}

// ---------------------------------------------------------------- Georgia (official vendor API, live)
// Same vendor shape as NJ, but the host requires the public website key the
// galottery.com frontend sends to every browser (x-esa-api-key + x-user-agent:
// portal). Key captured from galottery.com's own network requests, Dec 22 2026;
// overridable via GA_ESA_API_KEY if Georgia rotates it (DrawAnalytics is the
// automatic fallback and source-health will show the error).
async function fetchGAOfficial() {
  const url = "https://gas-v2.p1.awc.lotteryservices.net/api/v2/draw-games/draws/?previous-draws=90&next-draws=0&game-names=CASH+3,CASH+4";
  const j = await fetchJson(url, {
    "x-user-agent": "portal",
    "x-esa-api-key": process.env.GA_ESA_API_KEY || "pMI6ooicQ6aXCYY54xZyyNnyzfaKRp3LG",
    Origin: "https://www.galottery.com", Referer: "https://www.galottery.com/",
  });
  if (!j || !Array.isArray(j.draws)) throw new Error("GA official: unexpected shape");
  const gameMap = { "CASH 3": "cash3", "CASH 4": "cash4" };
  const out = [];
  for (const d of j.draws) {
    const gameCode = gameMap[d.gameName];
    if (!gameCode) continue;
    const session = String(d.name || "").toLowerCase(); // MIDDAY | EVENING | NIGHT
    const regular = (d.results || []).find((r) => r.drawType === "Regular") || (d.results || [])[0];
    if (!regular || !Array.isArray(regular.primary)) continue;
    const numbers = regular.primary.join("").split("");
    const c = candidate("GA", gameCode, session, etDateKey(new Date(d.drawTime)), numbers, "ga_official", 90);
    if (c) out.push(c);
  }
  return out;
}

// ---------------------------------------------------------------- DrawAnalytics (live for NY/GA/NJ)
const DA_GAMES = [
  { state: "newyork", jur: "NY", gameCode: "numbers", game: "ny_numbers" },
  { state: "newyork", jur: "NY", gameCode: "win4", game: "ny_win4" },
  { state: "florida", jur: "FL", gameCode: "pick3", game: "fl_pick3" },
  { state: "florida", jur: "FL", gameCode: "pick4", game: "fl_pick4" },
  { state: "georgia", jur: "GA", gameCode: "cash3", game: "ga_cash3" },
  { state: "georgia", jur: "GA", gameCode: "cash4", game: "ga_cash4" },
  { state: "newjersey", jur: "NJ", gameCode: "pick3", game: "nj_pick3" },
  { state: "newjersey", jur: "NJ", gameCode: "pick4", game: "nj_pick4" },
];

async function fetchDrawAnalytics() {
  const start = addDays(etDateKey(), -30);
  const out = [];
  for (const g of DA_GAMES) {
    const url = `https://www.drawanalytics.com/api/${g.state}/drawings?game=${g.game}`;
    const j = await fetchJson(url);
    const rows = Array.isArray(j?.data) ? j.data : [];
    for (const row of rows) {
      const drawDate = String(row.draw_date || "").slice(0, 10);
      if (drawDate < start) continue;
      const session = String(row.draw_time || "").toLowerCase();
      let numbers = [];
      for (let i = 1; i <= 4; i++) if (row[`digit${i}`] != null) numbers.push(row[`digit${i}`]);
      if (!numbers.length && row.combo) numbers = String(row.combo).split("-");
      const c = candidate(g.jur, g.gameCode, session, drawDate, numbers, "drawanalytics", 50);
      if (c) out.push(c);
    }
  }
  return out;
}

// ---------------------------------------------------------------- Québec (official results page)
const QC_URL = "https://loteries.lotoquebec.com/en/lotteries/la-quotidienne-resultats";
const QC_BLOCKS = [
  { gameCode: "quotidienne3", digitCount: 3, marker: "principal 206 q3" },
  { gameCode: "quotidienne4", digitCount: 4, marker: "principal 207 q4" },
];

/** Parse the Quotidienne 3/4 balls out of a Loto-Québec results page. */
function parseQCProducts(html) {
  const out = [];
  for (const b of QC_BLOCKS) {
    const startIdx = html.indexOf(b.marker);
    if (startIdx === -1) continue;
    const nextIdx = html.indexOf("lqZoneProduit principal", startIdx + 10);
    const block = html.slice(startIdx, nextIdx === -1 ? startIdx + 6000 : nextIdx);
    if (/Complete results to come/i.test(block)) continue; // not published yet
    // Balls live in the product's first "numeros" container as
    // <span class="num">D</span> elements (verified against the live page,
    // Dec 22 2026). Only that container is parsed — prize text and the
    // separate Extra-draw block that follows are ignored.
    const numerosIdx = block.indexOf('class="numeros"');
    if (numerosIdx === -1) continue;
    const segment = block.slice(numerosIdx, numerosIdx + 600);
    const tokens = [...segment.matchAll(/<span class="num">(\d)<\/span>/g)].map((m) => m[1]);
    if (tokens.length !== b.digitCount) continue;
    out.push({ gameCode: b.gameCode, numbers: tokens });
  }
  return out;
}

// History pages (?date=YYYY-MM-DD) are fetched at most once per date per
// 6 h, so a long-running server stays light on Loto-Québec.
const QC_HISTORY_TTL_MS = 6 * 60 * 60 * 1000;
const qcHistoryCache = new Map();

async function fetchQCOfficial() {
  const html = await fetchText(QC_URL, { "Accept-Language": "en" });
  const dateMatch = /id="dateCourante">(\d{4}-\d{2}-\d{2})</.exec(html);
  if (!dateMatch) throw new Error("QC official: current date not found");
  const pageDate = dateMatch[1];
  const today = etDateKey();
  const out = [];
  if (pageDate === today) {
    // Loto-Québec flips the header date at midnight but keeps yesterday's balls
    // until tonight's draw publishes (~23:00 ET; cutoff 22:30). Verified Dec 23
    // 00:30 ET: header=2026-12-23 with Dec 22 balls 936/4161 still displayed.
    // Pairing balls with the header date after midnight would publish yesterday's
    // numbers as today's. Gate by ET time: at/after 22:40 the balls are today's;
    // before that they are last night's stale balls and belong to yesterday
    // (ingest dedupes when yesterday is already stored correctly).
    const drawDate = etTimeHMS() >= "22:40:00" ? today : addDays(today, -1);
    for (const p of parseQCProducts(html)) {
      const c = candidate("QC", p.gameCode, "evening", drawDate, p.numbers, "qc_official", 90);
      if (c) out.push(c);
    }
  }
  // Official history backfill: the results page serves any past day with
  // ?date=YYYY-MM-DD (verified Dec 23 2026: Dec 21 returned 133 / 8309).
  for (let i = 1; i <= 30; i++) {
    const d = addDays(today, -i);
    const seenAt = qcHistoryCache.get(d);
    if (seenAt && Date.now() - seenAt < QC_HISTORY_TTL_MS) continue;
    try {
      const h = await fetchText(`${QC_URL}?date=${d}`, { "Accept-Language": "en" });
      const shown = /id="dateAffichee">(\d{4}-\d{2}-\d{2})</.exec(h)?.[1];
      if (shown !== d) continue; // page did not honour the requested date
      for (const p of parseQCProducts(h)) {
        const c = candidate("QC", p.gameCode, "evening", d, p.numbers, "qc_official", 90);
        if (c) out.push(c);
      }
      qcHistoryCache.set(d, Date.now());
    } catch {
      // transient failure: retry on the next refresh
    }
    await new Promise((resolve) => setTimeout(resolve, 150)); // be gentle
  }
  return out;
}

// ---------------------------------------------------------------- Québec history (Lottizen CSV backfill)
async function fetchQCHistory() {
  const start = addDays(etDateKey(), -30);
  const out = [];
  for (const [gameCode, file, digitCount] of [
    ["quotidienne3", "quotidienne_3_draws.csv", 3],
    ["quotidienne4", "quotidienne_4_draws.csv", 4],
  ]) {
    const url = `https://huggingface.co/datasets/lottizen/canada-lottery-draw-history/resolve/main/${file}`;
    const csv = await fetchText(url);
    const lines = csv.split(/\r?\n/);
    const header = (lines[0] || "").split(",").map((h) => h.trim().toLowerCase());
    const dateCol = header.indexOf("draw_date");
    const numCols = Array.from({ length: digitCount }, (_, i) => header.indexOf(`n${i + 1}`));
    if (dateCol === -1 || numCols.some((i) => i === -1)) continue;
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i]) continue;
      const cols = lines[i].split(",");
      const drawDate = (cols[dateCol] || "").trim();
      if (!isDateStr(drawDate) || drawDate < start) continue;
      const numbers = numCols.map((c) => (cols[c] || "").trim());
      const c = candidate("QC", gameCode, "evening", drawDate, numbers, "lottizen_history", 30);
      if (c) out.push(c);
    }
  }
  return out;
}

export const SOURCES = [
  { name: "fl_official", label: "Florida Lottery (official)", fetch: fetchFloridaOfficial },
  { name: "ny_open_data", label: "NY Open Data (official)", fetch: fetchNYOpenData },
  { name: "nj_official", label: "New Jersey Lottery (official)", fetch: fetchNJOfficial },
  { name: "ga_official", label: "Georgia Lottery (official)", fetch: fetchGAOfficial },
  { name: "qc_official", label: "Loto-Québec (official)", fetch: fetchQCOfficial },
  { name: "drawanalytics", label: "DrawAnalytics", fetch: fetchDrawAnalytics },
  { name: "lottizen_history", label: "Lottizen history (Québec backfill)", fetch: fetchQCHistory },
];
