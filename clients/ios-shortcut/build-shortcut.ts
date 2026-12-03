// Builds clients/ios-shortcut/Save to Tabor.plist: the "Save to Tabor" share-sheet shortcut, unsigned, as an XML plist.
// It is the flow in README.md ("Build it"), action for action: two Text actions (the import questions), Ask for Input,
// Get Contents of URL, Show Notification. No If, no Detect Link, no Get Dictionary Value: every text an action needs is
// a WFTextTokenString, except the plain values listed in KNOWN_SAFE_PLAIN (APP-34). The Mac signs it (README, "Install (one tap)"):
//   shortcuts sign --mode anyone --input "Save to Tabor.plist" --output "Save to Tabor.shortcut"
//
// Run: node --experimental-strip-types --no-warnings clients/ios-shortcut/build-shortcut.ts
//
// No key is ever in this file or its output. The owner key and the shelf's address are import questions: Shortcuts asks
// for them when the shortcut is added, and writes the answers into the two Text actions they point at.
//
// Format sources (the .shortcut format is undocumented by Apple; these are the reverse-engineered references used):
// - Cherri compiler, github.com/electrikmilk/cherri @ 79fa95a (2026-11-29): shortcut.go (Shortcut, WFQuestion, Value,
//   WFTextTokenString/Attachment, WFConditionParam structs; condition codes Is=4, Any=100; workflow type "sharesheet" =
//   ActionExtension; content item classes; client version table "27.2" = 5114.0.8.3, minimum 900), shortcutgen.go
//   (import questions: Category "Parameter", 0-based ActionIndex; conditionals: GroupingIdentifier, WFControlFlowMode
//   0/1/2, End If carries the UUID its "If Result" output is referenced by; single conditions written flat as
//   WFCondition/WFInput/WFConditionalActionString; dictionary items WFItemType 0 with WFTextTokenString key and value;
//   attachmentsByRange keys "{pos, 1}" over U+FFFC), parser.go (WFWorkflowNoInputBehavior names), actions/web.cherri
//   (downloadurl: WFURL, WFHTTPMethod, WFHTTPBodyType "JSON", WFJSONValues, WFHTTPHeaders; detect.link WFInput),
//   actions/basic.cherri (notification WFNotificationActionBody; showresult "Text"; getvalueforkey WFInput,
//   WFDictionaryKey, WFGetDictionaryValueType "Value"; getitemfromlist WFItemSpecifier "First Item"; ask
//   WFAskActionPrompt typed `text`, WFInputType; a `text` argument goes through attachmentValues/paramValue in
//   shortcutgen.go, which writes a WFTextTokenString), variables.go (Shortcut Input is Type "ExtensionInput"), and tests/decomp-me.plist
//   (a real exported shortcut: import questions, conditionals, gettext, setvariable).
// - shortcuts-js, github.com/joshfarrant/shortcuts-js: src/actions/getContentsOfURL.ts (ShowHeaders true alongside
//   WFHTTPHeaders), src/interfaces/WF/WFWorkflowActionParameters.ts.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const DEFAULT_BASE = "https://shelf.example.com/shelf";
export const KEY_QUESTION = "Paste your Tabor key";
export const BASE_QUESTION = "The shelf's address (no trailing slash)";
export const OUTPUT_FILE = "Save to Tabor.plist";

// ---- plist values -------------------------------------------------------------------------------------------------

type PValue = string | number | boolean | PValue[] | { [key: string]: PValue };
type PDict = { [key: string]: PValue };

const OBJ = "￼"; // Shortcuts' placeholder character for an inline variable inside text

