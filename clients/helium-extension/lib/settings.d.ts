export interface Settings {
  base: string;
  key: string;
  handles: string[];
}
export declare const DEFAULT_BASE: string;
export declare const DEFAULT_HANDLES: string[];
export declare function normalizeBase(raw: unknown): string | null;
export declare function isSafeBase(base: unknown): boolean;
export declare function originPattern(base: unknown): string | null;
export declare function parseHandles(text: unknown): string[];
export declare function withDefaults(stored: Partial<Record<"base" | "key" | "handles", unknown>> | null | undefined): Settings;
