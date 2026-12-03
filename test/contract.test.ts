// Contract tests for contracts/shelf: schemas compile under strict ajv, good fixtures validate, bad fixtures fail for the
// reason in their name, the vocabulary matches the enums, generated code is current, and every tool's bundled schemas
// can serve as an MCP inputSchema / outputSchema as they are.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { SHELF, GENERATED, schemaFiles, toolNames, vocabulary, type Json, type JsonObject } from "../scripts/contracts.ts";
import { generate } from "../scripts/gen.ts";
import { tools, type JsonSchema } from "../src/generated/contract.ts";

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const ID_BASE = "https://contracts.tabor-shelf.invalid/shelf/v1/";
const files = schemaFiles();
const FIXTURES = join(SHELF, "fixtures");
const readJson = (file: string): Json => JSON.parse(readFileSync(file, "utf8")) as Json;

function newAjv(): Ajv2020 {
  const ajv = new Ajv2020({ strict: true, strictRequired: false, allErrors: true });
  addFormats(ajv);
  ajv.addKeyword({ keyword: "x-schemaVersion", schemaType: "number" });
  ajv.addKeyword({ keyword: "x-scope", schemaType: "string" });
  return ajv;
}
const ajv = newAjv();
for (const f of files) ajv.addSchema(f.schema, f.schema.$id as string);
const validator = (name: string) => {
  const v = ajv.getSchema(`${ID_BASE}${name}.schema.json`);
  assert.ok(v, `no schema ${name}`);
  return v;
};
/** A fixture's schema: "item__case" is item, "shelf_save.input__case" is tools/shelf_save.input. */
const schemaFor = (fixture: string) => {
  const prefix = fixture.split("__")[0]!;
  return files.some((f) => f.name === `tools/${prefix}`) ? `tools/${prefix}` : files.some((f) => f.name === `pages/${prefix}`) ? `pages/${prefix}` : prefix;
};
const fmt = (errors: ErrorObject[] | null | undefined) => (errors ?? []).map((e) => `${e.keyword} at "${e.instancePath}": ${e.message}`).join("; ");

test("every schema has its versioned $id, a title and x-schemaVersion, and compiles under strict ajv", () => {
  assert.ok(files.length >= 19, `found ${files.length} schemas`);
  for (const f of files) {
    assert.equal(f.schema.$id, `${ID_BASE}${f.name}.schema.json`, f.name);
    assert.equal(f.schema.$schema, "https://json-schema.org/draft/2020-12/schema", f.name);
    assert.equal(typeof f.schema.title, "string", `${f.name} has no title`);
    assert.equal(f.schema["x-schemaVersion"], 1, f.name);
    validator(f.name);
  }
});

test("each spec part 3 tool has an input and a result schema, and a scope", () => {
  const expected = ["shelf_attach", "shelf_board_access", "shelf_board_file", "shelf_board_items", "shelf_board_propose", "shelf_board_unfile", "shelf_boards", "shelf_cite", "shelf_context", "shelf_get", "shelf_keys", "shelf_page_save", "shelf_proposal_decide", "shelf_proposals", "shelf_recent", "shelf_review", "shelf_save", "shelf_save_many", "shelf_search", "shelf_set_visibility", "shelf_tag", "shelf_upload_link", "shelf_vocabulary"];
  assert.deepEqual(toolNames(files).sort(), expected);
  for (const name of expected) assert.ok(files.some((f) => f.name === `tools/${name}.result`), `${name} has no result schema`);
  const owner = files.filter((f) => f.schema["x-scope"] === "shelf:owner").map((f) => f.name).sort();
  assert.deepEqual(owner, ["tools/shelf_board_access.input", "tools/shelf_keys.input", "tools/shelf_proposal_decide.input", "tools/shelf_review.input", "tools/shelf_set_visibility.input"]);
  // The janitor's tools (spec part 10): shelf:curate, which the owner also reaches.
  const curate = files.filter((f) => f.schema["x-scope"] === "shelf:curate").map((f) => f.name).sort();
  assert.deepEqual(curate, ["tools/shelf_board_file.input", "tools/shelf_board_propose.input", "tools/shelf_board_unfile.input", "tools/shelf_proposals.input"]);
  // Pages (APP-72): shelf:page, which the owner and every write key also reach.
  const page = files.filter((f) => f.schema["x-scope"] === "shelf:page").map((f) => f.name).sort();
  assert.deepEqual(page, ["tools/shelf_page_save.input"]);
});

