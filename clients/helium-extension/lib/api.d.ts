import type { SaveBody } from "./payload.js";
export type SaveResult =
  | { kind: "saved"; outcome: "created" | "added-saver" | "already-saved"; id?: string; state?: "kept" | "suggested" }
  | { kind: "retry"; reason: string; code?: string }
  | { kind: "refused"; code: string; message: string };
export type Shown = SaveResult | { kind: "pending" } | { kind: "queued"; reason: string } | null | undefined;
export type FetchLike = (url: string, init?: any) => Promise<{ status: number; ok: boolean; json(): Promise<any> }>;
export declare const TIMEOUT_MS: number;
export declare function interpretResponse(status: number, json: any): SaveResult;
export declare function postSave(settings: { base: string; key: string }, body: SaveBody, fetchFn?: FetchLike): Promise<SaveResult>;
export declare function checkHealth(base: string, fetchFn?: FetchLike): Promise<{ ok: true; version: string } | { ok: false; reason: string }>;
export declare function present(result: Shown): { badge: string; color: string; tone: string; text: string };
