// Settings kept in chrome.storage.local: the server's base URL, the key, and the handles offered as "for" chips.
// Pure helpers only; the key is never logged, shown back, or sent anywhere but the base URL.

export const DEFAULT_BASE = "http://localhost:8787";
export const DEFAULT_HANDLES = ["my-agent"];

/** Trims a base URL to its origin plus any path prefix, without a trailing slash. Returns null when it isn't http(s). */
export function normalizeBase(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password || u.search || u.hash) return null;
  return (u.origin + u.pathname).replace(/\/+$/, "");
}

const isTailnetIp = (host) => {
  const m = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  return m !== null && Number(m[1]) >= 64 && Number(m[1]) <= 127;
};

/** The key may travel over plain http only to this machine or across Tailscale (which encrypts the link itself):
 * localhost, 127.x, [::1], a 100.64.0.0/10 address or a shelf.example.com name. Anywhere else needs https. */
export function isSafeBase(base) {
  const b = normalizeBase(base);
  if (!b) return false;
  const u = new URL(b);
  if (u.protocol === "https:") return true;
  const h = u.hostname;
  return h === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(h) || h === "[::1]" || isTailnetIp(h) || h.endsWith(".ts.net");
}

/** The host permission pattern to request for a base URL (match patterns carry no port). */
export function originPattern(base) {
  const b = normalizeBase(base);
  if (!b) return null;
  const u = new URL(b);
  return `${u.protocol}//${u.hostname}/*`;
}

/** Parses the handle list typed in options: commas, spaces or new lines. Invalid handles are dropped. */
export function parseHandles(text) {
  if (typeof text !== "string") return [];
  const out = [];
  for (const part of text.split(/[\s,]+/)) {
    const v = part.trim().toLowerCase().replace(/^@/, "");
    if (/^[a-z][a-z0-9-]{1,31}$/.test(v) && !out.includes(v)) out.push(v);
  }
  return out;
}

/** Fills in defaults for whatever storage held. */
export function withDefaults(stored) {
  const s = stored ?? {};
  return {
    base: normalizeBase(s.base) ?? DEFAULT_BASE,
    key: typeof s.key === "string" ? s.key : "",
    handles: Array.isArray(s.handles) && s.handles.length ? parseHandles(s.handles.join(",")) : [...DEFAULT_HANDLES],
  };
}
