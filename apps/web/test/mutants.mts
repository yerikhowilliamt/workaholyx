// Proves that the tests of a change guard its rules: breaks one rule at a time and expects the test
// named for it to fail. Run it with the Compose services up and no other browser test run:
//
//   node apps/web/test/mutants.mts <list.mjs> [<base commit>]
//
//   export default [
//     {
//       rule: 'A refused command pulls nobody back',
//       file: 'apps/web/src/components/member-list.tsx',
//       find: ' && isLeftAt(problem.row)',
//       replace: '',
//       spec: 'apps/web/test/browser/organization-members.browser.ts',
//       test: 'leaves the focus where the person has gone since',
//       browser: 'firefox', // for what only Firefox shows; otherwise Chromium
//     },
//   ];
//
// With a base commit it also names every condition changed since then that no entry touches: a rule
// nobody wrote down. Those are for a person to judge and do not fail the run.
//
// It works on a copy outside the repository, so whatever ends it, no source file stays broken.
import { spawnSync } from 'node:child_process';
import { constants, copyFileSync, cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

interface Mutant {
  readonly rule: string;
  readonly file: string;
  readonly find: string;
  readonly replace: string;
  readonly spec: string;
  readonly test: string;
  readonly browser?: 'chromium' | 'firefox';
}

/** What Playwright and Jest say about one test, as far as it is read here. */
interface Report {
  readonly suites?: readonly Suite[];
  readonly testResults?: readonly {
    readonly name: string;
    readonly assertionResults: readonly {
      readonly title: string;
      readonly status: string;
      readonly failureMessages: readonly string[];
    }[];
  }[];
}
interface Suite {
  readonly suites?: readonly Suite[];
  readonly specs: readonly {
    readonly file: string;
    readonly title: string;
    readonly tests: readonly {
      readonly results: readonly {
        readonly status: string;
        readonly error?: { message?: string };
      }[];
    }[];
  }[];
}

const ROOT = path.resolve(import.meta.dirname, '../../..');
// shortcut: one folder for every run, so a second run at the same time removes the first one's copy;
// a folder per run when two have to run at once.
const COPY = path.join(tmpdir(), 'workaholyx-mutants');
// The copy gets the example's values: no secret leaves the repository.
const LEFT_OUT = new Set(['.git', '.env', '.next', 'test-results']);

/** Runs the tests of `mutants`, which share a package and a browser: what happened to each. */
function run(mutants: readonly Mutant[]): (mutant: Mutant) => string {
  const spec = mutants[0]?.spec ?? '';
  const browser = mutants[0]?.browser ?? 'chromium';
  const files = [...new Set(mutants.map((mutant) => path.basename(mutant.spec)))];
  const titles = mutants.map(({ test }) => test.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&')).join('|');
  const args = spec.endsWith('.browser.ts')
    ? ['playwright', 'test', ...files, `--project=${browser}`, '--reporter=json', '-g', titles]
    : ['jest', ...files, '--json', '-t', titles];
  const { stdout } = spawnSync('pnpm', ['exec', ...args], {
    cwd: path.join(COPY, ...spec.split('/').slice(0, 2)),
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const results = resultsOf(stdout);
  return (mutant) => {
    const own = results.filter(
      ({ file, title }) =>
        path.basename(file) === path.basename(mutant.spec) && title === mutant.test,
    );
    if (own.length === 0) return 'no result: the build broke, or no such test';
    const { status, why } = own.find((result) => result.status !== 'passed') ?? {
      status: 'passed',
      why: '',
    };
    return `${status} ${stripVTControlCharacters(why).split('\n')[0] ?? ''}`.trim();
  };
}

interface Result {
  readonly file: string;
  readonly title: string;
  readonly status: string;
  readonly why: string;
}

function resultsOf(stdout: string): Result[] {
  const json = stdout.slice(stdout.indexOf('{'));
  if (json === '') return [];
  const report = JSON.parse(json) as Report;
  const ofSuite = ({ suites = [], specs }: Suite): Result[] => [
    ...suites.flatMap(ofSuite),
    ...specs.flatMap(({ file, title, tests }) =>
      tests.flatMap(({ results }) =>
        results.map(({ status, error }) => ({ file, title, status, why: error?.message ?? '' })),
      ),
    ),
  ];
  return [
    ...(report.suites ?? []).flatMap(ofSuite),
    ...(report.testResults ?? []).flatMap(({ name, assertionResults }) =>
      assertionResults.map(({ title, status, failureMessages }) => ({
        file: name,
        title,
        status,
        why: failureMessages[0] ?? '',
      })),
    ),
  ];
}

const git = (...args: string[]): string =>
  spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 }).stdout;

/** The changed lines of the web app that decide something and that no mutant changes. */
function conditionsWithoutMutant(mutants: readonly Mutant[], base: string): string[] {
  const sources = ['--', 'apps/web/src', ':!*.spec.ts'];
  const files = [
    ...git('diff', '--name-only', '-z', '--diff-filter=d', base, ...sources).split('\0'),
    ...git('ls-files', '-o', '--exclude-standard', '-z', ...sources).split('\0'),
  ].filter((file) => /\.tsx?$/.test(file));
  return files.flatMap((file) => {
    const old = new Set(git('show', `${base}:${file}`).split('\n'));
    let rest = readFileSync(path.join(ROOT, file), 'utf8');
    // Marked before the lines are split, because one change can go over several of them.
    for (const { find } of mutants.filter((mutant) => mutant.file === file)) {
      rest = rest.replace(find, () => find.replace(/^/gm, '\0'));
    }
    return rest.split('\n').flatMap((line, index) => {
      const decides = /\bif \(|&&|\|\||[=!]==|[<>]=| \? |^\s+\? /.test(line);
      const isOpen = decides && !old.has(line) && !/\0|^\s*(\/\/|\/?\*)/.test(line);
      return isOpen ? [`${file}:${String(index + 1)} ${line.trim()}`] : [];
    });
  });
}

const list = path.resolve(process.argv[2] ?? '');
const { default: mutants } = (await import(pathToFileURL(list).href)) as { default: Mutant[] };
const [, , , base] = process.argv;
// git answers a commit it does not know with no output, which would read as "nothing changed".
if (base !== undefined && git('rev-parse', '--verify', '--quiet', `${base}^{commit}`) === '') {
  throw new Error(`no such commit: ${base}`);
}

rmSync(COPY, { recursive: true, force: true });
cpSync(ROOT, COPY, {
  recursive: true,
  verbatimSymlinks: true,
  mode: constants.COPYFILE_FICLONE,
  filter: (source) => !LEFT_OUT.has(path.basename(source)),
});
copyFileSync(path.join(COPY, '.env.example'), path.join(COPY, '.env'));

// Once, all together: each run of the browser tests builds the application.
const groups = Map.groupBy(mutants, ({ spec, browser }) =>
  [...spec.split('/').slice(0, 2), spec.endsWith('.browser.ts'), browser].join(),
);
const before = new Map(
  [...groups.values()].flatMap((group) => {
    const outcome = run(group);
    return group.map((mutant) => [mutant, outcome(mutant)] as const);
  }),
);

let proven = 0;
for (const mutant of mutants) {
  const file = path.join(COPY, mutant.file);
  const source = readFileSync(file, 'utf8');
  const places = source.split(mutant.find).length - 1;
  let result = `without the change: ${before.get(mutant) ?? ''}`;
  if (places !== 1) result = `\`find\` is in the file ${String(places)} times`;
  else if (before.get(mutant) === 'passed') {
    writeFileSync(
      file,
      source.replace(mutant.find, () => mutant.replace),
    );
    result = run([mutant])(mutant);
    writeFileSync(file, source);
  }
  // A failed expectation, not any failure: code that only crashes says nothing about the rule.
  const isProven = result.startsWith('failed') && result.includes('expect(');
  if (isProven) proven += 1;
  console.log(`${isProven ? 'proven' : 'NOT PROVEN'}: ${mutant.rule}\n    ${result}`);
}
rmSync(COPY, { recursive: true, force: true });
console.log(`${String(proven)} of ${String(mutants.length)} rules proven`);
if (base !== undefined) {
  const open = conditionsWithoutMutant(mutants, base);
  console.log(
    [`${String(open.length)} changed conditions without a mutant`, ...open].join('\n    '),
  );
}
process.exitCode = proven > 0 && proven === mutants.length ? 0 : 1;
