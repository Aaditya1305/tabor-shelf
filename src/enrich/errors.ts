import type { ReasonCode } from "./interface.ts";

/** A failure the worker records by its code. `message` is ours, never text from a page, a model or a login. */
export class EnrichError extends Error {
  readonly code: ReasonCode;
  constructor(code: ReasonCode, message: string = code) {
    super(message);
    this.name = "EnrichError";
    this.code = code;
  }
}

/** Codes worth another attempt: the same input can succeed later. A blocked URL or an invalid answer (already retried once) can't. */
export const RETRYABLE: ReadonlySet<ReasonCode> = new Set(["fetch-timeout", "model-error", "embed-error"]);
