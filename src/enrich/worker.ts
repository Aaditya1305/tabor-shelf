// The enrichment worker (spec part 4): takes pending items in batches, and for each one fetches its metadata, describes
// it, embeds it, and writes the result through the store's hooks. An item stays searchable by word all along: the
// worker never holds a store lock or blocks a save. It writes only title, description, classifiers, enrichment and the
// vector; a saver's note is read for the prompt and the embedding and never written.
//
// A failure is retried with backoff up to `attempts` times in all, then the item is marked failed with its reason code.
// Fetch and describe results are kept across attempts, so a retry after an embed error doesn't spend tokens again.
// Log lines are {id, ms, tokens, outcome}: no URL, no title, no note, no fetched or generated text.
import type { Embedder, EnrichmentStore, EnrichmentUpdate, PendingItem, ReasonCode } from "./interface.ts";
import { EnrichError, RETRYABLE } from "./errors.ts";
import { fetchMeta, hostOf, platformOf, type FetchDeps, type FetchedMeta } from "./fetch-meta.ts";
import { describe, type DescribeResult, type DirectFn, type Effort } from "./describe.ts";

export interface LogLine {
  id: string;
  ms: number;
  tokens: { input: number; output: number } | null;
  outcome: "done" | `failed:${ReasonCode}` | `retry:${ReasonCode}` | "error";
}

export interface WorkerDeps extends FetchDeps {
  store: EnrichmentStore;
  embedder: Embedder;
  direct?: DirectFn;
  env?: Record<string, string | undefined>;
  log?: (line: LogLine) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface WorkerOptions {
  /** Items to take in this run (default: until none are pending). */
  limit?: number;
  /** Items per pendingEnrichment call (default 10). */
  batch?: number;
  /** Items in flight at once (default 2). */
  concurrency?: number;
  /** Attempts per item in all, the first included (default 3). */
  attempts?: number;
  /** Waits before the 2nd, 3rd, ... attempt (default 2 s, 8 s). */
  backoffMs?: number[];
  model?: string;
  effort?: Effort;
}

export interface ItemResult {
  id: string;
  outcome: "done" | "failed" | "error";
  error?: ReasonCode;
  ms: number;
  tokens: { input: number; output: number };
  attempts: number;
}

export interface Summary {
  items: number;
  done: number;
  failed: number;
  tokensIn: number;
  tokensOut: number;
  ms: number;
  results: ItemResult[];
}

export const DEFAULTS = { batch: 10, concurrency: 2, attempts: 3, backoffMs: [2_000, 8_000] } as const;
const EMBED_TEXT_CAP = 4000;

export const defaultLog = (line: LogLine) => process.stderr.write(`${JSON.stringify(line)}\n`);
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** What the embedding sees: title, description, the savers' notes and an idea's text. */
export function embeddingText(parts: { title?: string | undefined; description: string; notes: string[]; text?: string | undefined }): string {
  const s = [parts.title, parts.description, ...parts.notes, parts.text].filter((p): p is string => Boolean(p && p.trim())).join("\n");
  return s.length > EMBED_TEXT_CAP ? s.slice(0, EMBED_TEXT_CAP) : s;
}

function sourceOf(item: PendingItem, fetched: FetchedMeta | undefined): string {
  if (item.kind === "idea") return "shelf";
  if (fetched) return fetched.source;
  try { return hostOf(new URL(item.url!)); } catch { return "web"; }
}

/** Enriches one item to a final state: done, or failed with a reason code. Never throws for an item's own failure. */
export async function enrichOne(item: PendingItem, deps: WorkerDeps, opts: WorkerOptions = {}): Promise<ItemResult> {
  const log = deps.log ?? defaultLog;
  const sleep = deps.sleep ?? defaultSleep;
  const attempts = Math.max(1, opts.attempts ?? DEFAULTS.attempts);
  const backoff = opts.backoffMs ?? DEFAULTS.backoffMs;
  const t0 = performance.now();
  const tokens = { input: 0, output: 0 };
  const elapsed = () => Math.round(performance.now() - t0);
  let fetched: FetchedMeta | undefined;
  let described: DescribeResult | undefined;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      if (item.kind === "link" && item.url && !fetched) fetched = await fetchMeta(item.url, deps);
      const title = item.title ?? fetched?.meta.title;
      if (!described) {
        const platform = item.url ? safePlatform(item.url) : undefined;
        described = await describe({
          id: item.id,
          kind: item.kind,
          ...(item.url ? { url: item.url } : {}),
          ...(item.text ? { text: item.text } : {}),
          ...(title ? { title } : {}),
          notes: item.notes,
          ...(fetched ? { meta: fetched.meta } : {}),
          ...(platform ? { platform } : {}),
          source: sourceOf(item, fetched),
        }, { ...(deps.env ? { env: deps.env } : {}), ...(deps.direct ? { direct: deps.direct } : {}), ...(opts.model ? { model: opts.model } : {}), ...(opts.effort ? { effort: opts.effort } : {}) });
        tokens.input += described.tokens.input;
        tokens.output += described.tokens.output;
      }
      const newTitle = item.title ? undefined : (fetched?.meta.title ?? described.title);
      const text = embeddingText({ title: item.title ?? newTitle, description: described.description, notes: item.notes, text: item.text });
      let vector: Float32Array | undefined;
      try {
        [vector] = await deps.embedder.embed([text]);
      } catch {
        throw new EnrichError("embed-error");
      }
      if (!(vector instanceof Float32Array) || vector.length !== deps.embedder.dims || !vector.every(Number.isFinite)) throw new EnrichError("embed-error");
      await deps.store.setVector(item.id, deps.embedder.model, vector);
      const update: EnrichmentUpdate = {
        state: "done",
        ...(newTitle ? { title: newTitle } : {}),
        ...(described.description ? { description: described.description } : {}),
        classifiers: described.classifiers,
        model: described.model,
      };
      await deps.store.setEnrichment(item.id, update);
      log({ id: item.id, ms: elapsed(), tokens, outcome: "done" });
      return { id: item.id, outcome: "done", ms: elapsed(), tokens, attempts: attempt };
    } catch (e) {
      if (!(e instanceof EnrichError)) {
        // The store or something unforeseen: no state is written (it may be the store that failed). Only the name is kept.
        log({ id: item.id, ms: elapsed(), tokens, outcome: "error" });
        return { id: item.id, outcome: "error", ms: elapsed(), tokens, attempts: attempt };
      }
      if (attempt < attempts && RETRYABLE.has(e.code)) {
        log({ id: item.id, ms: elapsed(), tokens, outcome: `retry:${e.code}` });
        await sleep(backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 0);
        continue;
      }
      try {
        await deps.store.setEnrichment(item.id, { state: "failed", error: e.code });
      } catch {
        log({ id: item.id, ms: elapsed(), tokens, outcome: "error" });
        return { id: item.id, outcome: "error", ms: elapsed(), tokens, attempts: attempt };
      }
      log({ id: item.id, ms: elapsed(), tokens, outcome: `failed:${e.code}` });
      return { id: item.id, outcome: "failed", error: e.code, ms: elapsed(), tokens, attempts: attempt };
    }
  }
  /* c8 ignore next */
  throw new Error("unreachable");
}

