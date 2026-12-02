## What and why

<!-- The issue this works against (Closes #NNN / Refs #NNN), and what changes. -->

## Documentation — part of the feature, not a follow-up

A change visible to a user (a feature, an option, a behaviour, an API) is
not done until it is documented.  Tick what applies, strike out what does
not and say why.  See [CONTRIBUTING.md](../CONTRIBUTING.md#docs-are-part-of-the-feature).

- [ ] **Concept guide** under `docs/src/content/docs/`, in **English and
      German in the same change**: motivation, how it works, its HOCON keys,
      failure and recovery behaviour, operations notes.
- [ ] **JSDoc** on every new public API, explaining the *why*, not
      restating the code.
- [ ] **Runnable example** under `examples/`, with its entry in
      `tests/examples/examples.manifest.json` (an `expect` substring), or
      an in-guide sample.
- [ ] **CHANGELOG** entry under `[Unreleased]`, with a `BREAKING` marker and
      a one-line migration note if it breaks anything.
- [ ] **README** updated for a feature or behaviour change.

## Verification

- [ ] `bun run typecheck` and `bun run typecheck:dev`
- [ ] `bun test`
- [ ] Anything else this change needs per [AGENTS.md](../AGENTS.md#verification-gates-before-every-commit)
      (smoke, examples, benchmarks, `build:ui`)
