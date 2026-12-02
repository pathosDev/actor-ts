# Contributing to actor-ts

Thanks for wanting to help. This file is a pointer, not a second copy of
the rules: the working standards live in one place, so they cannot drift.

- **How changes are made** — branches, commit style, verification gates,
  documentation in English and German, the code conventions:
  [`AGENTS.md`](./AGENTS.md). It is written for human and agent
  contributors alike.
- **Filing an issue** — open one through a
  [template](https://github.com/pathosDev/actor-ts/issues/new/choose): bug,
  feature, documentation or security. Check the tracker first; work starts
  from an issue.
- **A security finding** — anything exploitable against a deployed system
  goes through the private channel in [`SECURITY.md`](./SECURITY.md), not
  a public issue.

## Docs are part of the feature

A change a user can notice — a feature, an option, a behaviour, a public
API — is not done until it is documented, in the same change rather than a
follow-up. What that means in practice is the checklist in
[`.github/pull_request_template.md`](./.github/pull_request_template.md):
a concept guide in English and German, JSDoc on the new public API, a
runnable example, a CHANGELOG entry (with a migration note when it breaks
something), and the README for a feature. How the docs are laid out and
kept in two languages is in [`AGENTS.md`](./AGENTS.md#documentation-all-languages).

A large module — a new subsystem, a new backend, a new integration — gets a
docs chapter of its own and an example application, not a paragraph in
someone else's page.

The `docs-reminder` workflow leaves a warning on a push to `develop` or a
pull request whose `src/` changes arrive with no docs page, or whose docs
change in one language only. It never fails a run: a refactor or an
invisible fix needs no docs, and only you can tell which one you made.

## Formatting and linting

[Biome](https://biomejs.dev) formats and lints the TypeScript under `src/`,
`tests/`, `examples/`, `benchmarks/` and `scripts/` (#417); `biome.json`
says exactly which files. The version is pinned in `package.json`, so the
one `bun install` gives you is the one CI checks with.

| Command                | What it does                                              |
| ---------------------- | --------------------------------------------------------- |
| `bun run format`       | Rewrites the files the formatter would change.            |
| `bun run format:check` | Reports them, writes nothing.                             |
| `bun run lint`         | Runs the linter.                                          |
| `bun run check`        | `biome ci`: both, read-only — what the `lint` workflow runs. |

**Format on save.** Install the Biome extension for your editor
([VS Code](https://marketplace.visualstudio.com/items?itemName=biomejs.biome),
[JetBrains](https://plugins.jetbrains.com/plugin/22761-biome), Zed and
Neovim have it built in or as a plugin), and make it the formatter for
TypeScript. In VS Code that is, in `.vscode/settings.json` or your user
settings:

```json
{
  "[typescript]": { "editor.defaultFormatter": "biomejs.biome" },
  "editor.formatOnSave": true
}
```

The extension finds `biome.json` and the pinned binary in `node_modules`, so
it formats exactly as `bun run format` does.

**Line endings.** `biome.json` sets `lineEnding: "auto"`: CRLF on Windows,
LF elsewhere. That matches a Windows clone with git's default
`core.autocrlf=true`, which checks the repository's LF files out as CRLF. A
Windows clone with `core.autocrlf=false` checks them out as LF, and
`bun run check` then reports every file; either set `autocrlf=true` for the
clone or rely on the `lint` workflow, which runs on Linux.

**Blame.** The one commit that formatted the whole tree is listed in
`.git-blame-ignore-revs`. Tell git once per clone, and `git blame` looks
through it to the change that actually wrote a line:

```sh
git config blame.ignoreRevsFile .git-blame-ignore-revs
```

GitHub's blame view reads the file on its own.

**Lint rules.** The linter runs Biome's `recommended` preset. The rules
that are `"off"` in `biome.json` are the ones the tree did not satisfy when
Biome arrived, not decisions that they are wrong here; #1904 works through
them one at a time, each re-enabled together with its fixes.
`noFloatingPromises` is on for `src/` only (#262): in the tests it misreads
fast-check's overloaded `fc.assert` as returning a promise. A rule that is
wrong for this repository is turned off with its reason written here,
never silenced line by line to get a commit through.

Biome does not host every rule this repository enforces. The ban on
unexplained fixed delays in tests lives in `tests/unit/ci/SleepRatchet.test.ts`
(#418), because what it needs — a per-file ledger that may only shrink, a
reason comment beside each wait, and room for the waits that must stay
because they assert an absence — is not something a lint rule can express.
A Biome `noRestrictedGlobals` ban on `setTimeout` in `tests/**` would
forbid exactly those.

## Pull requests

The project is pre-1.0 and has a single maintainer, so a pull request
that starts as an issue — with the approach agreed there — has the best
chance of landing.
