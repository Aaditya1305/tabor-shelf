// Service worker: every save goes through here, from the shortcut, the context menu or the popup.
// A save shows "…" at once, then ✓ (saved), = (already on the shelf) or ! (queued to retry, or refused).
// Failed sends wait in chrome.storage.local and go again on the 5-minute alarm. The key is never logged.
import { buildPayload } from "./lib/payload.js";
import { withDefaults } from "./lib/settings.js";
import { enqueue, dueEntries, markFailed, removeEntry } from "./lib/queue.js";
import { postSave, present } from "./lib/api.js";

const ALARM = "tabor-retry";
const MENU_LINK = "tabor-save-link";
const MENU_SELECTION = "tabor-save-selection";

const getSettings = async () => withDefaults(await chrome.storage.local.get(["base", "key", "handles"]));
const getQueue = async () => (await chrome.storage.local.get("queue")).queue ?? [];

async function setBadge(tabId, result) {
  const p = present(result);
  const where = tabId != null ? { tabId } : {};
  try {
    await chrome.action.setBadgeBackgroundColor({ ...where, color: p.color });
    await chrome.action.setBadgeText({ ...where, text: p.badge });
  } catch {
    // The tab may have closed.
  }
  if (p.tone === "ok" || p.tone === "same") setTimeout(() => chrome.action.setBadgeText({ ...where, text: "" }).catch(() => {}), 4000);
}

/** A short label for the last-result line: the link or the idea's first words, never the key. */
const labelOf = (body) => (body.url ?? body.text ?? "").slice(0, 120);

async function remember(result, body) {
  await chrome.storage.local.set({ last: { ...result, label: body ? labelOf(body) : "", at: Date.now() } });
}

/** One save. Returns what to show: saved, queued or refused. */
async function save(input, tabId) {
  const built = buildPayload(input);
  if (!built.ok) {
    const result = { kind: "refused", code: built.reason, message: built.message };
    await setBadge(tabId, result);
    await remember(result, null);
    return result;
  }
  await setBadge(tabId, { kind: "pending" });
  const settings = await getSettings();
  const sent = await postSave(settings, built.body);
  let result = sent;
  if (sent.kind === "retry") {
    const queue = enqueue(await getQueue(), built.body, Date.now(), sent.reason);
    await chrome.storage.local.set({ queue });
    result = { kind: "queued", reason: sent.reason };
    await showQueueBadge();
  }
  await setBadge(tabId, result);
  await remember(result, built.body);
  // The shelf just answered, so everything waiting goes now, due or not.
  if (sent.kind === "saved") drain(true).catch(() => {});
  return result;
}

let draining = false;
/** Sends what waits in the queue. `force` sends everything now (after new settings), not only what is due. */
async function drain(force = false) {
  if (draining) return;
  draining = true;
  try {
    const settings = await getSettings();
    if (!settings.key) return;
    for (const entry of dueEntries(await getQueue(), Date.now(), force)) {
      const sent = await postSave(settings, entry.body);
      const queue = await getQueue();
      if (sent.kind === "retry") {
        await chrome.storage.local.set({ queue: markFailed(queue, entry.id, Date.now(), sent.reason) });
        if (sent.reason === "offline" || sent.reason === "auth" || sent.reason === "timeout") break;
      } else {
        await chrome.storage.local.set({ queue: removeEntry(queue, entry.id) });
        await remember(sent, entry.body);
      }
    }
    await showQueueBadge();
  } finally {
    draining = false;
  }
}

/** While saves wait, the toolbar shows how many. */
async function showQueueBadge() {
  const n = (await getQueue()).length;
  await chrome.action.setBadgeBackgroundColor({ color: "#bc4c00" });
  await chrome.action.setBadgeText({ text: n ? String(n) : "" });
}

/** The selected text in the tab, or "" (a browser page, or no selection). */
async function readSelection(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: () => String(getSelection() ?? "") });
    return typeof res?.result === "string" ? res.result : "";
  } catch {
    return "";
  }
}

async function activeTab(tab) {
  if (tab?.id != null) return tab;
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  return t;
}

function setup() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: MENU_LINK, title: "Save link to Tabor", contexts: ["link"] });
    chrome.contextMenus.create({ id: MENU_SELECTION, title: "Save selection to Tabor", contexts: ["selection"] });
  });
  chrome.alarms.create(ALARM, { periodInMinutes: 5 });
}

chrome.runtime.onInstalled.addListener(setup);
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.get(ALARM).then((a) => a || chrome.alarms.create(ALARM, { periodInMinutes: 5 }));
  drain().catch(() => {});
});

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === ALARM) drain().catch(() => {});
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== "save-to-tabor") return;
  const t = await activeTab(tab);
  if (!t) return;
  const note = t.id != null ? await readSelection(t.id) : "";
  await save({ url: t.url ?? "", note }, t.id);
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === MENU_LINK) await save({ url: info.linkUrl ?? "" }, tab?.id);
  else if (info.menuItemId === MENU_SELECTION) await save({ url: info.pageUrl ?? tab?.url ?? "", note: info.selectionText ?? "" }, tab?.id);
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (msg?.type === "save") {
    save(msg.input, msg.tabId).then(reply, () => reply({ kind: "queued", reason: "offline" }));
    return true;
  }
  if (msg?.type === "drain") {
    drain(true).then(() => reply({ ok: true }), () => reply({ ok: false }));
    return true;
  }
  return false;
});
