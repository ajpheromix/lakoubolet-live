// LAKOUBOLET live-results server. Zero dependencies — Node >= 18 only.
//
//   node server.mjs            (PORT env, default 8080)
//   ADMIN_TOKEN=... node server.mjs
//
// Boot loads persisted results + admin overrides from data/, refreshes every
// upstream source, then keeps refreshing: every 20s inside draw windows
// (draw time −2min … +20min ET), otherwise every 60s. Results are never
// deleted from disk — the public API serves the last 30 ET days.

import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SCHEDULE, SLOT_BY_KEY, addDays, etDateKey, etTimeHMS, inDrawWindow, isDateStr,
  parseDigitInput, rowKey, todayET, validNumbers,
} from "./src/lib.mjs";
import { SOURCES } from "./src/sources.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
const ADMIN_FILE = join(ROOT, "admin", "index.html");
const DATA_DIR = join(ROOT, "data");
const RESULTS_FILE = join(DATA_DIR, "results.json");
const OVERRIDES_FILE = join(DATA_DIR, "overrides.json");
const KEEP_DAYS = 90;

mkdirSync(DATA_DIR, { recursive: true });

// ------------------------------------------------------------------ Admin token
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const USING_DEFAULT_TOKEN = !ADMIN_TOKEN;
const EFFECTIVE_TOKEN = ADMIN_TOKEN || "change-me-admin-token";
if (USING_DEFAULT_TOKEN) {
  console.warn("[lakoubolet] WARNING: ADMIN_TOKEN is not set — using the public default token. Set ADMIN_TOKEN before publishing.");
}
function tokenOk(provided) {
  if (typeof provided !== "string" || !provided) return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(EFFECTIVE_TOKEN).digest();
  return timingSafeEqual(a, b);
}
function cookieToken(req) {
  const m = /(?:^|;\s*)lakou_admin=([^;]+)/.exec(req.headers.cookie || "");
  return m ? decodeURIComponent(m[1]) : "";
}
function isAdmin(req) {
  return tokenOk(cookieToken(req)) || tokenOk(req.headers["x-admin-token"] || "");
}

// ------------------------------------------------------------------ Store
const store = new Map();      // auto-ingested results, keyed by rowKey
const overrides = new Map();  // admin manual entries — always win
const health = new Map(SOURCES.map((s) => [s.name, { name: s.name, label: s.label, lastOkAt: null, lastError: null, count: 0, detail: "" }]));
let lastRefreshAt = 0;
let refreshing = null;
let saveTimer = null;

function loadJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    console.error(`[lakoubolet] cannot read ${file}: ${e.message} — starting empty`);
    return fallback;
  }
}
function persistSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const cutoff = addDays(todayET(), -KEEP_DAYS);
      const results = [...store.values()].filter((r) => r.draw_date >= cutoff);
      for (const [k, r] of [...store]) if (r.draw_date < cutoff) store.delete(k);
      writeFileSync(RESULTS_FILE + ".tmp", JSON.stringify(results, null, 1));
      renameSync(RESULTS_FILE + ".tmp", RESULTS_FILE);
      writeFileSync(OVERRIDES_FILE + ".tmp", JSON.stringify([...overrides.values()], null, 1));
      renameSync(OVERRIDES_FILE + ".tmp", OVERRIDES_FILE);
    } catch (e) {
      console.error("[lakoubolet] persist failed:", e.message);
    }
  }, 800);
}

for (const r of loadJson(RESULTS_FILE, [])) if (isDateStr(r.draw_date) && validNumbers(r.winning_numbers, SLOT_BY_KEY.get(`${r.jurisdiction_code}|${r.game_code}|${r.draw_session}`)?.digit_count ?? -1)) store.set(rowKey(r), r);
for (const r of loadJson(OVERRIDES_FILE, [])) overrides.set(rowKey(r), r);

