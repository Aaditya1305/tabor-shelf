// Drains the mention outbox (spec part 5): due rows go out one comment each; a failure that may clear retries after 1 m,
// 5 m, 30 m and 2 h, and the fifth failed attempt marks the row failed. A refusal that won't clear fails at once.
// With no tag ticket set, a row waits (WAIT_MS) and stays queued without spending an attempt.
// Logs carry only {id, state, attempts, errorCode}: never the key, the body, the title or the note.
import type { DatabaseSync } from "node:sqlite";
import { claim, dueRows, markFailed, markRetry, markSent, markWait, type OutboxRow, pinTicket } from "./outbox.ts";
import type { SendOutcome } from "./send.ts";

export const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000] as const;
export const MAX_ATTEMPTS = 5;
/** How long a claimed row waits before another drain may take it, should this one die mid-send. */
export const LEASE_MS = 10 * 60_000;
/** How long a row waits for a tag ticket to be set before it looks again. */
export const WAIT_MS = 5 * 60_000;

export interface LogLine {
  id: string;
  state: "sent" | "queued" | "failed";
  attempts: number;
  errorCode?: string;
}

export interface DrainOptions {
  send: (row: OutboxRow) => Promise<SendOutcome>;
  now?: () => number;
  log?: (line: LogLine) => void;
  /** Rows per drain (default 20). */
  limit?: number;
}

export interface DrainResult {
  sent: number;
  retrying: number;
  failed: number;
  /** Rows left queued, without an attempt, because there is no tag ticket to send to. */
  waiting: number;
}

export async function drain(db: DatabaseSync, opts: DrainOptions): Promise<DrainResult> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: LogLine) => console.log(JSON.stringify({ at: new Date(now()).toISOString(), mention: line })));
  const result: DrainResult = { sent: 0, retrying: 0, failed: 0, waiting: 0 };
  for (const row of dueRows(db, now(), opts.limit ?? 20)) {
    if (!claim(db, row, now() + LEASE_MS)) continue;
    let out: SendOutcome;
    try {
      out = await opts.send(row);
    } catch {
      out = { kind: "retry", errorCode: "send-threw", newEnvelope: false };
    }
    if (out.kind === "wait") {
      markWait(db, row.id, now() + WAIT_MS, out.errorCode);
      result.waiting++;
      log({ id: row.id, state: "queued", attempts: row.attempts, errorCode: out.errorCode });
      continue;
    }
    if (out.ticket) pinTicket(db, row.id, out.ticket);
    const attempts = row.attempts + 1;
    if (out.kind === "sent") {
      markSent(db, row.id, attempts, now());
      result.sent++;
      log({ id: row.id, state: "sent", attempts });
    } else if (out.kind === "fail" || attempts >= MAX_ATTEMPTS) {
      markFailed(db, row.id, attempts, out.errorCode);
      result.failed++;
      log({ id: row.id, state: "failed", attempts, errorCode: out.errorCode });
    } else {
      const seq = out.newEnvelope ? row.envelopeSeq + 1 : row.envelopeSeq;
      markRetry(db, row.id, attempts, now() + BACKOFF_MS[attempts - 1]!, out.errorCode, seq);
      result.retrying++;
      log({ id: row.id, state: "queued", attempts, errorCode: out.errorCode });
    }
  }
  return result;
}

export interface WorkerHandle {
  stop(): void;
  /** Runs a drain now (as a tag call does right after queuing), unless one is running. */
  kick(): Promise<void>;
}

/** Drains every intervalMs (default 30 s) in the background; the timer doesn't keep the process alive. */
export function startMentionWorker(db: DatabaseSync, opts: DrainOptions & { intervalMs?: number }): WorkerHandle {
  let running: Promise<void> | null = null;
  const kick = () => {
    if (!running) {
      running = drain(db, opts).then(() => undefined, () => undefined).finally(() => { running = null; });
    }
    return running;
  };
  const timer = setInterval(() => void kick(), opts.intervalMs ?? 30_000);
  timer.unref();
  return { stop: () => clearInterval(timer), kick };
}
