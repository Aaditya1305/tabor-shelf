import type { SaveBody } from "./payload.js";
export interface QueueEntry {
  id: string;
  body: SaveBody;
  attempts: number;
  createdAt: number;
  nextAt: number;
  lastError: string;
}
export declare const BACKOFF_MS: number[];
export declare function backoffMs(attempts: number): number;
export declare function sameSave(a: SaveBody, b: SaveBody): boolean;
export declare function enqueue(queue: QueueEntry[] | null | undefined, body: SaveBody, now: number, reason: string, makeId?: () => string): QueueEntry[];
export declare function dueEntries(queue: QueueEntry[] | null | undefined, now: number, force?: boolean): QueueEntry[];
export declare function markFailed(queue: QueueEntry[], id: string, now: number, reason: string): QueueEntry[];
export declare function removeEntry(queue: QueueEntry[], id: string): QueueEntry[];
