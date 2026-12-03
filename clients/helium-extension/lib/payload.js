// Building the body of POST /v1/save (spec part 9). Pure: no chrome.*, no network, so node tests import it as is.
// The client sends the page's URL as the browser has it; the server normalizes it and expands short links (part 6).

export const NOTE_MAX = 2000;
/** A handle: 2 to 32 lowercase letters, digits or hyphens, starting with a letter (part 1). */
export const HANDLE_RE = /^[a-z][a-z0-9-]{1,31}$/;

const SAVEABLE_PROTOCOLS = new Set(["http:", "https:"]);

/** True for an ordinary web page. Refuses browser and extension pages (chrome:, about:, file:, chrome-extension:,
 * view-source:, data:, ...) and the extension gallery, which no other device could open. */
export function isSaveableUrl(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return false;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return false;
  }
  if (!SAVEABLE_PROTOCOLS.has(u.protocol)) return false;
  if (!u.hostname) return false;
  if (u.hostname === "chromewebstore.google.com") return false;
  if (u.hostname === "chrome.google.com" && u.pathname.startsWith("/webstore")) return false;
  return true;
}

/** Trims a note and cuts it to NOTE_MAX characters (code points, so an emoji is never split). Empty gives "". */
export function cleanNote(raw) {
  if (typeof raw !== "string") return "";
  const t = raw.replace(/\r\n?/g, "\n").trim();
  const chars = Array.from(t);
  return chars.length > NOTE_MAX ? chars.slice(0, NOTE_MAX).join("").trimEnd() : t;
}

/** Keeps valid handles, lowercased, once each, in order. */
export function cleanHandles(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const h of list) {
    if (typeof h !== "string") continue;
    const v = h.trim().toLowerCase().replace(/^@/, "");
    if (HANDLE_RE.test(v) && !out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * Builds the save body from what the user gave. Exactly one of url or text.
 * @returns {{ok: true, body: object} | {ok: false, reason: string, message: string}}
 */
export function buildPayload(input) {
  const url = typeof input?.url === "string" ? input.url.trim() : "";
  const text = typeof input?.text === "string" ? cleanNote(input.text) : "";
  if (url && text) return { ok: false, reason: "both", message: "Give a link or an idea, not both." };
  if (!url && !text) return { ok: false, reason: "empty", message: "Nothing to save." };
  const body = {};
  if (url) {
    if (!isSaveableUrl(url)) return { ok: false, reason: "unsaveable-url", message: "This page can't be saved: only web pages (http or https) can." };
    body.url = url;
  } else {
    body.text = text;
  }
  const note = cleanNote(input?.note);
  if (note) body.note = note;
  const forList = cleanHandles(input?.for);
  if (forList.length) body.for = forList;
  const tags = cleanHandles(input?.tags);
  if (tags.length) body.tags = tags;
  return { ok: true, body };
}
