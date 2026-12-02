/**
 * A soft reminder that docs are part of the feature (#420).
 *
 * ## Why a hint and not a gate
 *
 * The rule lives in `CONTRIBUTING.md` ("Docs are part of the feature") and in
 * `.github/pull_request_template.md`'s checklist.  But work reaches `develop`
 * by a local `--no-ff` merge, not through a pull request, so a template alone
 * is never rendered for most of it.  This script looks at what a push or a
 * pull request changed and says so when `src/` moved and no page under
 * `docs/src/content/docs/` did.
 *
 * It cannot know whether a change *needed* docs — a refactor, a bug fix with
 * no visible behaviour, a comment — so it never fails.  A red check that is
 * right half the time trains people to ignore red checks; a warning beside the
 * run is the honest strength for a heuristic.
 *
 * ## Shape
 *
 *     bun scripts/docs-reminder.mjs --from=<sha> --to=<sha> [--summary=<path>]
 *
 * Diffs the two trees (`git diff --name-only`, which needs the two commits and
 * not the history between them, so a shallow checkout plus one fetch is
 * enough), prints a `::warning::` annotation when the reminder applies, and
 * appends a Markdown section to `--summary` (the workflow passes
 * `$GITHUB_STEP_SUMMARY`).  Exit status is 0 on every path, a git failure
 * included: a reminder that cannot be computed is a notice, not a red run.
 */
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

/** Source a reader of the docs could notice changing. */
const SOURCE_PREFIX = 'src/';

/**
 * Under `src/` but not written by hand: `UiAssets.ts` is `bun run build:ui`'s
 * output, and a rebuild of it says nothing about whether the docs kept up.
 */
const GENERATED_SOURCE_PREFIXES = ['src/devtools/generated/'];

/** The documentation site's pages — the English tree, with German beneath it. */
const DOCS_PREFIX = 'docs/src/content/docs/';
const GERMAN_DOCS_PREFIX = 'docs/src/content/docs/de/';

/** An all-zero SHA is what `github.event.before` holds for a newly created branch. */
const NO_COMMIT = /^0+$/;

/**
 * What a change touched, as far as the reminder cares.
 *
 * `sourceFiles` are the hand-written `src/` paths; `englishDocs` and
 * `germanDocs` count pages in each tree.  `remindDocs` is the main hint;
 * `remindGerman` is the second one, for a change that updated one language
 * only — AGENTS.md wants both in the same change.
 */
export function classify(paths) {
  const sourceFiles = paths.filter(
    (path) => path.startsWith(SOURCE_PREFIX) && !GENERATED_SOURCE_PREFIXES.some((prefix) => path.startsWith(prefix)),
  );
  const docs = paths.filter((path) => path.startsWith(DOCS_PREFIX));
  const germanDocs = docs.filter((path) => path.startsWith(GERMAN_DOCS_PREFIX)).length;
  const englishDocs = docs.length - germanDocs;
  return {
    sourceFiles,
    englishDocs,
    germanDocs,
    remindDocs: sourceFiles.length > 0 && docs.length === 0,
    remindGerman: englishDocs > 0 !== germanDocs > 0,
  };
}

/** The `::warning::` lines for the run's annotations, one per hint that applies. */
export function annotations(result) {
  const lines = [];
  if (result.remindDocs) {
    lines.push(
      `::warning title=Docs reminder::${result.sourceFiles.length} file(s) under src/ changed and no page `
        + 'under docs/src/content/docs/ did. If this changes behaviour or public API, the concept guide '
        + '(EN + DE), JSDoc, an example and the CHANGELOG are part of it - see CONTRIBUTING.md. '
        + 'A hint, not a failure.',
    );
  }
  if (result.remindGerman) {
    const changed = result.englishDocs > 0 ? 'English' : 'German';
    const missing = result.englishDocs > 0 ? 'German' : 'English';
    lines.push(
      `::warning title=Docs reminder::${changed} docs pages changed and no ${missing} page did. `
        + 'Every content change updates both languages (AGENTS.md, Documentation).',
    );
  }
  return lines;
}

/** The step-summary section: what was compared and what the reminder found. */
export function renderSummary(result, range) {
  const lines = ['## Docs reminder', '', `Compared \`${range.from}\` → \`${range.to}\`.`, ''];
  if (!result.remindDocs && !result.remindGerman) {
    lines.push(
      result.sourceFiles.length === 0
        ? 'No hand-written file under `src/` changed.'
        : `\`src/\` changed (${result.sourceFiles.length} file(s)) together with the docs — nothing to remind.`,
    );
    return `${lines.join('\n')}\n`;
  }
  if (result.remindDocs) {
    lines.push(
      `**${result.sourceFiles.length} file(s) under \`src/\` changed without a docs page.**  If the change is`
        + ' visible to a user — a feature, an option, a behaviour — the docs are part of it; see'
        + ' `CONTRIBUTING.md`.  A refactor or an invisible fix needs nothing.',
      '',
    );
    const shown = result.sourceFiles.slice(0, 50);
    for (const path of shown) lines.push(`- \`${path}\``);
    if (result.sourceFiles.length > shown.length) lines.push(`- … and ${result.sourceFiles.length - shown.length} more`);
    lines.push('');
  }
  if (result.remindGerman) {
    lines.push(
      `**Docs changed in one language only** — ${result.englishDocs} English page(s), ${result.germanDocs} German.`
        + '  Every content change updates both.',
      '',
    );
  }
  lines.push('_This check never fails a run; it is a reminder._');
  return `${lines.join('\n')}\n`;
}

/** `--name=value` arguments into a record. */
export function parseArguments(argv) {
  const out = {};
  for (const argument of argv) {
    const match = /^--([\w-]+)=(.*)$/.exec(argument);
    if (match) out[match[1]] = match[2];
  }
  return out;
}

/** Print a notice and stop — never with a failure status. */
function notice(message) {
  console.log(`::notice title=Docs reminder::${message}`);
}

function main(argv) {
  const { from, to, summary } = parseArguments(argv);
  if (!from || !to || NO_COMMIT.test(from)) {
    notice('no earlier commit to compare against (a new branch, or no range given) - nothing to check.');
    return;
  }
  const diff = spawnSync('git', ['diff', '--name-only', '--no-renames', from, to], { encoding: 'utf8' });
  if (diff.status !== 0) {
    notice(`could not diff ${from}..${to} (${(diff.stderr ?? '').trim() || `exit ${diff.status}`}) - nothing to check.`);
    return;
  }
  const paths = diff.stdout.split(/\r?\n/).filter((line) => line !== '');
  const result = classify(paths);
  for (const line of annotations(result)) console.log(line);
  if (summary) appendFileSync(summary, renderSummary(result, { from, to }));
}

// `import.meta.main`, like the sibling scripts: a test imports the exported
// half without running the driver.
if (import.meta.main) main(process.argv.slice(2));
