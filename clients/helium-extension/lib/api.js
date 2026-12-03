// Talking to the shelf: POST {base}/v1/save and GET {base}/v1/health, and what each answer means for the user.
// fetch is passed in, so tests run it without a network. The key goes only in the Authorization header to the
// configured base, and never into a result, a message or a log.

export const TIMEOUT_MS = 10_000;
const OUTCOMES = new Set(["created", "added-saver", "already-saved"]);

/** Turns an HTTP answer into one of: saved (with the outcome), retry (keep it queued) or refused (drop it, tell him).
 * 401 and 403 retry: the save is fine, the key needs fixing, and it goes once it is. */
export function interpretResponse(status, json) {
  if (status === 200 || status === 201) {
    if (json && OUTCOMES.has(json.outcome)) {
      const r = { kind: "saved", outcome: json.outcome };
      if (typeof json.id === "string") r.id = json.id;
      if (json.state === "kept" || json.state === "suggested") r.state = json.state;
      return r;
    }
    return { kind: "retry", reason: "bad-response" };
  }
  const code = typeof json?.error?.code === "string" ? json.error.code.slice(0, 64) : `http-${status}`;
  const message = typeof json?.error?.message === "string" ? json.error.message.slice(0, 300) : "";
  if (status === 401 || status === 403) return { kind: "retry", reason: "auth", code };
  if (status === 408 || status === 425 || status === 429 || status >= 500) return { kind: "retry", reason: `http-${status}`, code };
  if (status >= 400) return { kind: "refused", code, message };
  return { kind: "retry", reason: `http-${status}` };
}

/** Sends one save. Never throws: a network error or timeout is a retry. */
export async function postSave({ base, key }, body, fetchFn = fetch) {
  if (!key) return { kind: "retry", reason: "no-key" };
  let res;
  try {
    res = await fetchFn(`${base}/v1/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      credentials: "omit",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    return { kind: "retry", reason: e?.name === "TimeoutError" ? "timeout" : "offline" };
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return interpretResponse(res.status, json);
}

/** GET /v1/health, with no key. */
export async function checkHealth(base, fetchFn = fetch) {
  try {
    const res = await fetchFn(`${base}/v1/health`, { credentials: "omit", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const json = await res.json().catch(() => null);
    if (res.ok && json?.ok) return { ok: true, version: typeof json.version === "string" ? json.version.slice(0, 40) : "" };
    return { ok: false, reason: `http-${res.status}` };
  } catch (e) {
    return { ok: false, reason: e?.name === "TimeoutError" ? "timeout" : "offline" };
  }
}

const RETRY_WORDS = {
  "no-key": "no key yet: add it in the extension's options",
  auth: "the key was refused: check it in the extension's options",
  offline: "the shelf can't be reached",
  timeout: "the shelf didn't answer in time",
  "bad-response": "the shelf gave an answer this extension doesn't know",
};

/** The badge and the line shown for a result. `queued` is a retry that is now waiting in the local queue. */
export function present(result) {
  switch (result?.kind) {
    case "pending":
      return { badge: "…", color: "#6e7781", tone: "pending", text: "Saving…" };
    case "saved":
      if (result.outcome === "already-saved") return { badge: "=", color: "#0969da", tone: "same", text: "Already on your shelf" };
      return { badge: "✓", color: "#1a7f37", tone: "ok", text: result.state === "suggested" ? "Saved, as a suggestion" : "Saved to your shelf" };
    case "queued":
      return { badge: "!", color: "#bc4c00", tone: "queued", text: `Couldn't save yet, will retry: ${RETRY_WORDS[result.reason] ?? `the shelf answered ${result.reason}`}` };
    case "refused":
      return { badge: "!", color: "#cf222e", tone: "refused", text: `Not saved: ${result.message || result.code}` };
    default:
      return { badge: "", color: "#6e7781", tone: "none", text: "" };
  }
}
