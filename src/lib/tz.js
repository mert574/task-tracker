// Timezone helpers built on Intl (no dependencies).

const fmtCache = new Map();
function fmt(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

/** Wall-clock parts of `ts` in `tz`. month is 1-based. */
export function parts(ts, tz) {
  const o = {};
  for (const p of fmt(tz).formatToParts(new Date(ts))) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return { year: o.year, month: o.month, day: o.day, hour: o.hour, minute: o.minute, second: o.second };
}

/** Offset (ms) of tz from UTC at instant ts. */
export function offset(ts, tz) {
  const p = parts(ts, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/** UTC instant for a wall-clock time in tz. */
export function fromParts({ year, month, day, hour = 0, minute = 0, second = 0 }, tz) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const ts = guess - offset(guess, tz);
  return guess - offset(ts, tz); // second pass corrects across a DST change
}

export function dayKey(ts, tz) {
  const p = parts(ts, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function parseDayKey(key) {
  const [year, month, day] = key.split('-').map(Number);
  return { year, month, day };
}

export function startOfDay(ts, tz) {
  const p = parts(ts, tz);
  return fromParts({ year: p.year, month: p.month, day: p.day }, tz);
}

/** Start of the day `n` days after the day containing ts. */
export function addDays(ts, n, tz) {
  const p = parts(ts, tz);
  return fromParts({ year: p.year, month: p.month, day: p.day + n }, tz);
}

/** Monday-based week start. */
export function startOfWeek(ts, tz) {
  const p = parts(ts, tz);
  const dow = (new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() + 6) % 7;
  return fromParts({ year: p.year, month: p.month, day: p.day - dow }, tz);
}

export function startOfMonth(ts, tz) {
  const p = parts(ts, tz);
  return fromParts({ year: p.year, month: p.month, day: 1 }, tz);
}

export function addMonths(ts, n, tz) {
  const p = parts(ts, tz);
  return fromParts({ year: p.year, month: p.month + n, day: 1 }, tz);
}

/** Split [start, end) into per-day pieces: [{day, start, end}]. */
export function splitByDay(start, end, tz) {
  const out = [];
  let a = start;
  while (a < end) {
    const next = addDays(a, 1, tz);
    const b = Math.min(end, next);
    out.push({ day: dayKey(a, tz), start: a, end: b });
    a = b;
  }
  return out;
}
