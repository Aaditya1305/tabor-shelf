// Shared test setup: an in-memory shelf with synthetic keys, a deterministic fake embedder, and a contract check.
import assert from "node:assert/strict";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { tools } from "../src/generated/contract.ts";
import { Shelf, type Actor, type ShelfConfig } from "../src/store/store.ts";
import type { Embedder } from "../src/store/embedder.ts";
import type { ShelfItem } from "../src/generated/types.ts";

/** Words grouped by meaning; a text's vector counts its words per group. Words outside every group carry no meaning. */
const CONCEPTS: string[][] = [
  ["car", "cars", "automobile", "automobiles", "vehicle", "vehicles", "truck", "engine"],
  ["recipe", "recipes", "cooking", "kitchen", "baking", "bread", "soup"],
  ["design", "typography", "layout", "font", "fonts", "grid"],
  ["agent", "agents", "memory", "shelf", "assistant"],
  ["music", "song", "melody", "mixing", "beat"],
];

export function fakeEmbedder(model = "fake-concepts-1"): Embedder & { calls: number } {
  const e = {
    model,
    dims: CONCEPTS.length,
    calls: 0,
    async embed(texts: string[]): Promise<Float32Array[]> {
      e.calls++;
      return texts.map((t) => {
        const v = new Float32Array(CONCEPTS.length);
        for (const w of t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) CONCEPTS.forEach((c, i) => { if (c.includes(w)) v[i]! += 1; });
        return v;
      });
    },
  };
  return e;
}

export interface Fixture {
  shelf: Shelf;
  owner: Actor;
  researcher: Actor;
  writer: Actor;
  reader: Actor;
  importer: Actor;
  keys: Record<string, string>;
}

/** A shelf with keys: owner (owner), researcher and writer (read+write), reader (read only), importer (researcher, may import x-bookmarks). */
export function makeShelf(config: ShelfConfig = {}): Fixture {
  const shelf = new Shelf({ path: ":memory:", denyHosts: ["denied.example.com"], ...config });
  const keys: Record<string, string> = {
    owner: shelf.mintKey({ name: "owner", handle: "owner", scopes: ["shelf:read", "shelf:write", "shelf:owner"] }),
    researcher: shelf.mintKey({ name: "researcher", handle: "researcher", scopes: ["shelf:read", "shelf:write"] }),
    writer: shelf.mintKey({ name: "writer", handle: "writer", scopes: ["shelf:read", "shelf:write"] }),
    reader: shelf.mintKey({ name: "reader", handle: "reader", scopes: ["shelf:read"] }),
    importer: shelf.mintKey({ name: "researcher-import", handle: "researcher", scopes: ["shelf:read", "shelf:write", "shelf:import:x-bookmarks"] }),
  };
  const auth = (k: string) => {
    const a = shelf.authenticate(keys[k]!);
    assert.ok(a, `no actor for ${k}`);
    return a;
  };
  return { shelf, keys, owner: auth("owner"), researcher: auth("researcher"), writer: auth("writer"), reader: auth("reader"), importer: auth("importer") };
}

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
const getResult = ajv.compile(tools.find((t) => t.name === "shelf_get")!.outputSchema);

/** Asserts an item the store returns is a valid contract item. */
export function assertContractItem(item: ShelfItem | null | undefined): asserts item is ShelfItem {
  assert.ok(item, "no item");
  const ok = getResult({ item, thirdParty: { fields: ["title"], rule: "data" } });
  assert.ok(ok, JSON.stringify(getResult.errors));
}

/** Every combination of host alias, path form, tracking params and fragment for one synthetic X post. */
export function xVariants(id: string): string[] {
  const hosts = ["https://x.com", "https://twitter.com", "http://www.twitter.com", "https://mobile.twitter.com", "https://X.COM", "https://mobile.x.com"];
  const paths = [`/sampleuser/status/${id}`, `/SampleUser/status/${id}`, `/i/web/status/${id}`, `/i/status/${id}`, `/sampleuser/status/${id}/photo/1`, `/renamed/statuses/${id}`];
  const tails = ["", "?s=20", "?t=AbCd&s=09", "?utm_source=share&ref_src=twsrc", "#top", "?s=46&fbclid=zz#x"];
  const out: string[] = [];
  for (let i = 0; i < hosts.length; i++) for (let j = 0; j < paths.length; j++) out.push(`${hosts[i]}${paths[j]}${tails[(i + j) % tails.length]}`);
  return out;
}