// ------------------------------------------------------------------ Ingest
function ingest(c) {
  const key = rowKey(c);
  if (overrides.has(key)) return "skipped-manual";
  const existing = store.get(key);
  const base = {
    jurisdiction_code: c.jurisdiction_code, game_code: c.game_code, game: c.game,
    draw_date: c.draw_date, draw_session: c.draw_session,
    winning_numbers: c.winning_numbers, source: c.source, tier: c.tier,
  };
  if (!existing) {
    store.set(key, { ...base, status: "verified", revision: 1, updated_at: new Date().toISOString() });
    return "added";
  }
  const same = existing.winning_numbers.join("") === c.winning_numbers.join("");
  if (same) {
    if (c.tier > (existing.tier ?? 0)) { // authoritative confirmation: upgrade source label
      store.set(key, { ...existing, source: c.source, tier: c.tier });
      return "confirmed";
    }
    return "duplicate";
  }
  if (c.tier >= (existing.tier ?? 0)) {
    store.set(key, { ...base, status: "corrected", revision: (existing.revision || 1) + 1, updated_at: new Date().toISOString() });
    return "corrected";
  }
  return "conflict-ignored"; // lower-tier source disagrees with a higher-tier result — keep the higher tier
}

async function refreshAll(reason = "tick") {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    let changed = 0;
    for (const src of SOURCES) {
      const h = health.get(src.name);
      try {
        const candidates = await src.fetch();
        let accepted = 0;
        for (const c of candidates) {
          const outcome = ingest(c);
          if (outcome === "added" || outcome === "corrected" || outcome === "confirmed") accepted++;
          if (outcome === "added" || outcome === "corrected") {
            const r = store.get(rowKey(c));
            if (r && recentlyDrawn(r)) queueTelegram(r);
          }
        }
        h.lastOkAt = new Date().toISOString();
        h.lastError = null;
        h.count = candidates.length;
        h.detail = `${candidates.length} draws read, ${accepted} stored/updated`;
        changed += accepted;
      } catch (e) {
        h.lastError = e.message;
        h.detail = "";
        console.error(`[lakoubolet] source ${src.name} failed: ${e.message}`);
      }
    }
    lastRefreshAt = Date.now();
    if (changed) { persistSoon(); console.log(`[lakoubolet] refresh (${reason}): ${changed} update(s)`); }
    return changed;
  })().finally(() => { refreshing = null; });
  return refreshing;
}

// ------------------------------------------------------------------ Public payload
function publicResults() {
  const today = todayET();
  const start = addDays(today, -30);
  const merged = new Map(store);
  for (const [k, v] of overrides) merged.set(k, v); // manual always wins
  const results = [...merged.values()]
    .filter((r) => r.draw_date >= start && r.draw_date <= today)
    .sort((a, b) => b.draw_date.localeCompare(a.draw_date) || a.jurisdiction_code.localeCompare(b.jurisdiction_code) || a.draw_session.localeCompare(b.draw_session))
    .map(({ tier, updated_at, ...r }) => r);
  return {
    server_at: new Date().toISOString(),
    today,
    start_date: start,
    schedule: SCHEDULE,
    results,
    provisional: [],
  };
}

function todayChecklist() {
  const today = todayET();
  const merged = new Map(store);
  for (const [k, v] of overrides) merged.set(k, v);
  return SCHEDULE.map((s) => {
    const r = merged.get(`${s.jurisdiction_code}|${s.game_code}|${s.draw_session}|${today}`);
    return { ...s, result: r ? r.winning_numbers.join("") : null, source: r?.source || null };
  });
}

// ------------------------------------------------------------------ HTTP helpers
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json", ".png": "image/png", ".webp": "image/webp",
  ".ico": "image/x-icon", ".svg": "image/svg+xml",
};
function send(res, status, body, type = "text/plain; charset=utf-8", extra = {}) {
  res.writeHead(status, { "Content-Type": type, "X-Content-Type-Options": "nosniff", ...extra });
  res.end(body);
}
function sendJson(res, status, obj, extra = {}) {
  send(res, status, JSON.stringify(obj), "application/json; charset=utf-8", extra);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => { data += chunk; if (data.length > 1_000_000) req.destroy(); });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}
const PUBLIC_SECURITY = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; worker-src 'self'; manifest-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Cache-Control": "no-cache, must-revalidate",
};

function serveFile(res, filePath) {
  try {
    const body = readFileSync(filePath);
    send(res, 200, body, MIME[extname(filePath).toLowerCase()] || "application/octet-stream", PUBLIC_SECURITY);
  } catch {
    send(res, 404, "Not found");
  }
}

