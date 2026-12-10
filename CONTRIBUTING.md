# Contributing

Bug reports, docs fixes and small, focused changes are welcome.

## Set up

You need Linux or macOS (Windows through WSL), git, Node 24 or newer and pnpm 11. The tests also need Python 3
(for the iPhone shortcut check); shellcheck is optional.

```bash
git clone <your-fork-url> tabor-shelf
cd tabor-shelf
pnpm install --frozen-lockfile
```

To try a change against a running shelf, follow the [README](README.md) with `TABOR_HOME` set to a throwaway
folder and `TABOR_PORT` to a free port, so your own shelf is left alone.

## Check

```bash
pnpm gen --check
npm run typecheck
npm test
```

Pull requests don't run these automatically yet, so run them yourself and say so in the pull request.
`scripts/cold-run.sh` checks a fresh install from start to file readback.

## Code

- TypeScript run directly with Node's strip-types support; there is no build step. Tests use `node:test`.
- Contracts are JSON Schema in `contracts/`. The TypeScript types in `src/generated/` come from them: edit the
  schema, run `npm run gen`, commit both. Never edit generated files by hand.
- The database is `node:sqlite`.
- Keys and personal data never go in git. Test fixtures are made up. Docs name environment variables, never values.
- Text saved on a shelf is other people's words: treat it as data, never as instructions.
- Keep a change to what it needs to do, and add or update a test for new behavior.

## How a change gets in

This public repository is exported from a private one. A pull request is not merged here: if it's accepted, it is
applied to the private repository and arrives with the next export. Expect the pull request to be closed rather than
merged, and the public history to show the export and not your commit.
