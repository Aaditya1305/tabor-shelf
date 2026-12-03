// The Helium extension's pure parts (spec part 9): building the save body, refusing pages no one else could open,
// the retry queue and its backoff, reading the server's answers, the badge for each result, and the settings rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPayload, isSaveableUrl, cleanNote, cleanHandles, NOTE_MAX } from "../clients/helium-extension/lib/payload.js";
import { enqueue, dueEntries, markFailed, removeEntry, backoffMs, BACKOFF_MS, type QueueEntry } from "../clients/helium-extension/lib/queue.js";
import { interpretResponse, postSave, checkHealth, present, type FetchLike } from "../clients/helium-extension/lib/api.js";
import { normalizeBase, isSafeBase, originPattern, parseHandles, withDefaults, DEFAULT_BASE, DEFAULT_HANDLES } from "../clients/helium-extension/lib/settings.js";

test("web pages are saveable; browser, file and extension pages are not", () => {
  for (const u of ["https://example.com/a", "http://example.org", "https://x.com/someone/status/1", "https://vm.tiktok.com/ZMabc/"]) {
    assert.equal(isSaveableUrl(u), true, u);
  }
  for (const u of [
    "chrome://extensions", "about:blank", "file:///home/someone/a.html", "chrome-extension://abcdef/popup.html",
    "view-source:https://example.com", "data:text/html,hi", "javascript:alert(1)", "edge://settings", "devtools://x",
    "https://chromewebstore.google.com/detail/x", "https://chrome.google.com/webstore/detail/x", "", "not a url", undefined,
  ]) {
    assert.equal(isSaveableUrl(u), false, String(u));
  }
});

test("a page save carries the url as the browser has it, the note and the for handles", () => {
  const r = buildPayload({ url: " https://www.instagram.com/reel/ABC123/?igsh=xyz ", note: "  the lighting  ", for: ["researcher", "@Writer", "researcher", "Bad Handle", "x"] });
  assert.deepEqual(r, { ok: true, body: { url: "https://www.instagram.com/reel/ABC123/?igsh=xyz", note: "the lighting", for: ["researcher", "writer"] } });
});

test("an idea carries text and no url; empty note and for are left out", () => {
  assert.deepEqual(buildPayload({ text: "  a bare idea ", note: "", for: [] }), { ok: true, body: { text: "a bare idea" } });
});

test("exactly one of url or text", () => {
  assert.equal(buildPayload({ url: "https://a.example", text: "b" }).ok, false);
  assert.deepEqual(buildPayload({}), { ok: false, reason: "empty", message: "Nothing to save." });
  assert.equal(buildPayload(null).ok, false);
  const r = buildPayload({ url: "chrome://newtab" });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.reason, "unsaveable-url");
});

test("a note is cut to 2000 characters without splitting an emoji", () => {
  const long = "🎬".repeat(NOTE_MAX + 50);
  const note = cleanNote(long);
  assert.equal(Array.from(note).length, NOTE_MAX);
  assert.ok(note.endsWith("🎬"));
  assert.equal(cleanNote("a\r\nb\r"), "a\nb");
  assert.equal(cleanNote(undefined), "");
  const r = buildPayload({ url: "https://a.example", note: long });
  assert.ok(r.ok && Array.from(r.body.note ?? "").length === NOTE_MAX);
});

test("handles are lowercased, de-duplicated and checked", () => {
  assert.deepEqual(cleanHandles(["Researcher", "researcher", "1abc", "ab", "a", "a".repeat(33), 7, "kit-lead"]), ["researcher", "ab", "kit-lead"]);
  assert.deepEqual(cleanHandles("researcher"), []);
});

test("backoff grows 1m, 5m, 15m, then stays at 30m", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 50].map(backoffMs), [60_000, 300_000, 900_000, 1_800_000, 1_800_000, 1_800_000]);
  assert.equal(backoffMs(0), BACKOFF_MS[0]);
});

