// Options: the shelf's address, the key and the handle list. The key is never shown back: the field stays empty and
// a stored key is kept unless a new one is typed. Saving asks for host access to that one address.
import { withDefaults, normalizeBase, isSafeBase, originPattern, parseHandles } from "./lib/settings.js";
import { checkHealth } from "./lib/api.js";

const $ = (id) => document.getElementById(id);

function say(text, tone = "") {
  $("status").textContent = text;
  $("status").dataset.tone = tone;
}

async function load() {
  const s = withDefaults(await chrome.storage.local.get(["base", "key", "handles"]));
  $("base").value = s.base;
  $("handles").value = s.handles.join(", ");
  $("key").value = "";
  $("key").placeholder = s.key ? "Key saved. Type a new one to replace it." : "tsk_…";
}

/** Asks for access to the base's host (must run in the click). Drops access to an old host it no longer needs. */
async function grant(base, oldBase) {
  const pattern = originPattern(base);
  if (!pattern) return false;
  const ok = await chrome.permissions.request({ origins: [pattern] });
  const old = originPattern(oldBase);
  if (ok && old && old !== pattern) await chrome.permissions.remove({ origins: [old] }).catch(() => {});
  return ok;
}

function readBase() {
  const base = normalizeBase($("base").value);
  if (!base) {
    say("That address isn't a web address (http or https).", "refused");
    return null;
  }
  if (!isSafeBase(base)) {
    say("Use https for that address. Plain http only for localhost or a Tailscale address, so the key never crosses the open internet.", "refused");
    return null;
  }
  return base;
}

$("form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const base = readBase();
  if (!base) return;
  const prev = withDefaults(await chrome.storage.local.get(["base", "key", "handles"]));
  const granted = await grant(base, prev.base);
  const handles = parseHandles($("handles").value);
  const typed = $("key").value.trim();
  const next = { base, handles: handles.length ? handles : prev.handles };
  if (typed) next.key = typed;
  await chrome.storage.local.set(next);
  await load();
  if (!granted) {
    say("Saved, but access to that address wasn't given, so saves can't reach it. Save again and allow it.", "queued");
    return;
  }
  say("Saved. Anything waiting is being sent now.", "ok");
  chrome.runtime.sendMessage({ type: "drain" }).catch(() => {});
});

$("test").addEventListener("click", async () => {
  const base = readBase();
  if (!base) return;
  const granted = await chrome.permissions.request({ origins: [originPattern(base)] });
  if (!granted) {
    say("Access to that address wasn't given.", "refused");
    return;
  }
  say("Checking…", "pending");
  const h = await checkHealth(base);
  if (!h.ok) {
    say(`Can't reach the shelf at ${base} (${h.reason}). Is the server running?`, "refused");
    return;
  }
  const { key } = await chrome.storage.local.get("key");
  const keyLine = key || $("key").value.trim()
    ? "The key is checked on your first save: a refused key shows ! and the save waits until it's fixed."
    : "No key saved yet.";
  say(`The shelf answers (version ${h.version || "unknown"}). ${keyLine}`, "ok");
});

load();
