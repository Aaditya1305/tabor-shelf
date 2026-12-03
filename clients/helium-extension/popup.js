// The toolbar popup: the current page, a note (prefilled with the selection), "for" chips, Save, and the last result.
import { isSaveableUrl, NOTE_MAX } from "./lib/payload.js";
import { withDefaults } from "./lib/settings.js";
import { present } from "./lib/api.js";

const $ = (id) => document.getElementById(id);
const chosen = new Set();
let tab = null;
let busy = false;

function show(result, label) {
  const p = present(result);
  const s = $("status");
  s.dataset.tone = p.tone;
  s.textContent = label ? `${p.text} — ${label}` : p.text;
}

async function readSelection(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: () => String(getSelection() ?? "") });
    return typeof res?.result === "string" ? res.result : "";
  } catch {
    return "";
  }
}

function renderChips(handles) {
  const box = $("chips");
  box.replaceChildren();
  for (const h of handles) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = h;
    b.setAttribute("aria-pressed", "false");
    b.addEventListener("click", () => {
      if (chosen.has(h)) chosen.delete(h);
      else chosen.add(h);
      b.setAttribute("aria-pressed", String(chosen.has(h)));
    });
    box.append(b);
  }
}

async function save() {
  if (busy) return;
  const note = $("note").value;
  const pageOk = isSaveableUrl(tab?.url);
  // A browser page can't be saved; its note can, as an idea.
  const input = pageOk ? { url: tab.url, note, for: [...chosen] } : { text: note, for: [...chosen] };
  busy = true;
  $("save").disabled = true;
  show({ kind: "pending" });
  const result = await chrome.runtime.sendMessage({ type: "save", input, tabId: tab?.id });
  busy = false;
  $("save").disabled = false;
  show(result);
  await showQueue();
  if (result?.kind === "saved") setTimeout(() => window.close(), 1200);
}

async function showQueue() {
  const { queue = [] } = await chrome.storage.local.get("queue");
  $("queue").textContent = queue.length ? `${queue.length} waiting to retry. They go with your next save, or on their own within 30 minutes.` : "";
}

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const settings = withDefaults(await chrome.storage.local.get(["base", "key", "handles"]));
  renderChips(settings.handles);
  const pageOk = isSaveableUrl(tab?.url);
  $("title").textContent = pageOk ? tab.title || tab.url : "This page can't be saved";
  $("url").textContent = pageOk ? tab.url : "Only web pages can. Write a note to save it as an idea.";
  $("save").textContent = pageOk ? "Save" : "Save idea";
  const sel = pageOk && tab.id != null ? await readSelection(tab.id) : "";
  $("note").value = Array.from(sel.trim()).slice(0, NOTE_MAX).join("");
  $("note").focus();
  const { last } = await chrome.storage.local.get("last");
  if (last) show(last, last.label ? `last: ${last.label}` : "");
  if (!settings.key) {
    const s = $("status");
    s.dataset.tone = "queued";
    s.textContent = "No key yet. Open Options to add it; saves wait until then.";
  }
  await showQueue();
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") window.close();
  else if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !(e.target instanceof HTMLButtonElement)) {
    e.preventDefault();
    save();
  }
});
$("save").addEventListener("click", save);
$("options").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});
init();