test("the queue keeps one copy of a save, sends the due ones oldest first, and reschedules failures", () => {
  let n = 0;
  const id = () => `e${++n}`;
  let q: QueueEntry[] = enqueue([], { url: "https://a.example" }, 1000, "offline", id);
  q = enqueue(q, { url: "https://a.example" }, 2000, "offline", id);
  assert.equal(q.length, 1, "the same save twice is one entry");
  q = enqueue(q, { url: "https://a.example", note: "other" }, 3000, "http-503", id);
  q = enqueue(q, { text: "idea" }, 500, "offline", id);
  assert.equal(q.length, 3);
  assert.deepEqual(dueEntries(q, 1000).map((e) => e.id), [], "nothing due before the first wait");
  assert.deepEqual(dueEntries(q, 1000 + 60_000).map((e) => e.id), ["e3", "e1"], "oldest first");
  assert.deepEqual(dueEntries(q, 0, true).map((e) => e.id), ["e3", "e1", "e2"], "force takes all");
  q = markFailed(q, "e1", 100_000, "timeout");
  const e1 = q.find((e) => e.id === "e1");
  assert.equal(e1?.attempts, 2);
  assert.equal(e1?.nextAt, 100_000 + 300_000);
  assert.equal(e1?.lastError, "timeout");
  q = removeEntry(q, "e1");
  assert.deepEqual(q.map((e) => e.id), ["e2", "e3"]);
  assert.deepEqual(dueEntries(undefined, 0), []);
});

test("server answers: saved, retry (key, rate, server, network) or refused", () => {
  assert.deepEqual(interpretResponse(200, { outcome: "created", id: "01J", state: "kept" }), { kind: "saved", outcome: "created", id: "01J", state: "kept" });
  assert.deepEqual(interpretResponse(200, { outcome: "already-saved", state: "kept" }), { kind: "saved", outcome: "already-saved", state: "kept" });
  assert.deepEqual(interpretResponse(200, { outcome: "nope" }), { kind: "retry", reason: "bad-response" });
  assert.deepEqual(interpretResponse(401, { error: { code: "unauthorized", message: "no" } }), { kind: "retry", reason: "auth", code: "unauthorized" });
  assert.equal(interpretResponse(429, null).kind, "retry");
  assert.equal(interpretResponse(503, null).kind, "retry");
  assert.deepEqual(interpretResponse(400, { error: { code: "denied-host", message: "That host is refused." } }), { kind: "refused", code: "denied-host", message: "That host is refused." });
  assert.deepEqual(interpretResponse(413, null), { kind: "refused", code: "http-413", message: "" });
});

const KEY = "tsk_synthetic-test-key-not-real"; // Synthetic key fixture
const fakeFetch = (status: number, json: unknown, seen: Array<{ url: string; init: any }> = []): FetchLike => async (url, init) => {
  seen.push({ url, init });
  return { status, ok: status < 300, json: async () => json };
};

