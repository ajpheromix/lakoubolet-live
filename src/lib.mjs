// Shared helpers: Eastern-Time dates, the 20 daily draws, and validation.
// All draw dates in this project are Eastern (America/New_York) calendar dates,
// matching the official lotteries and the public page contract (/api/results).

export const TZ = "America/New_York";

/** YYYY-MM-DD for `date` in Eastern Time. */
export function etDateKey(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

/** Add n days to a YYYY-MM-DD date string (UTC-safe, returns YYYY-MM-DD). */
export function addDays(dateStr, n) {
  const d = new Date(dateStr + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function isDateStr(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

/** "HH:MM:SS" in Eastern Time for `date`. */
export function etTimeHMS(date = new Date()) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(date);
}

function toMinutes(hms) {
  const [h, m] = hms.split(":").map(Number);
  return h * 60 + (m || 0);
}

/** True within [draw-2min, draw+20min] ET today — the aggressive-refresh window. */
export function inDrawWindow(schedule, now = new Date()) {
  const mins = toMinutes(etTimeHMS(now));
  return schedule.some((s) => {
    const d = toMinutes(s.draw_time);
    return mins >= d - 2 && mins <= d + 20;
  });
}

/** The 20 daily draws, exactly as the public page advertises them. */
export const SCHEDULE = [
  { jurisdiction_code: "NY", game_code: "numbers", game: "Numbers", draw_session: "midday", draw_time: "14:30:00", digit_count: 3 },
  { jurisdiction_code: "NY", game_code: "win4", game: "Win 4", draw_session: "midday", draw_time: "14:30:00", digit_count: 4 },
  { jurisdiction_code: "NY", game_code: "numbers", game: "Numbers", draw_session: "evening", draw_time: "22:30:00", digit_count: 3 },
  { jurisdiction_code: "NY", game_code: "win4", game: "Win 4", draw_session: "evening", draw_time: "22:30:00", digit_count: 4 },
  { jurisdiction_code: "FL", game_code: "pick3", game: "Pick 3", draw_session: "midday", draw_time: "13:30:00", digit_count: 3 },
  { jurisdiction_code: "FL", game_code: "pick4", game: "Pick 4", draw_session: "midday", draw_time: "13:30:00", digit_count: 4 },
  { jurisdiction_code: "FL", game_code: "pick3", game: "Pick 3", draw_session: "evening", draw_time: "21:45:00", digit_count: 3 },
  { jurisdiction_code: "FL", game_code: "pick4", game: "Pick 4", draw_session: "evening", draw_time: "21:45:00", digit_count: 4 },
  { jurisdiction_code: "GA", game_code: "cash3", game: "Cash 3", draw_session: "midday", draw_time: "12:29:00", digit_count: 3 },
  { jurisdiction_code: "GA", game_code: "cash4", game: "Cash 4", draw_session: "midday", draw_time: "12:29:00", digit_count: 4 },
  { jurisdiction_code: "GA", game_code: "cash3", game: "Cash 3", draw_session: "evening", draw_time: "18:59:00", digit_count: 3 },
  { jurisdiction_code: "GA", game_code: "cash4", game: "Cash 4", draw_session: "evening", draw_time: "18:59:00", digit_count: 4 },
  { jurisdiction_code: "GA", game_code: "cash3", game: "Cash 3", draw_session: "night", draw_time: "23:34:00", digit_count: 3 },
  { jurisdiction_code: "GA", game_code: "cash4", game: "Cash 4", draw_session: "night", draw_time: "23:34:00", digit_count: 4 },
  { jurisdiction_code: "NJ", game_code: "pick3", game: "Pick 3", draw_session: "midday", draw_time: "12:59:00", digit_count: 3 },
  { jurisdiction_code: "NJ", game_code: "pick4", game: "Pick 4", draw_session: "midday", draw_time: "12:59:00", digit_count: 4 },
  { jurisdiction_code: "NJ", game_code: "pick3", game: "Pick 3", draw_session: "evening", draw_time: "22:57:00", digit_count: 3 },
  { jurisdiction_code: "NJ", game_code: "pick4", game: "Pick 4", draw_session: "evening", draw_time: "22:57:00", digit_count: 4 },
  { jurisdiction_code: "QC", game_code: "quotidienne3", game: "La Quotidienne 3", draw_session: "evening", draw_time: "22:30:00", digit_count: 3 },
  { jurisdiction_code: "QC", game_code: "quotidienne4", game: "La Quotidienne 4", draw_session: "evening", draw_time: "22:30:00", digit_count: 4 },
];

export const SLOT_BY_KEY = new Map(
  SCHEDULE.map((s) => [`${s.jurisdiction_code}|${s.game_code}|${s.draw_session}`, s]),
);

export function rowKey(r) {
  return `${r.jurisdiction_code}|${r.game_code}|${r.draw_session}|${r.draw_date}`;
}

/** Normalize to an array of single-digit strings, or null when invalid. */
export function validNumbers(numbers, digitCount) {
  if (!Array.isArray(numbers) || numbers.length !== digitCount) return null;
  const out = numbers.map((n) => String(n).trim());
  return out.every((d) => /^[0-9]$/.test(d)) ? out : null;
}

/** Parse admin/user digit input like "574", "5-7-4" or "5,7,4" into digit strings. */
export function parseDigitInput(input, digitCount) {
  const digits = String(input ?? "").replace(/[^0-9]/g, "");
  if (digits.length !== digitCount) return null;
  return digits.split("");
}

export function todayET() {
  return etDateKey(new Date());
}

export function startDateET(daysBack = 30) {
  return addDays(todayET(), -daysBack);
}
