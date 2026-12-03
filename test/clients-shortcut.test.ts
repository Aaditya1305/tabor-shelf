// The iPhone shortcut file (clients/ios-shortcut): it parses as a plist, it is what the generator writes today,
// it carries no key, the key and the address come from import questions, it POSTs to <Base>/v1/save?reply=text and
// shows the answer as it comes, and no action holds a plain text value that could import empty (APP-34).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildShortcut, toPlist, outputPath, DEFAULT_BASE, KEY_QUESTION, KNOWN_SAFE_PLAIN, SAVE_PATH } from "../clients/ios-shortcut/build-shortcut.ts";

type Any = any;

const file = outputPath();
const raw = readFileSync(file, "utf8");

/** Parsed by python's plistlib, an independent reader of Apple's XML plist format. */
const parsedJson = (await promisify(execFile)("python3", ["-I", "-c", "import plistlib,json,sys;print(json.dumps(plistlib.load(open(sys.argv[1],'rb'))))", file], { encoding: "utf8" })).stdout;
function parsed(): Any { return JSON.parse(parsedJson); }

const actions = (): Any[] => parsed().WFWorkflowActions;
const id = (a: Any): string => a.WFWorkflowActionIdentifier;

test("the committed file is what the generator writes (regenerate with build-shortcut.ts)", () => {
  assert.equal(raw, toPlist(buildShortcut()));
});

test("it parses as a plist", () => {
  const d = parsed();
  assert.ok(Array.isArray(d.WFWorkflowActions) && d.WFWorkflowActions.length > 0);
});

test("no key is in the file", () => {
  assert.doesNotMatch(raw, /tsk_/);
  assert.doesNotMatch(raw, /[A-Za-z0-9_-]{43}/);
  const keyText = actions()[parsed().WFWorkflowImportQuestions.find((q: Any) => q.Text === KEY_QUESTION).ActionIndex];
  assert.equal(keyText.WFWorkflowActionParameters.WFTextActionText, "");
});

test("the flow is five actions: two Text, Ask for Input, Get Contents of URL, Show Notification", () => {
  assert.deepEqual(actions().map(id), [
    "is.workflow.actions.gettext",
    "is.workflow.actions.gettext",
    "is.workflow.actions.ask",
    "is.workflow.actions.downloadurl",
    "is.workflow.actions.notification",
  ]);
});

test("no If, no Detect Link, no Get Item from List, no Get Dictionary Value, no Set Variable", () => {
  const ids = actions().map(id);
  for (const gone of ["conditional", "detect.link", "getitemfromlist", "getvalueforkey", "setvariable"]) {
    assert.ok(!ids.includes(`is.workflow.actions.${gone}`), `${gone} is gone`);
  }
});

test("no action parameter is a plain string except the known-safe ones; every text the editor shows is a token string", () => {
  for (const a of actions()) {
    for (const [k, v] of Object.entries(a.WFWorkflowActionParameters as Record<string, unknown>)) {
      if (typeof v !== "string") continue;
      assert.ok(k in KNOWN_SAFE_PLAIN, `${id(a)}.${k} is a plain string`);
    }
  }
  const ask = actions().find((a) => id(a) === "is.workflow.actions.ask").WFWorkflowActionParameters;
  assert.equal(ask.WFAskActionPrompt.WFSerializationType, "WFTextTokenString");
  assert.equal(ask.WFAskActionPrompt.Value.string, "Add a line (optional)");
  for (const reason of Object.values(KNOWN_SAFE_PLAIN)) assert.ok(reason.length > 10, "each known-safe parameter says why");
});

test("the key and the base address are import questions on the two Text actions", () => {
  const d = parsed();
  const qs: Any[] = d.WFWorkflowImportQuestions;
  assert.equal(qs.length, 2);
  for (const q of qs) {
    assert.equal(q.Category, "Parameter");
    assert.equal(q.ParameterKey, "WFTextActionText");
    assert.equal(id(d.WFWorkflowActions[q.ActionIndex]), "is.workflow.actions.gettext");
  }
  const key = qs.find((q) => q.Text === KEY_QUESTION);
  const base = qs.find((q) => q.DefaultValue === DEFAULT_BASE);
  assert.ok(key && base && key !== base);
  assert.equal(key.DefaultValue, "");
});