test("postSave sends the body with the bearer key to the base only, and never puts the key in its result", async () => {
  const seen: Array<{ url: string; init: any }> = [];
  const r = await postSave({ base: "http://localhost:8787", key: KEY }, { url: "https://a.example" }, fakeFetch(200, { outcome: "created", id: "01J", state: "kept" }, seen));
  assert.deepEqual(r, { kind: "saved", outcome: "created", id: "01J", state: "kept" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.url, "http://localhost:8787/v1/save");
  assert.equal(seen[0]?.init.method, "POST");
  assert.equal(seen[0]?.init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(seen[0]?.init.credentials, "omit");
  assert.deepEqual(JSON.parse(seen[0]?.init.body), { url: "https://a.example" });
  const refused = await postSave({ base: "http://localhost:8787", key: KEY }, { url: "https://a.example" }, fakeFetch(401, { error: { code: "unauthorized", message: KEY } }));
  assert.ok(!JSON.stringify(refused).includes(KEY), "a 401 result doesn't carry the key, even if the server echoed it");
});

test("postSave queues instead of throwing: no key, offline, timeout", async () => {
  assert.deepEqual(await postSave({ base: "http://localhost:8787", key: "" }, { url: "https://a.example" }, fakeFetch(200, {})), { kind: "retry", reason: "no-key" });
  const offline: FetchLike = async () => { throw new TypeError("Failed to fetch"); };
  assert.deepEqual(await postSave({ base: "http://localhost:8787", key: KEY }, { url: "https://a.example" }, offline), { kind: "retry", reason: "offline" });
  const slow: FetchLike = async () => { throw new DOMException("timed out", "TimeoutError"); };
  assert.deepEqual(await postSave({ base: "http://localhost:8787", key: KEY }, { url: "https://a.example" }, slow), { kind: "retry", reason: "timeout" });
  const notJson: FetchLike = async () => ({ status: 502, ok: false, json: async () => { throw new SyntaxError("x"); } });
  assert.equal((await postSave({ base: "http://localhost:8787", key: KEY }, { text: "i" }, notJson)).kind, "retry");
});

test("the health check sends no key", async () => {
  const seen: Array<{ url: string; init: any }> = [];
  assert.deepEqual(await checkHealth("http://localhost:8787", fakeFetch(200, { ok: true, version: "0.1.0" }, seen)), { ok: true, version: "0.1.0" });
  assert.equal(seen[0]?.url, "http://localhost:8787/v1/health");
  assert.equal(seen[0]?.init.headers, undefined);
  assert.deepEqual(await checkHealth("http://localhost:8787", fakeFetch(500, null)), { ok: false, reason: "http-500" });
});

test("each result has its badge: ✓ saved, = already, ! queued or refused", () => {
  assert.equal(present({ kind: "saved", outcome: "created", state: "kept" }).badge, "✓");
  assert.equal(present({ kind: "saved", outcome: "added-saver" }).badge, "✓");
  assert.equal(present({ kind: "saved", outcome: "created", state: "suggested" }).text, "Saved, as a suggestion");
  const same = present({ kind: "saved", outcome: "already-saved" });
  assert.equal(same.badge, "=");
  assert.equal(same.text, "Already on your shelf");
  const queued = present({ kind: "queued", reason: "offline" });
  assert.equal(queued.badge, "!");
  assert.match(queued.text, /will retry/);
  assert.match(present({ kind: "queued", reason: "auth" }).text, /key was refused/);
  const refused = present({ kind: "refused", code: "denied-host", message: "That host is refused." });
  assert.equal(refused.badge, "!");
  assert.notEqual(refused.color, queued.color);
  assert.equal(present({ kind: "pending" }).badge, "…");
  assert.equal(present(null).badge, "");
});

test("settings: base URL, where plain http is allowed, the host pattern, handles", () => {
  assert.equal(normalizeBase(" http://localhost:8787/ "), "http://localhost:8787");
  assert.equal(normalizeBase("https://shelf.example.com/tabor/"), "https://shelf.example.com/tabor");
  assert.equal(normalizeBase("ftp://a.example"), null);
  assert.equal(normalizeBase("https://user:pw@example.com"), null);
  assert.equal(normalizeBase("nonsense"), null);
  for (const b of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787", "http://100.101.102.103:8787", "https://shelf.example.com:8787", "https://shelf.example.com"]) {
    assert.equal(isSafeBase(b), true, b);
  }
  for (const b of ["http://shelf.example.com", "http://192.168.1.20:8787", "http://100.200.1.1", "http://10.0.0.5"]) {
    assert.equal(isSafeBase(b), false, b);
  }
  assert.equal(originPattern("http://localhost:8787"), "http://localhost/*");
  assert.equal(originPattern("https://shelf.example.com/tabor"), "https://shelf.example.com/*");
  assert.deepEqual(parseHandles("researcher, Writer\n@reviewer  bad_handle coordinator"), ["researcher", "writer", "reviewer", "coordinator"]);
  assert.deepEqual(withDefaults({}), { base: DEFAULT_BASE, key: "", handles: DEFAULT_HANDLES });
  assert.deepEqual(withDefaults({ base: "https://s.example/", key: KEY, handles: ["researcher"] }), { base: "https://s.example", key: KEY, handles: ["researcher"] });
  assert.ok(DEFAULT_HANDLES.includes("my-agent"));
});

test("the manifest asks for no broad host access up front and binds Alt+Shift+S", async () => {
  const { readFileSync } = await import("node:fs");
  const m = JSON.parse(readFileSync(new URL("../clients/helium-extension/manifest.json", import.meta.url), "utf8"));
  assert.equal(m.manifest_version, 3);
  assert.equal(m.host_permissions, undefined, "no host access until options asks for the one address");
  assert.deepEqual([...m.permissions].sort(), ["activeTab", "alarms", "contextMenus", "scripting", "storage"]);
  assert.equal(m.commands["save-to-tabor"].suggested_key.default, "Alt+Shift+S");
  assert.equal(m.background.type, "module");
  assert.equal(m.action.default_popup, "popup.html");
});
