// The store's enrichment hooks as the worker's EnrichmentStore (src/enrich/interface.ts): used by the server's
// /v1/enrich routes, by serve.ts when the worker runs in-process (TABOR_ENRICH_INPROCESS=1), and by bin/enrich.ts on a
// local db. A pending item carries its savers' notes to read; nothing here writes one.
import type { ShelfItem } from "../generated/types.ts";
import type { EnrichmentStore, PendingItem } from "../enrich/interface.ts";
import type { Shelf } from "../store/index.ts";

export function toPending(item: ShelfItem): PendingItem {
  return {
    id: item.id,
    kind: item.kind,
    notes: item.savers.flatMap((s) => (s.note ? [s.note] : [])),
    ...(item.url ? { url: item.url } : {}),
    ...(item.text ? { text: item.text } : {}),
    ...(item.title ? { title: item.title } : {}),
  };
}

export function shelfEnrichmentStore(shelf: Shelf): EnrichmentStore {
  return {
    pendingEnrichment: (limit) => shelf.pendingEnrichment(limit).map(toPending),
    setEnrichment: (id, update) => {
      shelf.setEnrichment(id, update);
    },
    setVector: (id, model, vector) => shelf.setVector(id, model, vector),
  };
}
