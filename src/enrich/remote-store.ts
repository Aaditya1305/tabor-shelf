// The enrichment worker's store over HTTP, for a worker on another machine than the shelf (enrichment runs on the PC;
// the server may run elsewhere). It speaks the server's /v1/enrich routes with a key holding shelf:enrich:
//   GET  <base>/v1/enrich/pending?limit=N      -> {items: PendingItem[]}
//   POST <base>/v1/enrich/:id                  {state, title?, description?, classifiers?, model?, error?}
//   POST <base>/v1/enrich/:id/vector           {model, dims, vector: base64 little-endian Float32}
// Config: TABOR_ENRICH_URL (https, or http to localhost) and TABOR_ENRICH_KEY_FILE. The key is read from the file at
// each call and never logged, stored or put in an error; errors carry the status and the server's reason code only.
import { readFileSync } from "node:fs";
import type { EnrichmentStore, EnrichmentUpdate, PendingItem } from "./interface.ts";

export type RemoteFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface RemoteStoreConfig {
  url?: string | undefined;
  keyFile?: string | undefined;
  fetch?: RemoteFetch;
  timeoutMs?: number;
}

const CODE = /^[a-z][a-z0-9-]{1,63}$/;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export class RemoteStoreError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(`enrich server: ${status} ${code}`);
    this.status = status;
    this.code = code;
  }
}

function baseUrl(raw: string | undefined): URL {
  if (!raw) throw new Error("set TABOR_ENRICH_URL");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("TABOR_ENRICH_URL is not a URL");
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))) {
    throw new Error("TABOR_ENRICH_URL must be https (plain http only to localhost)");
  }
  if (!u.pathname.endsWith("/")) u.pathname += "/";
  return u;
}

export class RemoteEnrichmentStore implements EnrichmentStore {
  private readonly base: URL;
  private readonly keyFile: string;
  private readonly doFetch: RemoteFetch;
  private readonly timeoutMs: number;

  constructor(config: RemoteStoreConfig = {}) {
    this.base = baseUrl(config.url ?? process.env.TABOR_ENRICH_URL);
    const keyFile = config.keyFile ?? process.env.TABOR_ENRICH_KEY_FILE;
    if (!keyFile) throw new Error("set TABOR_ENRICH_KEY_FILE");
    this.keyFile = keyFile;
    this.doFetch = config.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = config.timeoutMs ?? 15_000;
  }

  private key(): string {
    let key: string;
    try {
      key = readFileSync(this.keyFile, "utf8").trim();
    } catch {
      throw new Error("the enrich key file can't be read");
    }
    if (!key) throw new Error("the enrich key file is empty");
    return key;
  }

  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const url = new URL(path, this.base).href;
    let res: Awaited<ReturnType<RemoteFetch>>;
    try {
      res = await this.doFetch(url, {
        method,
        headers: { authorization: `Bearer ${this.key()}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && /key file/.test(err.message)) throw err;
      throw new RemoteStoreError(0, "network");
    }
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (res.status < 200 || res.status >= 300) {
      const code = (json as { error?: { code?: unknown } } | null)?.error?.code;
      throw new RemoteStoreError(res.status, typeof code === "string" && CODE.test(code) ? code : `http-${res.status}`);
    }
    return json;
  }

  async pendingEnrichment(limit: number): Promise<PendingItem[]> {
    const n = Math.max(1, Math.min(50, Math.floor(limit) || 10));
    const out = (await this.call("GET", `v1/enrich/pending?limit=${n}`)) as { items?: unknown } | null;
    if (!out || !Array.isArray(out.items)) throw new RemoteStoreError(200, "bad-answer");
    return out.items.flatMap((x: any): PendingItem[] => {
      if (!x || typeof x.id !== "string" || !ULID.test(x.id) || (x.kind !== "link" && x.kind !== "idea")) return [];
      return [{
        id: x.id, kind: x.kind,
        notes: Array.isArray(x.notes) ? x.notes.filter((s: unknown): s is string => typeof s === "string") : [],
        ...(typeof x.url === "string" ? { url: x.url } : {}),
        ...(typeof x.text === "string" ? { text: x.text } : {}),
        ...(typeof x.title === "string" ? { title: x.title } : {}),
      }];
    });
  }

  async setEnrichment(id: string, update: EnrichmentUpdate): Promise<void> {
    await this.call("POST", `v1/enrich/${encodeURIComponent(id)}`, update);
  }

  async setVector(id: string, model: string, vector: Float32Array): Promise<void> {
    const bytes = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
    await this.call("POST", `v1/enrich/${encodeURIComponent(id)}/vector`, { model, dims: vector.length, vector: bytes.toString("base64") });
  }
}