test("every good fixture validates", async (t) => {
  const good = readdirSync(join(FIXTURES, "good")).filter((f) => f.endsWith(".json"));
  assert.ok(good.length > 0);
  for (const file of good) {
    await t.test(file, () => {
      const v = validator(schemaFor(file.slice(0, -5)));
      assert.ok(v(readJson(join(FIXTURES, "good", file))), fmt(v.errors));
    });
  }
  // Every document schema has at least one good fixture.
  const covered = new Set(good.map((f) => schemaFor(f.slice(0, -5))));
  for (const f of files) if (f.name !== "common") assert.ok(covered.has(f.name), `no good fixture for ${f.name}`);
});

interface Expect { schema: string; keyword: string; path: string; missingProperty?: string }
const WRAPPERS = new Set(["if", "oneOf", "anyOf"]);
/** bad/expect.json without its $comment: each reason's schema, keyword, path and (for required) missing property. */
function readExpect(): Record<string, Expect> {
  const { $comment: _c, ...expect } = readJson(join(FIXTURES, "bad", "expect.json")) as JsonObject;
  return expect as unknown as Record<string, Expect>;
}

test("every bad fixture is refused for the reason in its name", async (t) => {
  const expect = readExpect();
  const bad = readdirSync(join(FIXTURES, "bad")).filter((f) => f.endsWith(".json") && f !== "expect.json").map((f) => f.slice(0, -5));
  assert.deepEqual(bad.sort(), Object.keys(expect).sort(), "bad/*.json and bad/expect.json list different reasons");
  for (const reason of bad) {
    await t.test(reason, () => {
      const e = expect[reason]!;
      const v = validator(e.schema);
      assert.equal(v(readJson(join(FIXTURES, "bad", `${reason}.json`))), false, `${reason} validated`);
      // Tagged page unions report unrelated branches too. Check the actual branch for repairable errors,
      // after the full document validator above has established rejection.
      let errors = v.errors ?? [];
      if (e.schema === "pages/page") {
        const value = readJson(join(FIXTURES, "bad", `${reason}.json`)) as JsonObject;
        const schema = files.find((f) => f.name === e.schema)!.schema;
        const branch = (schema.oneOf as JsonObject[]).find((b) => ((b.properties as JsonObject).type as JsonObject).const === value.type)!;
        const selected = ajv.compile({ ...branch, $defs: schema.$defs, $id: `${ID_BASE}pages/check-${reason}.schema.json` });
        assert.equal(selected(value), false);
        errors = selected.errors ?? [];
      }
      const hit = errors.find((x) => x.keyword === e.keyword && x.instancePath === e.path
        && (e.missingProperty === undefined || (x.params as { missingProperty?: string }).missingProperty === e.missingProperty));
      assert.ok(hit, `${reason}: expected ${e.keyword} at "${e.path}"${e.missingProperty ? ` (${e.missingProperty})` : ""}, got ${fmt(errors)}`);
      const stray = errors.filter((x) => !WRAPPERS.has(x.keyword) && !(x.instancePath === e.path || x.instancePath.startsWith(`${e.path}/`)));
      assert.deepEqual(stray.map((x) => `${x.keyword} at "${x.instancePath}"`), [], `${reason} also fails for another reason`);
    });
  }
});

test("vocabulary.json validates and holds exactly the type and topic enums, once each", () => {
  const vocab = vocabulary();
  const v = validator("vocabulary");
  assert.ok(v(vocab), fmt(v.errors));
  const common = files.find((f) => f.name === "common")!.schema as { $defs: Record<string, { enum: string[] }> };
  for (const [list, def] of [["types", "type"], ["topics", "topic"]] as const) {
    const slugs = (vocab[list] as Array<{ slug: string }>).map((e) => e.slug);
    assert.equal(new Set(slugs).size, slugs.length, `${list} has a duplicate slug`);
    assert.deepEqual([...slugs].sort(), [...common.$defs[def]!.enum].sort(), `vocabulary.json ${list} and common ${def} enum differ`);
  }
  assert.ok((vocab.topics as unknown[]).length >= 35, "about 40 topics");
});

test("generated code is current (pnpm gen)", async () => {
  const generated = await generate();
  const present = readdirSync(GENERATED).filter((f) => f.endsWith(".ts")).sort();
  assert.deepEqual(present, [...generated.keys()].sort());
  for (const [file, text] of generated) assert.equal(readFileSync(join(GENERATED, file), "utf8"), text, `${file} is stale: run pnpm gen`);
});

const hasKey = (node: Json, key: string): boolean =>
  Array.isArray(node) ? node.some((n) => hasKey(n, key)) : !!node && typeof node === "object" && Object.entries(node).some(([k, v]) => k === key || hasKey(v, key));
const XKEY = (node: Json): boolean =>
  Array.isArray(node) ? node.some(XKEY) : !!node && typeof node === "object" && Object.entries(node).some(([k, v]) => k.startsWith("x-") || XKEY(v));

