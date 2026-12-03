#!/usr/bin/env -S node --experimental-strip-types --no-warnings
// Fills a shelf db with N synthetic items through the store API, for memory and load tests (APP-25). Nothing here is
// real: titles, descriptions and notes come from a seeded generator over the vocabulary, and links are on example.org.
//
//   node --experimental-strip-types --no-warnings scripts/seed-synthetic.ts --db ~/.cache/tabor-seed/shelf.db --items 5000
//   ... --embed minilm   real MiniLM q8 vectors (TABOR_MODEL_DIR; about 5 ms an item)
//   ... --embed fake     (default) deterministic vectors of the same size and model name: the same memory shape, no
//                        meaning. For memory tests and CI only; never run it on a shelf anyone uses.
//
// Each item is saved by the owner (handle owner, so it lands kept), then marked enriched with a description and
// classifiers, then given a 384-dim vector under MiniLM's model name, so the server loads it for meaning search.
// The db must be new or empty of items; the script refuses a shelf that already has items. Prints one JSON line.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ItemType, Topic } from "../src/generated/types.ts";
import { vocabulary } from "../src/generated/contract.ts";
import { miniLmEmbedder, MINILM_MODEL } from "../src/store/embed-minilm.ts";
import type { Embedder } from "../src/store/embedder.ts";
import { Shelf, type SaveInput } from "../src/store/store.ts";

const MODEL = `${MINILM_MODEL}:q8`;
const DIMS = 384;

/** Deterministic unit vectors of MiniLM's size under its model name: memory shape only, no meaning. */
export function fakeMiniLm(): Embedder {
  return {
    model: MODEL,
    dims: DIMS,
    async embed(texts) {
      return texts.map((t) => {
        let h = 2166136261;
        for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619);
        const r = rng(h);
        const v = new Float32Array(DIMS);
        let n = 0;
        for (let i = 0; i < DIMS; i++) { v[i] = r() - 0.5; n += v[i]! * v[i]!; }
        n = Math.sqrt(n) || 1;
        for (let i = 0; i < DIMS; i++) v[i]! /= n;
        return v;
      });
    },
  };
}

function rng(seed: number) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32); }

const PEOPLE = ["a solo founder", "a studio designer", "an indie developer", "a creator", "a staff engineer", "a marketer", "a producer", "a teacher"];
const VERBS = ["breaks down", "rebuilds", "explains", "tests", "compares", "sketches", "ships", "measures"];
const NOUNS = ["onboarding flow", "type scale", "deploy pipeline", "launch plan", "agent harness", "drum loop", "case study", "pricing page", "short video", "CLI tool", "backup job", "weekly review"];
const WHY = ["worth copying for the next project", "a pattern to try in the app", "good reference for the brief", "an example to show the team", "a counterpoint to what we do now"];

export interface SynthItem { save: SaveInput; title: string; description: string; type: ItemType; topics: Topic[]; why: string }

/** N synthetic items, about 90 words each (APP-17's realistic length), a quarter of them ideas. */
export function synthItems(n: number, seed = 25): SynthItem[] {
  const r = rng(seed);
  const pick = <T,>(a: readonly T[]) => a[Math.floor(r() * a.length)]!;
  const types = vocabulary.types.map((t) => t.slug).filter((t) => t !== "other") as ItemType[];
  const topics = vocabulary.topics.map((t) => t.slug).filter((t) => t !== "other") as Topic[];
  return Array.from({ length: n }, (_, i) => {
    const who = pick(PEOPLE), noun = pick(NOUNS), t1 = pick(topics), t2 = pick(topics);
    const title = `${who[0]!.toUpperCase()}${who.slice(1)} ${pick(VERBS)} a ${noun} (${i})`;
    const description = [
      `${title}, with the choices behind it laid out step by step.`,
      `It is mostly about ${t1} and touches on ${t2}, with before and after examples and a short list of what went wrong.`,
      `The steps are small enough to repeat in an afternoon, and the replies add a few more ${noun} examples from other people.`,
      `Useful as a reference when the same problem comes up in our own work.`,
    ].join(" ");
    const note = `${pick(WHY)}; see the ${noun} part`;
    const save: SaveInput = r() < 0.25
      ? { text: `${title}. ${pick(WHY)}.`, note }
      : { url: `https://example.org/${t1}/${i.toString(36)}-${Math.floor(r() * 1e9).toString(36)}`, note };
    return { save, title, description, type: pick(types), topics: t1 === t2 ? [t1] : [t1, t2], why: pick(WHY) };
  });
}

