// Worker words are data. Only the prototype bundle is executable, in its isolated frame.
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import type { WorkerPage, PageSummary } from "../generated/types.ts";

export type { WorkerPage, PageSummary };
export const PROTOTYPE_BYTES = 2_000_000;
export const PROTOTYPE_REQUEST_BYTES = 2_500_000;
const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const ajv = addFormats(new Ajv2020({ strict: false, allErrors: true }));
const schemas = ["../common", "page", "page-summary"].map((name) =>
  JSON.parse(readFileSync(new URL(`../../contracts/shelf/pages/${name}.schema.json`, import.meta.url), "utf8")));
for (const schema of schemas) ajv.addSchema(schema);
const pageSchema = schemas.find((s) => s.title === "WorkerPage")!;
// Compile the matching branch so an error names the actual block, never another type's requirements.
const validators = new Map<string, ReturnType<typeof ajv.compile>>(pageSchema.oneOf.map((branch: any) => [
  branch.properties.type.const, ajv.compile({ ...branch, $defs: pageSchema.$defs, $id: `https://contracts.tabor-shelf.invalid/shelf/v1/pages/input-${branch.properties.type.const}.schema.json` }),
]));

/** Returns a repairable error without reflecting content, or null. Enforced by the store as well as REST. */
export function pageDocError(value: unknown): string | null {
  const input = value as WorkerPage | undefined;
  const validate = input && validators.get(input.type);
  if (!validate) return "type: research, concept, comparison or prototype";
  if (!validate(value)) {
    const e = validate.errors?.[0];
    const block = [e?.instancePath?.slice(1), e?.params.missingProperty ?? e?.params.additionalProperty].filter(Boolean).join("/") || "page";
    return `${block}: ${e?.message ?? "invalid"}`;
  }
  const doc = input!;
  if (!doc.title.trim()) return "title: must not be blank";
  if (!doc.answer.trim()) return "answer: must not be blank";
  if (doc.answer.trim().split(/[.!?]+(?:\s|$)/u).filter((s) => s.trim()).length > 3) return "answer: at most 3 sentences";
  // Empty required strings must not be disguised as whitespace.
  const blank = (v: unknown, path: string): string | null => {
    if (typeof v === "string" && !v.trim()) return `${path}: must not be blank`;
    if (v && typeof v === "object") {
      for (const [k, child] of Object.entries(v)) {
        const err = blank(child, `${path}/${k}`);
        if (err) return err;
      }
    }
    return null;
  };
  const empty = blank(doc.body, "body");
  if (empty) return empty;
  if (pageImages(doc).length > 3) return "images: at most 3 across all blocks";
  if (doc.type === "comparison") {
    const options = doc.body.options;
    const keys = JSON.stringify(Object.keys(options[0]!.rows).sort());
    if (options.some((o) => JSON.stringify(Object.keys(o.rows).sort()) !== keys)) return "options/rows: the same criteria keys are required on every option";
    if (new Set(options.map((o) => o.name)).size !== options.length) return "options/name: option names must be unique";
    if (!options.some((o) => o.name === doc.body.verdict.winner)) return "verdict/winner: must name an option";
  }
  if (doc.type === "research" && doc.body.findings.some((f) => f.source !== undefined && !doc.body.sources?.[f.source])) return "findings/source: must name an existing source index";
  if (doc.type === "prototype" && Buffer.byteLength(doc.body.bundle, "utf8") > PROTOTYPE_BYTES) return "bundle: at most 2 MB in UTF-8 bytes";
  return null;
}

/** Counts occurrences, including repeats. Bundle images also count, with duplicates conservatively counted. */
export function pageImages(doc: WorkerPage): string[] {
  if (doc.type === "research") return (doc.body.figures ?? []).map((f) => f.image);
  if (doc.type === "concept") return typeof doc.body.figure.image === "string" ? [doc.body.figure.image] : [];
  if (doc.type === "prototype") return [...doc.body.bundle.matchAll(/<img\b/gi)].map(() => "bundle-image");
  return [];
}

export type StoredPageDoc = Exclude<WorkerPage, { type: "prototype" }> | (Omit<Extract<WorkerPage, { type: "prototype" }>, "body"> & { body: Omit<Extract<WorkerPage, { type: "prototype" }>["body"], "bundle"> });
export interface PageRecord {
  id: string;
  type: WorkerPage["type"] | "report";
  title: string;
  answer: string;
  provider: PageSummary["provider"];
  ticket?: string;
  doc: StoredPageDoc | null;
  version: number;
  publishedAt: string;
  updatedAt: string;
  visibility: PageSummary["visibility"];
}
