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

## Pull requests

The project is pre-1.0 and has a single maintainer, so a pull request
that starts as an issue — with the approach agreed there — has the best
chance of landing.