export interface SeedResult { items: number; ms: number; embed: "fake" | "minilm" }

export async function seed(opts: { db: string; items: number; embed: "fake" | "minilm"; batch?: number }): Promise<SeedResult> {
  const t0 = performance.now();
  const embedder = opts.embed === "minilm" ? miniLmEmbedder() : fakeMiniLm();
  const shelf = new Shelf({ path: opts.db, agentSaves: "suggest", denyHosts: [] });
  const keyName = "seed-owner";
  let minted = false;
  try {
    const existing = Number((shelf.db.prepare("SELECT count(*) AS n FROM items").get() as { n: number }).n);
    if (existing > 0) throw new Error(`the shelf at --db already has ${existing} items; seed a new file`);
    // a key for the run only, revoked when it ends: nothing usable is left in the db
    const key = shelf.mintKey({ name: keyName, handle: shelf.ownerHandle, scopes: ["shelf:read", "shelf:write", "shelf:owner"] });
    minted = true;
    const owner = shelf.authenticate(key)!;
    const all = synthItems(opts.items);
    const batch = opts.batch ?? 100;
    for (let i = 0; i < all.length; i += batch) {
      const chunk = all.slice(i, i + batch);
      const results = shelf.saveMany({ actor: owner, items: chunk.map((c) => c.save) });
      const ids: string[] = [];
      results.forEach((res, j) => {
        if (!res.ok || !res.item) throw new Error(`save ${i + j} refused: ${res.ok ? "no item" : res.error.code}`);
        const c = chunk[j]!;
        shelf.setEnrichment(res.item.id, {
          state: "done", title: c.title, description: c.description, model: "synthetic",
          classifiers: { type: c.type, topics: c.topics as [Topic, ...Topic[]], source: c.save.url ? "example.org" : "shelf", why: c.why },
        });
        ids.push(res.item.id);
      });
      const vecs = await embedder.embed(chunk.map((c) => `${c.title}\n${c.description}\n${c.save.note ?? ""}`.slice(0, 4000)));
      vecs.forEach((v, j) => shelf.setVector(ids[j]!, MODEL, v));
    }
    return { items: all.length, ms: Math.round(performance.now() - t0), embed: opts.embed };
  } finally {
    if (minted) shelf.revokeKey(keyName);
    shelf.close();
  }
}

const USAGE = "usage: seed-synthetic --db FILE [--items N (default 5000)] [--embed fake|minilm]";

async function main(argv: string[]): Promise<number> {
  let db: string | undefined, items = 5000, embed: "fake" | "minilm" = "fake";
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i]!, v = argv[++i];
    if (f === "--db" && v) db = v;
    else if (f === "--items" && v && Number.isInteger(Number(v)) && Number(v) > 0) items = Number(v);
    else if (f === "--embed" && (v === "fake" || v === "minilm")) embed = v;
    else { process.stderr.write(`${USAGE}\n`); return 2; }
  }
  if (!db) { process.stderr.write(`${USAGE}\n`); return 2; }
  if (existsSync(db)) process.stderr.write("seed-synthetic: the file exists; adding to it only if it has no items\n");
  process.stdout.write(`${JSON.stringify(await seed({ db, items, embed }))}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => {
    process.stderr.write(`seed-synthetic: ${e instanceof Error ? e.message.split("\n")[0]!.slice(0, 200) : "failed"}\n`);
    process.exitCode = 1;
  });
}