test("each tool's bundled schemas are usable as MCP inputSchema and outputSchema as they are", async (t) => {
  assert.deepEqual(tools.map((x) => x.name).sort(), toolNames(files).sort());
  for (const tool of tools) {
    await t.test(tool.name, () => {
      assert.ok(["shelf:read", "shelf:write", "shelf:owner", "shelf:curate", "shelf:page"].includes(tool.scope), `${tool.name} scope`);
      assert.ok(tool.description.length > 20, `${tool.name} needs a description`);
      for (const [which, schema] of [["inputSchema", tool.inputSchema], ["outputSchema", tool.outputSchema]] as const) {
        const s = schema as JsonObject;
        assert.equal(s.type, "object", `${which}: top-level type must be object`);
        assert.equal(typeof s.properties, "object", `${which}: needs properties`);
        for (const k of ["$ref", "$defs", "$id"]) assert.equal(hasKey(s, k), false, `${which} still has ${k}`);
        assert.equal(XKEY(s), false, `${which} still has an x- keyword`);
        // Standalone: compiles in a fresh ajv with no other schema added.
        newAjv().compile(s);
      }
      const input = tool.inputSchema as JsonObject;
      // Several MCP clients (Claude's tool API among them) refuse combinators at the top of an input schema.
      for (const k of ["oneOf", "anyOf", "allOf", "not", "if", "then", "else", "enum"]) assert.equal(k in input, false, `inputSchema has top-level ${k}`);
      assert.equal(input.additionalProperties, false, "inputSchema must refuse unknown arguments");
      const props = input.properties as Record<string, JsonObject>;
      for (const r of (input.required as string[] | undefined) ?? []) assert.ok(r in props, `required ${r} is not a property`);
      for (const [p, s] of Object.entries(props)) assert.equal(typeof s.description, "string", `argument ${p} has no description`);
    });
  }
});

test("the bundled schemas accept and refuse exactly what the source schemas do", () => {
  const fresh = newAjv();
  const byName = new Map<string, JsonSchema>(tools.flatMap((x) => [[`tools/${x.name}.input`, x.inputSchema], [`tools/${x.name}.result`, x.outputSchema]] as const));
  const checks: Array<[string, Json, boolean]> = [];
  for (const file of readdirSync(join(FIXTURES, "good")).filter((f) => f.endsWith(".json"))) checks.push([schemaFor(file.slice(0, -5)), readJson(join(FIXTURES, "good", file)), true]);
  const expect = readExpect();
  for (const [reason, e] of Object.entries(expect)) checks.push([e.schema, readJson(join(FIXTURES, "bad", `${reason}.json`)), false]);
  let n = 0;
  for (const [name, doc, ok] of checks) {
    const schema = byName.get(name);
    if (!schema) continue;
    const v = fresh.compile(schema);
    assert.equal(v(doc), ok, `${name}: bundled schema disagrees (${fmt(v.errors)})`);
    n++;
  }
  assert.ok(n >= 30, `only ${n} fixtures checked against bundled schemas`);
});

test("every result that carries items requires a thirdParty block", () => {
  for (const f of files.filter((x) => /^tools\/.+\.result$/.test(x.name))) {
    // shelf_context carries compact items (title, description, why) rather than item.schema.json.
    const carriesItems = JSON.stringify(f.schema).includes("item.schema.json") || f.name === "tools/shelf_context.result";
    assert.equal(((f.schema.required as string[]) ?? []).includes("thirdParty"), carriesItems, f.name);
  }
});

test("fixtures are synthetic: example hosts, no emails, keys or home paths", () => {
  for (const dir of ["good", "bad"]) {
    for (const file of readdirSync(join(FIXTURES, dir))) {
      const text = readFileSync(join(FIXTURES, dir, file), "utf8");
      for (const url of text.match(/https?:\/\/[^"\s]+/g) ?? []) {
        const host = new URL(url).hostname;
        assert.ok(/(^|\.)example\.(com|org)$/.test(host) || (host === "x.com" && url.includes("/sampleuser/")), `${dir}/${file}: non-synthetic host ${host}`);
      }
      assert.doesNotMatch(text, /[\w.+-]+@[\w-]+\.[\w.]+/, `${dir}/${file} has an email`);
      assert.doesNotMatch(text, /\/home\/|\/Users\/|C:\\\\/, `${dir}/${file} has a home path`);
      assert.doesNotMatch(text, /\b(sk|pk|ghp|xox[bp])[-_][A-Za-z0-9]{10,}/, `${dir}/${file} has a key-like token`);
    }
  }
  assert.ok(existsSync(join(FIXTURES, "bad", "expect.json")));
});
