/**
 * The docs reminder's importable surface, typed for its own tests.
 *
 * `scripts/docs-reminder.mjs` is plain ESM JavaScript and the repository
 * compiles with `allowJs` off, so a `.ts` test cannot import it without a
 * declaration — the same arrangement as `scripts/nightly-flake-report.d.mts`.
 * Hand-written; `tests/unit/ci/DocsReminder.test.ts` reading real values
 * through it is what keeps it honest.  The driver, which runs git and writes
 * the step summary, is exercised by the workflow.
 */

/** What a change touched, as far as the reminder cares. */
export type DocsReminderResult = {
  readonly sourceFiles: ReadonlyArray<string>;
  readonly englishDocs: number;
  readonly germanDocs: number;
  readonly remindDocs: boolean;
  readonly remindGerman: boolean;
};

export function classify(paths: ReadonlyArray<string>): DocsReminderResult;
export function annotations(result: DocsReminderResult): string[];
export function renderSummary(result: DocsReminderResult, range: { readonly from: string; readonly to: string }): string;
export function parseArguments(argv: ReadonlyArray<string>): Record<string, string>;
