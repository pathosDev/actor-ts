/**
 * **A test that names a framework component must import from the project
 * (#1017).**
 *
 * `ReplayMutationFuzz.test.ts` used to open with a header saying it exercised
 * "the persistence recovery fold" and that "PersistentActor's replay is a
 * fold", and then imported `bun:test` and `fast-check` and nothing else.  Its
 * nine cases proved laws of `Array.prototype.reduce`, executed no line of
 * `src/`, and stayed green whatever happened to the code they were named for
 * — while #208, the issue they were filed against, was closed on their
 * strength.
 *
 * So a test file whose `describe` titles or leading doc comment name a class
 * `src/` exports must import something from the repository — the module
 * itself, a barrel, or a test helper that does.  A file that names one and
 * imports nothing of ours is either testing something else under the
 * component's name, or reaching it in a way this scan cannot see.  One such
 * way is recognised on its own: a test that reads files (`readFileSync`,
 * `readdirSync`) is checking source or documentation as text, which is what
 * the many claim-and-pointer guards do.  The rest are listed in
 * {@link REACHES_THE_PROJECT_ANOTHER_WAY} with how.
 *
 * Deliberately not a stricter "imports the module that declares the class"
 * rule: the sharding, singleton and pub-sub suites reach their component
 * through test helpers, correctly, and a rule that flagged those would be
 * answered with an allow-list as long as the defect is rare.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, test } from 'bun:test';

const REPOSITORY_ROOT = join(import.meta.dir, '..', '..', '..');

/** A single backslash, spelled so no shell heredoc or editor can eat it. */
const BACKSLASH = String.fromCharCode(92);

/**
 * Test files that name a component and import nothing of ours, each with the
 * route by which it does reach the code.
 */
const REACHES_THE_PROJECT_ANOTHER_WAY: Readonly<Record<string, string>> = {
  'tests/unit/runtime/NodeHonoRunnerTlsBag.test.ts': 'runs its case in a child Node process that imports the runner',
};

function filesUnder(directory: string, found: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') filesUnder(path, found);
      continue;
    }
    found.push(path);
  }
  return found;
}

const relativeToRoot = (absolutePath: string): string =>
  absolutePath
    .split(BACKSLASH)
    .join('/')
    .slice(REPOSITORY_ROOT.split(BACKSLASH).join('/').length + 1);

/** Every class `src/` exports, by name. */
function exportedClassNames(): ReadonlySet<string> {
  const names = new Set<string>();
  for (const file of filesUnder(join(REPOSITORY_ROOT, 'src')).filter((path) => path.endsWith('.ts'))) {
    for (const match of readFileSync(file, 'utf8').matchAll(/^export (?:abstract )?class ([A-Z][A-Za-z0-9]+)/gm)) {
      names.add(match[1]!);
    }
  }
  return names;
}

/**
 * The exported classes `source` names in its `describe` titles or its leading
 * doc comment, when it imports nothing from the repository; empty otherwise.
 */
export function componentsNamedWithoutAProjectImport(source: string, classes: ReadonlySet<string>): string[] {
  const importsFromTheProject = /\bfrom\s+'\.{1,2}\//.test(source) || /\bimport\(\s*'\.{1,2}\//.test(source);
  if (importsFromTheProject) return [];
  // A test that reads files is checking text, not behaviour.
  if (/\b(?:readFileSync|readdirSync)\b/.test(source)) return [];
  const header = /^\s*\/\*\*([\s\S]*?)\*\//.exec(source)?.[1] ?? '';
  const titles = [...source.matchAll(/\bdescribe(?:\.each\([^)]*\))?\(\s*['`]([^'`]*)['`]/g)].map((match) => match[1]!);
  const named = new Set<string>();
  for (const text of [header, ...titles]) {
    for (const word of text.match(/\b[A-Z][A-Za-z0-9]{3,}\b/g) ?? []) if (classes.has(word)) named.add(word);
  }
  return [...named].sort();
}

const classes = exportedClassNames();
const testFiles = filesUnder(join(REPOSITORY_ROOT, 'tests'))
  .filter((path) => path.endsWith('.test.ts'))
  .map((path) => ({ file: relativeToRoot(path), source: readFileSync(path, 'utf8') }));

describe('a test that names a component imports from the project (#1017)', () => {
  test('the scan sees the shape the replay fuzzer had', () => {
    const shape = [
      '/**',
      " * Exercises the persistence recovery fold.  PersistentActor's replay is a fold.",
      ' */',
      "import { describe, expect, test } from 'bun:test';",
      "import * as fc from 'fast-check';",
      "describe('replay-mutation fuzz — counter reducer', () => {});",
    ].join('\n');
    expect(componentsNamedWithoutAProjectImport(shape, classes)).toEqual(['PersistentActor']);
    const fixed = `${shape}\nimport { PersistentActor } from '../../src/persistence/index.js';`;
    expect(componentsNamedWithoutAProjectImport(fixed, classes)).toEqual([]);
  });

  test('the scan reads the tree it claims to', () => {
    expect(classes.size).toBeGreaterThan(300);
    expect(testFiles.length).toBeGreaterThan(500);
  });

  test('no test names a component it never imports anything of ours to reach', () => {
    const offenders = testFiles
      .filter(({ file }) => !(file in REACHES_THE_PROJECT_ANOTHER_WAY))
      .map(({ file, source }) => ({ file, named: componentsNamedWithoutAProjectImport(source, classes) }))
      .filter(({ named }) => named.length > 0)
      .map(({ file, named }) => `${file} names ${named.join(', ')} and imports nothing from the repository`);
    expect(
      offenders,
      'A test that names a framework component and imports nothing of ours executes none of it — '
        + "it proves something else under the component's name (#1017). Import what it tests, or, if it "
        + 'reaches the code another way (a child process, a source scan), list it with how.',
    ).toEqual([]);
  });

  test('every listed exception still names a component and still imports nothing of ours', () => {
    const stale = Object.keys(REACHES_THE_PROJECT_ANOTHER_WAY).filter((file) => {
      const entry = testFiles.find((candidate) => candidate.file === file);
      return entry === undefined || componentsNamedWithoutAProjectImport(entry.source, classes).length === 0;
    });
    expect(stale, 'These exceptions no longer apply; remove them.').toEqual([]);
  });

  test('the listed files are named by their own basename', () => {
    for (const file of Object.keys(REACHES_THE_PROJECT_ANOTHER_WAY)) expect(basename(file)).toMatch(/\.test\.ts$/);
  });
});
