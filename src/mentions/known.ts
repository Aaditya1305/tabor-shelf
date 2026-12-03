// Which handles owner-services knows (spec part 5). The shelf's key may not be able to read owner-services' handle
// list, so the list is configured: TABOR_MENTION_HANDLES, comma-separated. A handle not on it is kept on the item by the
// caller and never sent; this module only says which is which.

const HANDLE = /^[a-z][a-z0-9-]{1,31}$/;

/** The configured list: TABOR_MENTION_HANDLES when set, otherwise empty. Entries that aren't handles are dropped. */
export function knownHandles(value: string | undefined = process.env.TABOR_MENTION_HANDLES): Set<string> {
  const raw = value?.split(",") ?? [];
  return new Set(raw.map((h) => h.trim().toLowerCase()).filter((h) => HANDLE.test(h)));
}

export interface Split {
  known: string[];
  unknown: string[];
}

/** Splits handles into known and unknown, in the order given, each once. */
export function splitKnown(handles: readonly string[], known: ReadonlySet<string> = knownHandles()): Split {
  const seen = new Set<string>();
  const out: Split = { known: [], unknown: [] };
  for (const h of handles) {
    const handle = h.trim().toLowerCase();
    if (!handle || seen.has(handle)) continue;
    seen.add(handle);
    (known.has(handle) ? out.known : out.unknown).push(handle);
  }
  return out;
}
