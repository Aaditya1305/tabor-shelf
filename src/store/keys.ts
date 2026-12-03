// API keys: `tsk_` + 32 random bytes in base64url. Only the SHA-256 hash is stored; a key is shown once, at mint.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const KEY_PATTERN = /^tsk_[A-Za-z0-9_-]{43}$/;
export const KEY_NAME_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
export const SOURCE_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
/** shelf:enrich is the enrichment worker's alone: it reaches only /v1/enrich/*, never a read or a write. shelf:curate is the
 * janitor's (spec part 10): propose board sets, file and unfile items; with shelf:read, never a write to items.
 * shelf:digest only claims/puts/fails a video log through /v1/digest. shelf:page
 * (APP-72) saves pages (agents' reports) and reads only the pages its own key saved; alone it reaches nothing else. */
export const BASE_SCOPES = ["shelf:read", "shelf:write", "shelf:owner", "shelf:enrich", "shelf:digest", "shelf:curate", "shelf:page", "shelf:pages:read"] as const;
const IMPORT_PREFIX = "shelf:import:";

export function newKey(): string {
  return `tsk_${randomBytes(32).toString("base64url")}`;
}

export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** Compares two hex SHA-256 hashes in constant time. */
export function sameHash(a: string, b: string): boolean {
  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ba.length === 32 && bb.length === 32 && timingSafeEqual(ba, bb);
}

/** shelf:read, shelf:write, shelf:owner, shelf:enrich, shelf:digest, shelf:curate, shelf:page, or shelf:import:<source>. */
export function isValidScope(scope: string): boolean {
  if ((BASE_SCOPES as readonly string[]).includes(scope)) return true;
  return scope.startsWith(IMPORT_PREFIX) && SOURCE_PATTERN.test(scope.slice(IMPORT_PREFIX.length));
}

export const importScope = (source: string) => `${IMPORT_PREFIX}${source}`;
