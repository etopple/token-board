// UTC calendar-day helpers. Dates are "YYYY-MM-DD" strings.
export function todayUtc(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

export function addDays(date, n) {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function isValidDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// Inclusive list of dates from start to end.
export function dateRange(start, end) {
  const out = [];
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------- Pacific time (America/Los_Angeles) ----------
// The board's calendar periods (Daily, Weekly, Monthly) use Pacific time.
export const PACIFIC = 'America/Los_Angeles';
const ptFmt = new Intl.DateTimeFormat('en-CA', { timeZone: PACIFIC, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });

// { date: 'YYYY-MM-DD', hour: 0-23 } in Pacific time for a UTC time in ms.
export function pacificParts(ms) {
  const p = Object.fromEntries(ptFmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
}

export const pacificDate = (ms) => pacificParts(ms).date;

// UTC ms of 00:00 Pacific on a Pacific date. Midnight is never inside a DST change (those are at 2 AM).
export function pacificMidnightMs(date) {
  const t = Date.parse(date + 'T08:00:00Z'); // 00:00 PST
  return pacificParts(t).hour === 0 ? t : t - 3600000; // 00:00 PDT is 07:00 UTC
}

// Monday of the week that holds this date (weeks run Monday to Sunday).
export function weekStart(date) {
  const dow = new Date(date + 'T00:00:00Z').getUTCDay(); // 0 = Sunday
  return addDays(date, -((dow + 6) % 7));
}

export function monthStart(date) {
  return date.slice(0, 8) + '01';
}
