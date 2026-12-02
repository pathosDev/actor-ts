/**
 * The docs reminder (#420): when `src/` changed and no docs page did, say so —
 * and never fail.
 *
 * `docs-reminder.yml` runs `scripts/docs-reminder.mjs` on every push to
 * `develop` and every pull request that touches `src/` or the docs.  The
 * classification is the part with judgement in it, so it is what these cases
 * pin; the driver is three lines of git and a file append.  The last describe
 * runs the script against a throwaway repository, because "never fails" is a
 * property of the process exit, not of a function.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { annotations, classify, parseArguments, renderSummary } from '../../../scripts/docs-reminder.mjs';

const SCRIPT = resolve(import.meta.dir, '../../../scripts/docs-reminder.mjs');

describe('classify', () => {
  test('src/ without a docs page is the reminder', () => {
    const result = classify(['src/http/Route.ts', 'tests/unit/http/Route.test.ts', 'CHANGELOG.md']);

    expect(result.sourceFiles).toEqual(['src/http/Route.ts']);
    expect(result.remindDocs).toBe(true);
    expect(result.remindGerman).toBe(false);
  });

  test('src/ with both languages of the docs is nothing to remind', () => {
    const result = classify([
      'src/http/Route.ts',
      'docs/src/content/docs/http/routing.mdx',
      'docs/src/content/docs/de/http/routing.mdx',
    ]);

    expect(result).toEqual({
      sourceFiles: ['src/http/Route.ts'],
      englishDocs: 1,
      germanDocs: 1,
      remindDocs: false,
      remindGerman: false,
    });
  });

  test('the generated UI bundle is not hand-written source', () => {
    expect(classify(['src/devtools/generated/UiAssets.ts']).remindDocs).toBe(false);
  });

  test('tests, scripts and the docs tooling are not docs pages and not source', () => {
    const result = classify(['tests/unit/a.test.ts', 'scripts/x.mjs', 'docs/package.json', 'docs/astro.config.mjs']);

    expect(result).toEqual({ sourceFiles: [], englishDocs: 0, germanDocs: 0, remindDocs: false, remindGerman: false });
  });

  test('one language only is the second reminder, in either direction', () => {
    expect(classify(['docs/src/content/docs/http/routing.mdx']).remindGerman).toBe(true);
    expect(classify(['docs/src/content/docs/de/http/routing.mdx']).remindGerman).toBe(true);
  });

  test('a German page alone still counts as a docs change for the src/ reminder', () => {
    expect(classify(['src/a.ts', 'docs/src/content/docs/de/a.mdx']).remindDocs).toBe(false);
  });
});

describe('what the run shows', () => {
  test('one warning per hint that applies, and none when nothing does', () => {
    const both = annotations(classify(['src/a.ts', 'src/b.ts']));
    expect(both).toHaveLength(1);
    expect(both[0]).toStartWith('::warning title=Docs reminder::2 file(s) under src/ changed');

    expect(annotations(classify(['docs/src/content/docs/a.mdx']))).toEqual([
      expect.stringContaining('English docs pages changed and no German page did') as unknown as string,
    ]);
    expect(annotations(classify(['src/a.ts', 'docs/src/content/docs/a.mdx', 'docs/src/content/docs/de/a.mdx']))).toEqual([]);
  });

  test('a warning carries no line break, which would end the annotation early', () => {
    for (const line of annotations(classify(['src/a.ts', 'docs/src/content/docs/de/x.mdx']))) {
      expect(line).not.toContain('\n');
    }
  });

  test('the summary lists the source files it means, and caps a long list', () => {
    const paths = Array.from({ length: 60 }, (_unused, index) => `src/m${index}.ts`);
    const summary = renderSummary(classify(paths), { from: 'aaa', to: 'bbb' });

    expect(summary).toContain('Compared `aaa` → `bbb`');
    expect(summary).toContain('- `src/m0.ts`');
    expect(summary).toContain('- `src/m49.ts`');
    expect(summary).not.toContain('- `src/m50.ts`');
    expect(summary).toContain('… and 10 more');
    expect(summary).toContain('never fails a run');
  });

  test('a change with nothing to remind says so rather than staying silent', () => {
    expect(renderSummary(classify(['README.md']), { from: 'a', to: 'b' })).toContain(
      'No hand-written file under `src/` changed.',
    );
  });

  test('arguments are read as --name=value', () => {
    expect(parseArguments(['--from=abc', '--to=def', 'stray', '--summary=/x/y=z'])).toEqual({
      from: 'abc',
      to: 'def',
      summary: '/x/y=z',
    });
  });
});

describe('the script never fails a run', () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function git(cwd: string, ...args: string[]): string {
    const run = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
    return run.stdout.trim();
  }

  function commit(cwd: string, files: Record<string, string>, message: string): string {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), content);
    }
    git(cwd, 'add', '-A');
    git(
      cwd,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-q',
      '-m',
      message,
    );
    return git(cwd, 'rev-parse', 'HEAD');
  }

  function repository(): string {
    const directory = mkdtempSync(join(tmpdir(), 'docs-reminder-'));
    directories.push(directory);
    git(directory, 'init', '-q');
    return directory;
  }

  function run(cwd: string, ...args: string[]) {
    return spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });
  }

  test('a src/ change without docs warns, writes the summary, and exits 0', () => {
    const directory = repository();
    const from = commit(directory, { 'README.md': 'x' }, 'one');
    const to = commit(directory, { 'src/a.ts': 'export {}' }, 'two');
    const summary = join(directory, 'summary.md');

    const result = run(directory, `--from=${from}`, `--to=${to}`, `--summary=${summary}`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('::warning title=Docs reminder::1 file(s) under src/ changed');
    expect(readFileSync(summary, 'utf8')).toContain('- `src/a.ts`');
  });

  test('a commit the checkout does not have is a notice, still exit 0', () => {
    const directory = repository();
    const to = commit(directory, { 'src/a.ts': 'export {}' }, 'one');

    const result = run(directory, `--from=${'1'.repeat(40)}`, `--to=${to}`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('::notice title=Docs reminder::could not diff');
  });

  test('a new branch — an all-zero before — is a notice, still exit 0', () => {
    const directory = repository();
    const to = commit(directory, { 'src/a.ts': 'export {}' }, 'one');

    const result = run(directory, `--from=${'0'.repeat(40)}`, `--to=${to}`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('::notice title=Docs reminder::no earlier commit');
  });
});
