// Tags as owner-services mentions (spec part 5). The tool handler for shelf_tag (and shelf_save with for) calls
// queueMentions after it stores the tags, puts its answer in the result's `mentions`, and kicks the worker.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { knownHandles, splitKnown } from "./known.ts";
import { enqueue } from "./outbox.ts";

export { knownHandles, splitKnown } from "./known.ts";
export { enqueue, getRow, listRows, migrateMentions, HANDLES_PER_COMMENT, NOTE_CAP, TITLE_CAP, type OutboxRow } from "./outbox.ts";
export { createSender, commentBody, defang, envelopeId, type FetchLike, type SendOutcome, type SenderConfig } from "./send.ts";
export { BACKOFF_MS, drain, MAX_ATTEMPTS, startMentionWorker, WAIT_MS, type LogLine } from "./worker.ts";

export interface QueueInput {
  itemId: string;
  itemTitle?: string | undefined;
  /** The handles this call newly tagged (or a save's for list). */
  handles: readonly string[];
  taggedBy: string;
  note?: string | undefined;
  /** One per tag call; see tagIdemKey. */
  idemKey: string;
  /** The handles owner-services knows (default: TABOR_MENTION_HANDLES or empty). */
  known?: ReadonlySet<string>;
}

/** The result's `mentions` block: queued handles go out once; unknown ones stay on the item and get no mention. */
export interface Mentions {
  queued: string[];
  unknown: string[];
}

export function queueMentions(db: DatabaseSync, input: QueueInput, now: number = Date.now()): Mentions {
  const { known, unknown } = splitKnown(input.handles, input.known ?? knownHandles());
  if (known.length) {
    enqueue(db, { itemId: input.itemId, itemTitle: input.itemTitle, handles: known, taggedBy: input.taggedBy, note: input.note, idemKey: input.idemKey }, now);
  }
  return { queued: known, unknown };
}

/**
 * An idempotency key for a tag call when the caller has none of its own (an MCP request id, say): the item, the
 * tagger, the handles (sorted) and the note. The same call made twice sends once.
 */
export function tagIdemKey(input: { itemId: string; taggedBy: string; handles: readonly string[]; note?: string | undefined }): string {
  const h = createHash("sha256").update(JSON.stringify([input.itemId, input.taggedBy, [...input.handles].sort(), input.note ?? null])).digest("hex");
  return `tag:${h.slice(0, 48)}`;
}
