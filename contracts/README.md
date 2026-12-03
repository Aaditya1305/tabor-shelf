# Contracts

The shelf's contracts are JSON Schema (draft 2020-12) in `shelf/`, with synthetic fixtures. TypeScript is generated from them by `pnpm gen` into `src/generated/` and never written by hand; `pnpm gen --check` fails when that output is stale.

| File | What it is |
|---|---|
| `shelf/item.schema.json` | One shelf item: a link, an idea, or a page (spec parts 1 and 11) |
| `shelf/board.schema.json`, `shelf/proposal.schema.json` | A board, and a janitor's immutable board set proposal (spec part 10) |
| `shelf/common.schema.json` | Shared pieces: handle, ULID, the type and topic enums, state, visibility, `thirdParty`, `mentions` |
| `shelf/vocabulary.schema.json`, `shelf/vocabulary.json` | The shared vocabulary of types and topics, each with its meaning |
| `shelf/tools/<tool>.input.schema.json`, `.result.schema.json` | Each MCP tool's arguments and result (spec part 3) |

## Generated

- `src/generated/types.ts`: a type for each schema (`ShelfItem`, `ShelfSaveInput`, ...).
- `src/generated/contract.ts`:
  - `schemas`: the schemas as written;
  - `tools`: each tool's name, scope, description and its input and output schema **bundled**, with every `$ref` inlined and no `$defs` or `x-` keywords, so the MCP server serves them as `inputSchema` and `outputSchema` unchanged;
  - `vocabulary`: a copy of `vocabulary.json`.

## Rules

- **`$id`** is `https://contracts.tabor-shelf.invalid/shelf/v1/<path>.schema.json`, where `<path>` is the file's path under `shelf/` (`tools/shelf_save.input`). The `.invalid` host is deliberate, as in cello-kit: it's an identifier, not a URL anything serves. `v1` is the contract's major version. Cross-file `$ref`s are relative (`../common.schema.json#/$defs/handle`), so they resolve the same against the `$id` and on disk.
- **Versions:** every schema has `x-schemaVersion: 1`. Within v1, changes are additive only: add an optional field or a new enum value that readers can ignore, and never rename, remove or tighten one. A breaking change is a new `v2` directory of `$id`s.
- **Topics and types** are enums in `common.schema.json` and listed with their meanings in `vocabulary.json`. The tests require the two to hold exactly the same slugs, so a new topic is one change to both files.
- **Who writes what.** Savers (with their notes and `for`), tags, an idea's `text`, `state`, `review` and `visibility` are written by people and agents. `title`, `description`, `classifiers` and `enrichment` are written by the tool. For a link, `title`, `description` and `classifiers.why` hold or describe other people's words, and every result that carries items names them in `thirdParty`.
- **MCP-ready inputs:** a tool's bundled input schema has `type: object` at the top, `additionalProperties: false`, a description on every argument, and no top-level `oneOf`/`anyOf`/`allOf`/`not`/`if`. Several clients refuse those, so a rule like "url or text, not both" is enforced by the server and stated in the tool's description.
- **Fixtures** are fully synthetic: `example.com`/`example.org` hosts (or `x.com/sampleuser/...`), made-up handles, dates in 2030. The tests scan them for emails, home paths and key-like tokens.
  - `shelf/fixtures/good/<schema>__<case>.json` must validate. `<schema>` is `item`, `vocabulary` or a tool schema such as `shelf_save.input`.
  - `shelf/fixtures/bad/<reason>.json` must fail. `bad/expect.json` lists each reason's schema, the ajv keyword and instance path it must fail at, and for `required` the missing property. Every other error must sit at or under that path, or be an `if`/`oneOf`/`anyOf` wrapper, so a fixture can't pass by failing for another reason.
