#!/usr/bin/env -S node --experimental-strip-types --no-warnings
// Runs the enrichment worker (spec part 4).
//
//   node --experimental-strip-types --no-warnings bin/enrich.ts --once --limit 20 --fixture items.json
//   node --experimental-strip-types --no-warnings bin/enrich.ts --measure 24 [--embed none]
//
// --once runs one pass and prints {done, failed, tokensIn, tokensOut, ms}; without it the worker keeps polling until
// Ctrl-C. --measure N enriches N items (from --fixture, or the APP-17 corpus in experiments/embed/corpus.ts) on an
// in-memory store and prints totals, per-item averages and projections for the cost card. Model calls go through
// configured provider. Per-item log lines on stderr carry {id, ms, tokens, outcome}
// only. Without --fixture or --measure, items come from the shelf: over HTTP from TABOR_ENRICH_URL with the shelf:enrich key
// in TABOR_ENRICH_KEY_FILE when TABOR_ENRICH_URL is set (the worker on the PC, the server elsewhere), else straight from
// the local db at TABOR_DB. A shelf run embeds with the store's MiniLM (src/store/embed-minilm.ts), whose model name is
// the one the server's meaning search and its vector route expect.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Embedder, EnrichmentStore, PendingItem } from "../src/enrich/interface.ts";
import { MemoryStore } from "../src/enrich/memory-store.ts";
import { DEFAULTS, runForever, runOnce, type Summary, type WorkerDeps, type WorkerOptions } from "../src/enrich/worker.ts";
import type { DirectFn, Effort } from "../src/enrich/describe.ts";
import { RemoteEnrichmentStore } from "../src/enrich/remote-store.ts";
import { shelfEnrichmentStore } from "../src/server/enrich-store.ts";
import { miniLmEmbedder as storeMiniLm } from "../src/store/embed-minilm.ts";
import { Shelf } from "../src/store/store.ts";

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Tests: fakes in place of the network, the model and the embedder. */
  deps?: Partial<Pick<WorkerDeps, "fetch" | "lookup" | "log" | "sleep">> & { direct?: DirectFn; embedder?: Embedder; store?: EnrichmentStore };
  /** Tests: the environment in place of process.env. */
  env?: Record<string, string | undefined>;
}

const USAGE = `usage: enrich [--once] [--limit N] [--measure N] [--fixture FILE] [--concurrency N] [--batch N]
              [--embed minilm|none] [--model M] [--effort low|medium|high]`;

class Usage extends Error {}

/** A stand-in that writes no meaning: for --measure runs of the fetch and describe steps on an in-memory store only. */
const noEmbedder: Embedder = { model: "none", dims: 1, embed: async (texts) => texts.map(() => new Float32Array([0])) };

interface Args { once: boolean; limit?: number; measure?: number; fixture?: string; concurrency?: number; batch?: number; embed: "minilm" | "none"; model?: string; effort?: Effort }

function parse(argv: string[]): Args {
  const a: Args = { once: false, embed: "minilm" };
  const num = (flag: string, v: string | undefined) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new Usage(`${flag} needs a whole number above 0`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i]!;
    const v = () => { const x = argv[++i]; if (x === undefined) throw new Usage(`${f} needs a value`); return x; };
    switch (f) {
      case "--once": a.once = true; break;
      case "--limit": a.limit = num(f, v()); break;
      case "--measure": a.measure = num(f, v()); break;
      case "--concurrency": a.concurrency = num(f, v()); break;
      case "--batch": a.batch = num(f, v()); break;
      case "--fixture": a.fixture = v(); break;
      case "--model": a.model = v(); break;
      case "--effort": { const e = v(); if (!["low", "medium", "high"].includes(e)) throw new Usage("--effort is low, medium or high"); a.effort = e as Effort; break; }
      case "--embed": { const e = v(); if (e !== "minilm" && e !== "none") throw new Usage("--embed is minilm or none"); a.embed = e; break; }
      default: throw new Usage(`unknown option ${f}`);
    }
  }
  return a;
}

function readFixture(file: string): PendingItem[] {
  const j = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!Array.isArray(j)) throw new Usage("--fixture is a JSON array of pending items");
  return j.map((x: any, n: number) => {
    if (typeof x?.id !== "string" || (x.kind !== "link" && x.kind !== "idea")) throw new Usage(`--fixture item ${n} needs id and kind`);
    return { id: x.id, kind: x.kind, notes: Array.isArray(x.notes) ? x.notes.filter((s: unknown) => typeof s === "string") : [], ...(typeof x.url === "string" ? { url: x.url } : {}), ...(typeof x.text === "string" ? { text: x.text } : {}), ...(typeof x.title === "string" ? { title: x.title } : {}) };
  });
}