const safePlatform = (url: string) => { try { return platformOf(new URL(url)); } catch { return undefined; } };

async function pool<T, R>(items: T[], size: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(lanes);
  return out;
}

/** One pass: batches of pending items until `limit` items are taken or none are left. */
export async function runOnce(deps: WorkerDeps, opts: WorkerOptions = {}): Promise<Summary> {
  const t0 = performance.now();
  const limit = opts.limit ?? Infinity;
  const batch = Math.max(1, opts.batch ?? DEFAULTS.batch);
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULTS.concurrency);
  const seen = new Set<string>();
  const results: ItemResult[] = [];
  while (results.length < limit) {
    const want = Math.min(batch, limit - results.length);
    // An item that comes back after this pass took it (its write failed) is left for the next pass.
    const items = (await deps.store.pendingEnrichment(want)).filter((i) => !seen.has(i.id)).slice(0, want);
    if (items.length === 0) break;
    for (const i of items) seen.add(i.id);
    results.push(...(await pool(items, concurrency, (i) => enrichOne(i, deps, opts))));
  }
  return summarize(results, Math.round(performance.now() - t0));
}

export function summarize(results: ItemResult[], ms: number): Summary {
  return {
    items: results.length,
    done: results.filter((r) => r.outcome === "done").length,
    failed: results.filter((r) => r.outcome !== "done").length,
    tokensIn: results.reduce((n, r) => n + r.tokens.input, 0),
    tokensOut: results.reduce((n, r) => n + r.tokens.output, 0),
    ms,
    results,
  };
}

/** Runs passes until the signal aborts, waiting `idleMs` after a pass that found nothing. */
export async function runForever(deps: WorkerDeps, opts: WorkerOptions & { idleMs?: number; signal?: AbortSignal; onPass?: (s: Summary) => void } = {}): Promise<void> {
  const sleep = deps.sleep ?? defaultSleep;
  while (!opts.signal?.aborted) {
    let s: Summary | undefined;
    try {
      s = await runOnce(deps, { ...opts, limit: opts.batch ?? DEFAULTS.batch });
    } catch {
      s = undefined; // the store itself failed: wait, never spin
    }
    if (s && s.items > 0) opts.onPass?.(s);
    // Sleep after an empty pass, a failed pass, or a pass where nothing got done, so items the store keeps handing
    // back can't make the loop spin.
    if (!s || s.items === 0 || s.done === 0) await sleep(opts.idleMs ?? 5_000);
  }
}