/** A stable uppercase UUID from a name, so the file is the same every build. */
function uuid(name: string): string {
  const h = createHash("sha256").update(`save-to-tabor:${name}`).digest("hex");
  const v = `4${h.slice(13, 16)}`;
  const variant = ((parseInt(h[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${v}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`.toUpperCase();
}

// ---- references -----------------------------------------------------------------------------------------------------

/** What a reference points at: an earlier action's output, or the shortcut's input. */
type Ref =
  | { kind: "output"; name: string; uuid: string }
  | { kind: "input" };

function refValue(r: Ref): PDict {
  switch (r.kind) {
    case "output":
      return { OutputName: r.name, OutputUUID: r.uuid, Type: "ActionOutput" };
    case "input":
      return { Type: "ExtensionInput" };
  }
}

/** Text made of literal strings and references, e.g. tokens(baseText, SAVE_PATH). */
function tokens(...parts: (string | Ref)[]): PDict {
  let text = "";
  const byRange: PDict = {};
  for (const p of parts) {
    if (typeof p === "string") {
      text += p;
    } else {
      byRange[`{${text.length}, 1}`] = refValue(p); // all literal text here is in the BMP, so length counts UTF-16 units
      text += OBJ;
    }
  }
  const value: PDict = { string: text };
  if (Object.keys(byRange).length > 0) value.attachmentsByRange = byRange;
  return { Value: value, WFSerializationType: "WFTextTokenString" };
}

/** A dictionary of text fields (JSON body or headers). */
function textDict(fields: [string, (string | Ref)[]][]): PDict {
  return {
    Value: {
      WFDictionaryFieldValueItems: fields.map(([key, value]) => ({ WFItemType: 0, WFKey: tokens(key), WFValue: tokens(...value) })),
    },
    WFSerializationType: "WFDictionaryFieldValue",
  };
}

// ---- actions --------------------------------------------------------------------------------------------------------

type Action = { WFWorkflowActionIdentifier: string; WFWorkflowActionParameters: PDict };

const act = (id: string, params: PDict): Action => ({ WFWorkflowActionIdentifier: `is.workflow.actions.${id}`, WFWorkflowActionParameters: params });

/** The path the shortcut POSTs to under the base address: `reply=text` makes the shelf answer only its ready line, as
 * text, so the shortcut shows the answer as it comes and reads no key out of a dictionary (APP-34). */
export const SAVE_PATH = "/v1/save?reply=text";

/** Action parameters that are a plain top-level string, and why each is safe. Every other text parameter is a
 * WFTextTokenString: on iOS 27 a plain text value imported empty twice (the If's comparison text, APP-34) and stopped
 * the run with "Please choose a value for each parameter". test/clients-shortcut.test.ts holds the file to this list. */
export const KNOWN_SAFE_PLAIN: Readonly<Record<string, string>> = {
  UUID: "an action's identity for output references, not a field the editor shows",
  WFTextActionText: "the two Text actions the import questions fill; his answers there arrived (the save reached the shelf with his address and key)",
  WFInputType: "an enum picker (Ask for Input's Text type), not typed text",
  WFHTTPMethod: "an enum picker (POST); the save arrived as a POST",
  WFHTTPBodyType: "an enum picker (JSON); the save arrived as JSON",
};

// ---- the shortcut (README "Build it", steps 1-6) --------------------------------------------------------------------

export function buildShortcut(): PDict {
  const u = { baseText: uuid("base text"), keyText: uuid("key text"), note: uuid("ask note"), save: uuid("save") };

  const base: Ref = { kind: "output", name: "Text", uuid: u.baseText };
  const key: Ref = { kind: "output", name: "Text", uuid: u.keyText };
  const input: Ref = { kind: "input" };
  const note: Ref = { kind: "output", name: "Provided Input", uuid: u.note };
  const answer: Ref = { kind: "output", name: "Contents of URL", uuid: u.save };

  const actions: Action[] = [
    // 2. The shelf's address: filled by the base-address import question.
    act("gettext", { UUID: u.baseText, WFTextActionText: DEFAULT_BASE }),
    // 3. The key: empty here, filled only on the phone by the key import question.
    act("gettext", { UUID: u.keyText, WFTextActionText: "" }),
    // 4. The optional line. The prompt is text the editor shows in a token field, so it is written as one (Cherri's
    // `ask` declares it `text`, and a `text` argument serializes as a WFTextTokenString).
    act("ask", { UUID: u.note, WFAskActionPrompt: tokens("Add a line (optional)"), WFInputType: "Text" }),
    // 5. Send what was shared as text; the shelf saves its first link, or the text as an idea when it has none.
    act("downloadurl", {
      ShowHeaders: true,
      UUID: u.save,
      WFHTTPBodyType: "JSON",
      WFHTTPHeaders: textDict([
        ["Authorization", ["Bearer ", key]],
        ["Content-Type", ["application/json"]],
      ]),
      WFHTTPMethod: "POST",
      WFJSONValues: textDict([["text", [input]], ["note", [note]]]),
      WFURL: tokens(base, SAVE_PATH),
    }),
    // 6. Show the shelf's line as it came: "Saved to your shelf", "Already on your shelf" or "Couldn't save: …".
    act("notification", { WFNotificationActionBody: tokens(answer) }),
  ];

  const indexOf = (textUuid: string): number => actions.findIndex((a) => a.WFWorkflowActionParameters.UUID === textUuid);

  return {
    WFQuickActionSurfaces: [],
    WFWorkflowActions: actions as unknown as PValue[],
    WFWorkflowClientVersion: "5114.0.8.3", // iOS 27.2 per Cherri's version table; the minimum below is what gates opening it
    WFWorkflowHasOutputFallback: false,
    WFWorkflowHasShortcutInputVariables: true,
    WFWorkflowIcon: { WFWorkflowIconGlyphNumber: 61440, WFWorkflowIconStartColor: 3031607807 },
    WFWorkflowImportQuestions: [
      { ActionIndex: indexOf(u.baseText), Category: "Parameter", DefaultValue: DEFAULT_BASE, ParameterKey: "WFTextActionText", Text: BASE_QUESTION },
      { ActionIndex: indexOf(u.keyText), Category: "Parameter", DefaultValue: "", ParameterKey: "WFTextActionText", Text: KEY_QUESTION },
    ],
    // 1. Share sheet; URLs and text. Safari web pages are left out: as text a web page item may not be its address,
    // and Safari also shares the page as a URL, which is what this takes.
    WFWorkflowInputContentItemClasses: ["WFStringContentItem", "WFURLContentItem"],
    WFWorkflowMinimumClientVersion: 900,
    WFWorkflowMinimumClientVersionString: "900",
    WFWorkflowNoInputBehavior: { Name: "WFWorkflowNoInputBehaviorShowError", Parameters: { Error: "Share a link or some text to save it." } },
    WFWorkflowOutputContentItemClasses: [],
    WFWorkflowTypes: ["ActionExtension"],
  };
}

// ---- XML plist ------------------------------------------------------------------------------------------------------

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function xml(v: PValue, depth: number): string {
  const pad = "\t".repeat(depth);
  if (typeof v === "string") return `${pad}<string>${esc(v)}</string>`;
  if (typeof v === "boolean") return `${pad}<${v}/>`;
  if (typeof v === "number") {
    if (!Number.isInteger(v)) throw new Error(`only integers are written: ${v}`);
    return `${pad}<integer>${v}</integer>`;
  }
  if (Array.isArray(v)) return v.length === 0 ? `${pad}<array/>` : `${pad}<array>\n${v.map((x) => xml(x, depth + 1)).join("\n")}\n${pad}</array>`;
  const keys = Object.keys(v).sort();
  if (keys.length === 0) return `${pad}<dict/>`;
  const body = keys.map((k) => `${pad}\t<key>${esc(k)}</key>\n${xml(v[k] as PValue, depth + 1)}`).join("\n");
  return `${pad}<dict>\n${body}\n${pad}</dict>`;
}

export function toPlist(root: PDict): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n' +
    `${xml(root, 0)}\n` +
    "</plist>\n"
  );
}

export const outputPath = (): string => join(dirname(fileURLToPath(import.meta.url)), OUTPUT_FILE);

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(outputPath(), toPlist(buildShortcut()));
  console.log(`wrote ${outputPath()}`);
}
