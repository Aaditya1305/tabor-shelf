// The hooks the enrichment worker needs from the store (spec part 4), as an interface only. The store (APP-18)
// implements EnrichmentStore; the worker and its tests depend on nothing else. Generated text reaches the store only
// through setEnrichment and setVector, and neither can carry a saver's note: notes are read here, never written.
import type { Classifiers, ItemKind } from "../generated/types.ts";

/** One item waiting for enrichment, as the store hands it out (oldest first). */
export interface PendingItem {
  id: string;
  kind: ItemKind;
  /** Links only: the normalized URL. */
  url?: string;
  /** Ideas only: the idea in the saver's own words. */
  text?: string;
  /** A title the item already has (the tool wrote it on an earlier run). */
  title?: string;
  /** Each saver's note, first saver first. Read-only to the worker. */
  notes: string[];
}

/** Reason codes for enrichment.error. Hyphenated: the contract's pattern is ^[a-z][a-z0-9-]{1,63}$. */
export type ReasonCode = "fetch-timeout" | "fetch-blocked" | "model-error" | "model-invalid" | "embed-error";

/** What the worker writes. The store stamps `at` and keeps every person-written field as it was. */
export type EnrichmentUpdate =
  | { state: "done"; title?: string; description?: string; classifiers: Classifiers; model: string }
  | { state: "failed"; error: ReasonCode };

export interface EnrichmentStore {
  pendingEnrichment(limit: number): PendingItem[] | Promise<PendingItem[]>;
  setEnrichment(id: string, update: EnrichmentUpdate): void | Promise<void>;
  setVector(id: string, model: string, vector: Float32Array): void | Promise<void>;
}

export interface Embedder {
  /** The model's name as stored beside each vector (`vectors.model`). */
  model: string;
  dims: number;
  /** One normalized vector per text, in order. */
  embed(texts: string[]): Promise<Float32Array[]>;
}
