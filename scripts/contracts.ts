// Where the shelf contracts live, and the two rewrites of them: forTypes (what the type generator sees) and bundle
// (a schema with every $ref inlined, for an MCP tool's inputSchema or outputSchema). Shared by gen.ts and the tests.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");
export const SHELF = join(ROOT, "contracts/shelf");
export const GENERATED = join(ROOT, "src/generated");

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObject = { [k: string]: Json };

/** One schema file: `name` is its path under contracts/shelf without `.schema.json` ("item", "tools/shelf_save.input"). */
export interface SchemaFile { name: string; file: string; schema: JsonObject }

const readJson = (file: string): JsonObject => JSON.parse(readFileSync(file, "utf8")) as JsonObject;

/** Every `*.schema.json` under contracts/shelf, in a stable order (fixtures excluded). */
export function schemaFiles(): SchemaFile[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.name !== "fixtures")
      .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".schema.json") ? [join(dir, e.name)] : []));
  return walk(SHELF)
    .map((file) => ({ name: relative(SHELF, file).split(sep).join("/").slice(0, -".schema.json".length), file, schema: readJson(file) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The tool names, from the `tools/<name>.input.schema.json` files. */
export function toolNames(files = schemaFiles()): string[] {
  return files.map((f) => /^tools\/(.+)\.input$/.exec(f.name)?.[1]).filter((n): n is string => !!n);
}

export const vocabulary = (): JsonObject => readJson(join(SHELF, "vocabulary.json"));

/** Keywords that shape a type; a schema with none of them only refines (if/then, required, a false property). */
const SHAPES = ["$ref", "type", "oneOf", "anyOf", "enum", "const"];
const refinesOnly = (e: Json) => !!e && typeof e === "object" && !Array.isArray(e) && !SHAPES.some((k) => k in e);

/**
 * The schema as json-schema-to-typescript should see it: if/then/else/not dropped, allOf/oneOf/anyOf entries that only
 * refine dropped, and a $ref's siblings dropped (each would become a duplicate type). The schema itself keeps them;
 * ajv checks them.
 */
export function forTypes(node: Json): Json {
  if (Array.isArray(node)) return node.map(forTypes);
  if (!node || typeof node !== "object") return node;
  if (typeof node.$ref === "string") return { $ref: node.$ref };
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "if" || k === "then" || k === "else" || k === "not" || k.startsWith("x-")) continue;
    if ((k === "allOf" || k === "oneOf" || k === "anyOf") && Array.isArray(v)) {
      const kept = v.filter((e) => !refinesOnly(e));
      if (kept.length) out[k] = forTypes(kept);
      continue;
    }
    if (k === "properties" || k === "$defs") {
      out[k] = Object.fromEntries(Object.entries(v as JsonObject).map(([pk, pv]) => [pk, forTypes(pv)]));
      continue;
    }
    out[k] = forTypes(v);
  }
  return out;
}

/** Writes every schema, rewritten by forTypes and without $id (so $refs resolve by file path), to a scratch tree. */
export function writeForTypes(files: SchemaFile[]): string {
  const scratch = mkdtempSync(join(tmpdir(), "tabor-shelf-gen-"));
  for (const f of files) {
    const target = join(scratch, `${f.name}.schema.json`);
    mkdirSync(dirname(target), { recursive: true });
    const { $id: _id, ...schema } = forTypes(f.schema) as JsonObject;
    writeFileSync(target, JSON.stringify(schema));
  }
  return scratch;
}

function pointer(doc: JsonObject, ptr: string): Json {
  if (!ptr || ptr === "/") return doc;
  let node: Json = doc;
  for (const raw of ptr.replace(/^\//, "").split("/")) {
    const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (!node || typeof node !== "object" || Array.isArray(node) || !(key in node)) throw new Error(`bundle: no ${ptr}`);
    node = node[key]!;
  }
  return node;
}

/** Keys an inlined schema drops: identity and annotations that belong to the file, not the place it's used. */
const FILE_KEYS = new Set(["$id", "$schema", "$defs", "title"]);

/**
 * `schema` (from `file`) with every $ref inlined, recursively, so it stands alone: no $ref, no $defs, no x- keywords.
 * A $ref's sibling keywords override the inlined schema's (a description, a tighter minItems).
 */
export function bundle(schema: Json, file: string, top = true): Json {
  if (Array.isArray(schema)) return schema.map((s) => bundle(s, file, false));
  if (!schema || typeof schema !== "object") return schema;
  const out: JsonObject = {};
  if (typeof schema.$ref === "string") {
    const [path, ptr = ""] = schema.$ref.split("#");
    const target = path ? resolve(dirname(file), path) : file;
    const inlined = bundle(pointer(readJson(target), ptr), target, false) as JsonObject;
    for (const [k, v] of Object.entries(inlined)) if (!FILE_KEYS.has(k)) out[k] = v;
  }
  for (const [k, v] of Object.entries(schema)) {
    if (k === "$ref" || k === "$defs" || k.startsWith("x-")) continue;
    if (!top && (k === "$id" || k === "$schema")) continue;
    out[k] = k === "properties" ? Object.fromEntries(Object.entries(v as JsonObject).map(([pk, pv]) => [pk, bundle(pv, file, false)])) : bundle(v, file, false);
  }
  if (top) delete out.$id;
  return out;
}