// ------------------------------------------------------------------ Telegram announcements
// Posts each newly verified draw to the channel once TELEGRAM_BOT_TOKEN and
// TELEGRAM_CHAT_ID (e.g. @Lakoubolet or a -100… id) are set. The bot must be an
// administrator of the channel. Sent draws are remembered on disk so restarts
// or re-seeds never re-post the same numbers.
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TG_CHAT = process.env.TELEGRAM_CHAT_ID || "";
const TELEGRAM_ENABLED = Boolean(TG_TOKEN && TG_CHAT);
const SENT_FILE = join(DATA_DIR, "telegram-sent.json");
const sentKeys = new Set(loadJson(SENT_FILE, []));
const tgQueue = [];
let tgWorking = false;

function tgKey(r) {
  return `${r.jurisdiction_code}|${r.game_code}|${r.draw_session}|${r.draw_date}|${r.winning_numbers.join("")}`;
}
function saveSent() {
  try {
    writeFileSync(SENT_FILE + ".tmp", JSON.stringify([...sentKeys].slice(-2000)));
    renameSync(SENT_FILE + ".tmp", SENT_FILE);
  } catch (e) {
    console.error("[lakoubolet] cannot save Telegram log:", e.message);
  }
}
function tgMessage(r) {
  const session = r.draw_session[0].toUpperCase() + r.draw_session.slice(1);
  const date = new Date(r.draw_date + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  const correction = r.status === "corrected" ? " (CORRECTED)" : "";
  return `LAKOUBOLET · ${r.jurisdiction_code} ${r.game} · ${session}\n${date}: ${r.winning_numbers.join(" ")}${correction}`;
}
function queueTelegram(r) {
  if (!TELEGRAM_ENABLED) return;
  const key = tgKey(r);
  if (sentKeys.has(key)) return;
  sentKeys.add(key);
  tgQueue.push(r);
  if (!tgWorking) void drainTelegram();
}
/** Only announce draws from the last hour of runtime, so a redeploy that
 *  re-seeds history never re-posts old numbers. */
function recentlyDrawn(r) {
  const slot = SLOT_BY_KEY.get(`${r.jurisdiction_code}|${r.game_code}|${r.draw_session}`);
  if (!slot || r.draw_date !== todayET()) return false;
  const toMin = (hms) => {
    const [h, m] = hms.split(":").map(Number);
    return h * 60 + m;
  };
  const delta = toMin(etTimeHMS()) - toMin(slot.draw_time);
  return delta >= -5 && delta <= 60;
}
async function drainTelegram() {
  tgWorking = true;
  try {
    while (tgQueue.length) {
      const r = tgQueue.shift();
      try {
        const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: TG_CHAT, text: tgMessage(r), disable_web_page_preview: true }),
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) console.error(`[lakoubolet] Telegram send failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      } catch (e) {
        console.error("[lakoubolet] Telegram send failed:", e.message);
      }
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
  } finally {
    tgWorking = false;
    saveSent();
  }
}

// ------------------------------------------------------------------ Server
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;

  try {
    // Public API -------------------------------------------------------
    if (path === "/api/results" && req.method === "GET") {
      if (Date.now() - lastRefreshAt > 90_000) void refreshAll("api-stale");
      return sendJson(res, 200, publicResults(), { "Cache-Control": "public, max-age=30" });
    }
    if (path === "/api/healthz" && req.method === "GET") {
      return sendJson(res, 200, { ok: true, lastRefreshAt: lastRefreshAt ? new Date(lastRefreshAt).toISOString() : null, results: store.size, overrides: overrides.size });
    }

    // Admin API (token-gated) ------------------------------------------
    if (path === "/api/admin/login" && req.method === "POST") {
      const body = await readBody(req).catch(() => ({}));
      if (!tokenOk(body.token || "")) return sendJson(res, 401, { error: "Invalid admin token" });
      const cookie = `lakou_admin=${encodeURIComponent(body.token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`;
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": cookie });
    }
    if (path.startsWith("/api/admin/")) {
      if (!isAdmin(req)) return sendJson(res, 401, { error: "Admin token required" });

      if (path === "/api/admin/status" && req.method === "GET") {
        return sendJson(res, 200, {
          usingDefaultToken: USING_DEFAULT_TOKEN,
          telegram: TELEGRAM_ENABLED ? { enabled: true, chat: TG_CHAT } : { enabled: false },
          lastRefreshAt: lastRefreshAt ? new Date(lastRefreshAt).toISOString() : null,
          sources: [...health.values()],
          todayET: todayET(),
          checklist: todayChecklist(),
          overrides: [...overrides.values()].sort((a, b) => rowKey(b).localeCompare(rowKey(a))),
        });
      }
      if (path === "/api/admin/refresh" && req.method === "POST") {
        await refreshAll("admin");
        return sendJson(res, 200, { ok: true, ...publicResultsSummary() });
      }
      if (path === "/api/admin/telegram-test" && req.method === "POST") {
        if (!TELEGRAM_ENABLED) return sendJson(res, 400, { error: "Telegram is not configured: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID" });
        try {
          const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: TG_CHAT, text: "LAKOUBOLET test message ✅", disable_web_page_preview: true }),
            signal: AbortSignal.timeout(15000),
          });
          const body = await r.text();
          return sendJson(res, r.ok ? 200 : 502, { ok: r.ok, status: r.status, detail: body.slice(0, 300) });
        } catch (e) {
          return sendJson(res, 502, { ok: false, error: e.message });
        }
      }
      if (path === "/api/admin/result" && req.method === "POST") {
        const body = await readBody(req);
        const { jurisdiction_code, game_code, draw_session, draw_date, numbers } = body;
        const slot = SLOT_BY_KEY.get(`${jurisdiction_code}|${game_code}|${draw_session}`);
        if (!slot) return sendJson(res, 400, { error: "Unknown jurisdiction/game/session" });
        if (!isDateStr(draw_date) || draw_date < addDays(todayET(), -30) || draw_date > todayET()) {
          return sendJson(res, 400, { error: "Date must be within the last 30 days (Eastern)" });
        }
        const winning = parseDigitInput(numbers, slot.digit_count);
        if (!winning) return sendJson(res, 400, { error: `Numbers must be exactly ${slot.digit_count} digits` });
        const entry = {
          jurisdiction_code, game_code, game: slot.game, draw_date, draw_session,
          winning_numbers: winning, status: "verified", source: "manual", tier: 100,
          revision: 1, updated_at: new Date().toISOString(),
        };
        overrides.set(rowKey(entry), entry);
        persistSoon();
        return sendJson(res, 200, { ok: true, result: entry });
      }
      if (path === "/api/admin/result" && req.method === "DELETE") {
        const key = `${url.searchParams.get("jurisdiction_code")}|${url.searchParams.get("game_code")}|${url.searchParams.get("draw_session")}|${url.searchParams.get("draw_date")}`;
        const had = overrides.delete(key);
        persistSoon();
        return sendJson(res, 200, { ok: true, removed: had });
      }
      return sendJson(res, 404, { error: "Unknown admin endpoint" });
    }

    // Admin page ---------------------------------------------------------
    if (path === "/admin" || path === "/admin/") {
      return serveFile(res, ADMIN_FILE);
    }

    // Public site --------------------------------------------------------
    if (req.method !== "GET") return send(res, 405, "Method not allowed");
    if (path === "/") return serveFile(res, join(PUBLIC_DIR, "index.html"));
    if (path === "/donate") return serveFile(res, join(PUBLIC_DIR, "donate.html"));
    const safe = normalize(path).replace(/^(\.\.[/\\])+/, "");
    const filePath = join(PUBLIC_DIR, safe);
    if (!filePath.startsWith(PUBLIC_DIR)) return send(res, 403, "Forbidden");
    if (existsSync(filePath)) return serveFile(res, filePath);
    return send(res, 404, "Not found");
  } catch (e) {
    console.error("[lakoubolet]", e);
    return sendJson(res, 500, { error: "Internal error" });
  }
});

function publicResultsSummary() {
  const p = publicResults();
  return { today: p.today, results: p.results.length };
}

// ------------------------------------------------------------------ Boot + refresh loop
const PORT = Number(process.env.PORT || 8080);
server.listen(PORT, "0.0.0.0", () => {
  console.log(`[lakoubolet] http://localhost:${PORT}/  (admin: /admin)`);
  console.log(`[lakoubolet] persisted: ${store.size} results, ${overrides.size} manual override(s)`);
  console.log(`[lakoubolet] Telegram announcements: ${TELEGRAM_ENABLED ? `ON → ${TG_CHAT}` : "off (set TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID)"}`);
  void refreshAll("boot");
});

setInterval(() => {
  const since = Date.now() - lastRefreshAt;
  const fast = inDrawWindow(SCHEDULE);
  if ((fast && since >= 20_000) || since >= 60_000) void refreshAll(fast ? "draw-window" : "tick");
}, 20_000);
