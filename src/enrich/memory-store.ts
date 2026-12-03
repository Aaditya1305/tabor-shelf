// An in-memory EnrichmentStore: the tests' fake, and the bin's store for --fixture and --measure runs before the real
// store (APP-18) is wired in. It keeps notes in their own array that the worker's hooks have no way to reach.
import type { Classifiers } from "../generated/types.ts";
import type { EnrichmentStore, EnrichmentUpdate, PendingItem } from "./interface.ts";

export interface MemoryItem extends PendingItem {
  enrichment: { state: "pending" | "done" | "failed"; at?: string; model?: string; error?: string };
  description?: string;
  classifiers?: Classifiers;
  vector?: { model: string; vector: Float32Array };
}

export class MemoryStore implements EnrichmentStore {
  readonly items = new Map<string, MemoryItem>();
  readonly writes: { id: string; update: EnrichmentUpdate }[] = [];

  constructor(items: PendingItem[] = []) {
    for (const i of items) this.items.set(i.id, { ...structuredClone(i), enrichment: { state: "pending" } });
  }

  pendingEnrichment(limit: number): PendingItem[] {
    return [...this.items.values()].filter((i) => i.enrichment.state === "pending").slice(0, limit)
      .map(({ id, kind, url, text, title, notes }) => ({ id, kind, notes: [...notes], ...(url ? { url } : {}), ...(text ? { text } : {}), ...(title ? { title } : {}) }));
  }

  setEnrichment(id: string, update: EnrichmentUpdate): void {
    const item = this.items.get(id);
    if (!item) throw new Error("no such item");
    this.writes.push({ id, update: structuredClone(update) });
    const at = new Date().toISOString();
    if (update.state === "failed") {
      item.enrichment = { state: "failed", at, error: update.error };
      return;
    }
    item.enrichment = { state: "done", at, model: update.model };
    if (update.description !== undefined) item.description = update.description;
    item.classifiers = update.classifiers;
    if (update.title && !item.title) item.title = update.title;
  }

  setVector(id: string, model: string, vector: Float32Array): void {
    const item = this.items.get(id);
    if (!item) throw new Error("no such item");
    item.vector = { model, vector: new Float32Array(vector) };
  }
}
