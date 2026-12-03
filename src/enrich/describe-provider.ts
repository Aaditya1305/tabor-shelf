import { readFileSync } from "node:fs";
import { ModelFailure, type DirectFn } from "./describe.ts";

type Env = Record<string, string | undefined>;
export const CALL_TIMEOUT_MS = 60_000;
const RESPONSE_CAP = 1_000_000;

/** The optional local adapter is absent from public releases. No login or subprocess fallback there. */
async function optionalDefault(env: Env): Promise<DirectFn | undefined> {
  const path = "./private-default.ts";
  try { return await (await import(path)).privateDirect(env); }
  catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") return undefined;
    throw new ModelFailure("error", "provider unavailable");
  }
}

export async function configuredDirect(env: Env = process.env, deps: {
  fetch?: typeof fetch;
  loadPrivate?: (env: Env) => Promise<DirectFn | undefined>;
} = {}): Promise<DirectFn | undefined> {
  const values = [env.TABOR_DESCRIBE_URL, env.TABOR_DESCRIBE_MODEL, env.TABOR_DESCRIBE_KEY_FILE];
  if (!values.some(Boolean)) return (deps.loadPrivate ?? optionalDefault)(env);
  if (!values.every((v) => v?.trim())) throw new ModelFailure("error", "incomplete description provider configuration");
  let url: URL;
  try { url = new URL(env.TABOR_DESCRIBE_URL!); } catch { throw new ModelFailure("error", "invalid description endpoint"); }
  if (url.username || url.password || url.hash || !(url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new ModelFailure("error", "description endpoint requires HTTPS or local HTTP");
  }
  return async (prompt, opts) => {
    const started = performance.now();
    try {
      const key = readFileSync(env.TABOR_DESCRIBE_KEY_FILE!, "utf8").trim();
      if (!key || /[\r\n]/.test(key)) throw new Error();
      const response = await (deps.fetch ?? fetch)(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: env.TABOR_DESCRIBE_MODEL, messages: [
          { role: "system", content: opts.system }, { role: "user", content: prompt },
        ], response_format: { type: "json_object" }, max_completion_tokens: 1200, stream: false }),
      });
      if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(); }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > RESPONSE_CAP) throw new Error();
          chunks.push(value);
        }
      } finally { await reader.cancel(); }
      // Cut any credential echo before parsing, persisting or returning model text.
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8").replaceAll(key, "[redacted]"));
      const text = payload.choices?.[0]?.message?.content;
      if (typeof text !== "string") throw new Error();
      const count = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
      return { text, tokens: { input: count(payload.usage?.prompt_tokens), output: count(payload.usage?.completion_tokens) },
        ms: Math.round(performance.now() - started), model: env.TABOR_DESCRIBE_MODEL! };
    } catch {
      // Never retain provider bodies, fetch errors, file paths or authorization values.
      throw new ModelFailure("error", "description provider failed");
    }
  };
}
