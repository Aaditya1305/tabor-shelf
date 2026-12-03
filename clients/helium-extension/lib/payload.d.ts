export interface SaveBody {
  url?: string;
  text?: string;
  note?: string;
  for?: string[];
  tags?: string[];
}
export interface SaveInput {
  url?: string;
  text?: string;
  note?: string;
  for?: string[];
  tags?: string[];
}
export declare const NOTE_MAX: number;
export declare const HANDLE_RE: RegExp;
export declare function isSaveableUrl(raw: unknown): boolean;
export declare function cleanNote(raw: unknown): string;
export declare function cleanHandles(list: unknown): string[];
export declare function buildPayload(
  input: SaveInput | null | undefined,
): { ok: true; body: SaveBody } | { ok: false; reason: "both" | "empty" | "unsaveable-url"; message: string };
