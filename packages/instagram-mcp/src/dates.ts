// Date handling for since/until parameters and weekly ranges.
//
// Day boundaries are UTC midnight. Which timezone Meta uses for its daily
// insight buckets is not documented in what this package was built from, so
// all day-to-timestamp conversion lives in dayRangeToUnix() and can be
// adjusted in one place.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_S = 24 * 60 * 60;

export function isDateOnly(value: string): boolean {
  return DATE_RE.test(value);
}

// Throws unless value is a real calendar date in YYYY-MM-DD form.
export function assertDate(name: string, value: string): void {
  if (!DATE_RE.test(value)) throw new Error(`${name} must be YYYY-MM-DD, got: ${value}`);
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw new Error(`${name} is not a real calendar date: ${value}`);
  }
}

export function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// 0=Sunday..6=Saturday.
export function dow(dateStr: string): number {
  return new Date(`${dateStr}T00:00:00Z`).getUTCDay();
}

export function mondayOf(dateStr: string): string {
  return addDays(dateStr, -((dow(dateStr) + 6) % 7));
}

export function utcDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function dateStartUnix(dateStr: string): number {
  return Date.parse(`${dateStr}T00:00:00Z`) / 1000;
}

// The since/until pair covering whole days startDate..endDate inclusive:
// since = startDate 00:00:00 UTC, until = endDate 23:59:59 UTC.
export function dayRangeToUnix(startDate: string, endDateInclusive: string): { since: number; until: number } {
  return { since: dateStartUnix(startDate), until: dateStartUnix(endDateInclusive) + DAY_S - 1 };
}

// Converts a since/until argument to unix seconds. Accepts YYYY-MM-DD
// (a whole day, per dayRangeToUnix), an ISO 8601 date-time with a timezone,
// or unix seconds.
export function toUnix(name: string, value: string, edge: "start" | "end"): number {
  const v = value.trim();
  if (/^\d{9,11}$/.test(v)) return Number(v);
  if (DATE_RE.test(v)) {
    assertDate(name, v);
    const r = dayRangeToUnix(v, v);
    return edge === "start" ? r.since : r.until;
  }
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-](\d{2}):?(\d{2}))$/.exec(v);
  if (m) {
    // Date.parse rolls impossible values over (or rejects them only on some
    // engines), so check each part against the input first.
    const [, date, hh, mm, ss, , offH, offM] = m;
    assertDate(name, date);
    const inRange = Number(hh) <= 23 && Number(mm) <= 59 && Number(ss ?? 0) <= 59 && Number(offH ?? 0) <= 14 && Number(offM ?? 0) <= 59;
    const ms = Date.parse(v);
    if (inRange && !Number.isNaN(ms)) return Math.floor(ms / 1000);
    throw new Error(`${name} is not a real date-time: ${value}`);
  }
  throw new Error(`${name} must be YYYY-MM-DD, an ISO 8601 date-time with a timezone, or unix seconds; got: ${value}`);
}

export interface WeeklyRange {
  startMonday: string;
  endDate: string;
  days: number;
  since: number;
  until: number;
}

// Validates a weekly request and resolves the default end date: the Sunday
// of startMonday's week, or yesterday (UTC) if that is sooner.
export function resolveWeeklyRange(startMonday: string, endDate: string | undefined, now: Date): WeeklyRange {
  assertDate("startMonday", startMonday);
  if (dow(startMonday) !== 1) {
    throw new Error(`startMonday ${startMonday} is not a Monday (Monday of that week: ${mondayOf(startMonday)})`);
  }
  const today = utcDate(now);
  const yesterday = addDays(today, -1);
  let end: string;
  if (endDate === undefined) {
    const sunday = addDays(startMonday, 6);
    end = sunday < yesterday ? sunday : yesterday;
  } else {
    assertDate("endDate", endDate);
    end = endDate;
  }
  if (end < startMonday) {
    throw new Error(
      endDate === undefined
        ? `No complete day to report yet: startMonday ${startMonday} is not before today (${today} UTC).`
        : `endDate ${end} is before startMonday ${startMonday}.`
    );
  }
  if (end > today) throw new Error(`endDate ${end} is in the future (today is ${today} UTC).`);
  const { since, until } = dayRangeToUnix(startMonday, end);
  const days = Math.round((dateStartUnix(end) - dateStartUnix(startMonday)) / DAY_S) + 1;
  return { startMonday, endDate: end, days, since, until };
}

// True when endDate is within the 48-hour window in which Meta may still
// be filling in data.
export function withinLagWindow(endDate: string, now: Date): boolean {
  return endDate >= addDays(utcDate(now), -2);
}