test("share sheet only, for URLs and text", () => {
  const d = parsed();
  assert.deepEqual(d.WFWorkflowTypes, ["ActionExtension"]);
  assert.deepEqual([...d.WFWorkflowInputContentItemClasses].sort(), ["WFStringContentItem", "WFURLContentItem"]);
  assert.equal(typeof d.WFWorkflowClientVersion, "string");
  assert.equal(typeof d.WFWorkflowMinimumClientVersion, "number");
});

test("the save POSTs JSON {text: Shortcut Input, note: Provided Input} to <Base>/v1/save?reply=text with a Bearer Key header", () => {
  const all = actions();
  const saves = all.filter((a) => id(a) === "is.workflow.actions.downloadurl");
  assert.equal(saves.length, 1);
  const uuidOf = (i: number): string => all[i].WFWorkflowActionParameters.UUID;
  const qs: Any[] = parsed().WFWorkflowImportQuestions;
  const keyUuid = uuidOf(qs.find((q) => q.Text === KEY_QUESTION).ActionIndex);
  const baseUuid = uuidOf(qs.find((q) => q.DefaultValue === DEFAULT_BASE).ActionIndex);
  const p = saves[0].WFWorkflowActionParameters;
  assert.equal(p.WFHTTPMethod, "POST");
  assert.equal(p.WFHTTPBodyType, "JSON");
  assert.equal(SAVE_PATH, "/v1/save?reply=text");
  assert.equal(p.WFURL.Value.string, `\uFFFC${SAVE_PATH}`);
  assert.deepEqual(p.WFURL.Value.attachmentsByRange["{0, 1}"], { OutputName: "Text", OutputUUID: baseUuid, Type: "ActionOutput" });
  const headers: Any[] = p.WFHTTPHeaders.Value.WFDictionaryFieldValueItems;
  const auth = headers.find((h) => h.WFKey.Value.string === "Authorization");
  assert.equal(auth.WFValue.Value.string, "Bearer \uFFFC");
  assert.deepEqual(auth.WFValue.Value.attachmentsByRange["{7, 1}"], { OutputName: "Text", OutputUUID: keyUuid, Type: "ActionOutput" });
  const ct = headers.find((h) => h.WFKey.Value.string === "Content-Type");
  assert.equal(ct.WFValue.Value.string, "application/json");
  const fields: Any[] = p.WFJSONValues.Value.WFDictionaryFieldValueItems;
  assert.deepEqual(fields.map((f) => f.WFKey.Value.string), ["text", "note"]);
  assert.deepEqual(fields[0].WFValue.Value.attachmentsByRange["{0, 1}"], { Type: "ExtensionInput" });
  assert.equal(fields[1].WFValue.Value.attachmentsByRange["{0, 1}"].OutputName, "Provided Input");
});

test("every output reference points at an earlier action's UUID", () => {
  const seen = new Set<string>();
  const walk = (v: Any, out: string[]): void => {
    if (v && typeof v === "object") {
      if (v.Type === "ActionOutput") out.push(v.OutputUUID);
      for (const x of Object.values(v)) walk(x, out);
    }
  };
  for (const a of actions()) {
    const refs: string[] = [];
    walk(a.WFWorkflowActionParameters, refs);
    for (const r of refs) assert.ok(seen.has(r), `${id(a)} references ${r} before it exists`);
    if (a.WFWorkflowActionParameters.UUID) seen.add(a.WFWorkflowActionParameters.UUID);
  }
});

test("the answer: the shelf's own line, straight from Get Contents of URL into the notification", () => {
  const a = actions();
  const save = a.find((x) => id(x) === "is.workflow.actions.downloadurl").WFWorkflowActionParameters;
  const notes = a.filter((x) => id(x) === "is.workflow.actions.notification");
  assert.equal(notes.length, 1);
  const body = notes[0]!.WFWorkflowActionParameters.WFNotificationActionBody;
  assert.equal(body.WFSerializationType, "WFTextTokenString");
  assert.deepEqual(body.Value.attachmentsByRange["{0, 1}"], { OutputName: "Contents of URL", OutputUUID: save.UUID, Type: "ActionOutput" });
});
