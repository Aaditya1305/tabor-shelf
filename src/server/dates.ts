// Days are America/Los_Angeles days (APP-20 decision b): a bare YYYY-MM-DD in since or until names a Pacific day, as
// on owner-services' read path. The store takes a bare date as a UTC day, so the server turns a bare date into the
// exact instants that bound the Pacific day before it reaches the store; a full RFC 3339 time passes through as it is.
export const HOME_TZ = "America/Los_Angeles";
const BARE = /^(\d{4})-(\d{2})-(\d{2})$/;

const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: HOME_TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

/** How far the Pacific wall clock is from UTC at instant t, in ms (negative: -8 h or -7 h). */
function offsetAt(t: number): number {
  const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const wall = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return wall - Math.floor(t / 1000) * 1000;
}

/** The instant a Pacific day starts. */
export function pacificMidnight(y: number, m: number, d: number): number {
  const wall = Date.UTC(y, m - 1, d);
  let t = wall - offsetAt(wall);
  t = wall - offsetAt(t);
  return t;
}

/** A since/until value as the store should see it: a bare date becomes the Pacific day's first instant (since) or last
 * millisecond (until, so the day is included); anything else is passed on for the store to check. */
export function pacificBound(v: unknown, until: boolean): unknown {
  if (typeof v !== "string") return v;
  const m = BARE.exec(v);
  if (!m) return v;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return v; // the store refuses it
  return new Date(until ? pacificMidnight(y, mo, d + 1) - 1 : pacificMidnight(y, mo, d)).toISOString();
}

/** Filters with since and until made Pacific. */
export function pacificFilters<T extends { since?: unknown; until?: unknown }>(f: T): T {
  const out = { ...f };
  if (out.since !== undefined) out.since = pacificBound(out.since, false) as T["since"];
  if (out.until !== undefined) out.until = pacificBound(out.until, true) as T["until"];
  return out;
}