/** The APP-17 corpus as pending items: seeds as links (their synthetic takes left out), the rest as ideas. */
async function corpusItems(n: number): Promise<PendingItem[]> {
  const path = "../experiments/embed/corpus.ts";
  const { CORPUS } = (await import(path)) as { CORPUS: { id: string; url?: string; title: string; text: string }[] };
  return CORPUS.slice(0, n).map((c) => (c.url ? { id: c.id, kind: "link", url: c.url, notes: [] } : { id: c.id, kind: "idea", text: `${c.title}. ${c.text}`, notes: [] }));
}

/** The shelf's store: remote when TABOR_ENRICH_URL is set, else the local db at TABOR_DB, else none. */
export function shelfStore(env: Record<string, string | undefined>): EnrichmentStore | undefined {
  if (env.TABOR_ENRICH_URL) return new RemoteEnrichmentStore({ url: env.TABOR_ENRICH_URL, keyFile: env.TABOR_ENRICH_KEY_FILE });
  if (env.TABOR_DB) return shelfEnrichmentStore(new Shelf({ path: env.TABOR_DB }));
  return undefined;
}

const pick = (s: Summary) => ({ done: s.done, failed: s.failed, tokensIn: s.tokensIn, tokensOut: s.tokensOut, ms: s.ms });

const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))]! : 0; };

/** Totals, per-item averages and projections for the cost card. */
export function measureReport(s: Summary, concurrency: number) {
  const n = Math.max(s.items, 1);
  const ms = s.results.map((r) => r.ms);
  const perItemTokens = (s.tokensIn + s.tokensOut) / n;
  const failures: Record<string, number> = {};
  for (const r of s.results) if (r.outcome !== "done") failures[r.error ?? r.outcome] = (failures[r.error ?? r.outcome] ?? 0) + 1;
  return {
    totals: { items: s.items, ...pick(s) },
    perItem: { tokensIn: Math.round(s.tokensIn / n), tokensOut: Math.round(s.tokensOut / n), msMean: Math.round(ms.reduce((a, b) => a + b, 0) / n), msP50: pct(ms, 0.5), msP95: pct(ms, 0.95) },
    failures,
    projected: Object.fromEntries([100, 2000].map((k) => [k, { tokens: Math.round(perItemTokens * k), minutes: +((s.ms / n) * k / 60_000).toFixed(1), concurrency }])),
  };
}

export async function main(argv: string[], io: Io): Promise<number> {
  let args: Args;
  try { args = parse(argv); } catch (e) { if (e instanceof Usage) { io.err(`enrich: ${e.message}`); io.err(USAGE); return 2; } throw e; }
  try {
    let store = io.deps?.store;
    if (!store) {
      if (args.fixture) store = new MemoryStore(readFixture(args.fixture).slice(0, args.measure ?? Infinity));
      else if (args.measure) store = new MemoryStore(await corpusItems(args.measure));
      else store = shelfStore(io.env ?? process.env);
      if (!store) { io.err("enrich: set TABOR_ENRICH_URL (with TABOR_ENRICH_KEY_FILE) or TABOR_DB, or pass --fixture FILE or --measure N"); return 2; }
    }
    if (args.embed === "none" && !(store instanceof MemoryStore)) { io.err("enrich: --embed none is only for in-memory runs"); return 2; }
    const embedder = io.deps?.embedder ?? (args.embed === "none" ? noEmbedder : storeMiniLm());
    const deps: WorkerDeps = { store, embedder, env: io.env ?? process.env, ...io.deps };
    const opts: WorkerOptions = {
      ...(args.limit ?? args.measure ? { limit: (args.limit ?? args.measure)! } : {}),
      ...(args.concurrency ? { concurrency: args.concurrency } : {}),
      ...(args.batch ? { batch: args.batch } : {}),
      ...(args.model ? { model: args.model } : {}),
      ...(args.effort ? { effort: args.effort } : {}),
    };
    if (args.measure) {
      io.out(JSON.stringify(measureReport(await runOnce(deps, opts), args.concurrency ?? DEFAULTS.concurrency), null, 1));
      return 0;
    }
    if (args.once) {
      io.out(JSON.stringify(pick(await runOnce(deps, opts))));
      return 0;
    }
    const stop = new AbortController();
    process.once("SIGINT", () => stop.abort());
    process.once("SIGTERM", () => stop.abort());
    await runForever(deps, { ...opts, signal: stop.signal, onPass: (s) => io.out(JSON.stringify(pick(s))) });
    return 0;
  } catch (e) {
    if (e instanceof Usage) { io.err(`enrich: ${e.message}`); return 2; }
    // our own messages only (a missing package, a bad fixture path); never a page's or model's text
    io.err(`enrich: ${e instanceof Error ? e.message.split("\n")[0]!.slice(0, 200) : "failed"}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), {
    out: (s) => process.stdout.write(`${s}\n`),
    err: (s) => process.stderr.write(`${s}\n`),
  });
}
