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
// With a base commit it also names the changed lines of the web app that decide something and have
// more conditions than mutants changing them. It knows such a line by its shape (if, &&, !x,
// disabled={…} and the like), so the list helps a person and is not the whole change.
//
// A rule is proven only by a failed expect(). In a browser test a crashed page fails one too and
// looks the same, so read where each one failed.
//
// It works on a copy outside the repository, so whatever ends it, no source file stays broken.
import { spawnSync } from 'node:child_process';
import { constants, cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  readonly errors?: readonly { readonly message?: string }[];
  readonly testResults?: readonly {
    readonly name: string;
    readonly message?: string;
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
        readonly error?: { message?: string; stack?: string };
      }[];
    }[];
  }[];
}

const ROOT = path.resolve(import.meta.dirname, '../../..');
// shortcut: one folder for every run, so a second run at the same time removes the first one's copy;
// a folder per run when two have to run at once.
const COPY = path.join(tmpdir(), 'workaholyx-mutants');
// No environment file is copied, because that is where secrets are; the copy gets the example's.
const LEFT_OUT = /^(\.git|\.next|test-results)$|\.env$|^\.env(?!\.example$)/;
// At the start of a line, so that source quoted in the message of a crash does not count.
const ASSERTION = /^(?:Error: )?expect(?:\.\w+)?\(.*$/m;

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
  const { results, reason } = reportOf(stdout);
  return (mutant) => {
    const own = results.filter(
      ({ file, title }) =>
        path.basename(file) === path.basename(mutant.spec) && title === mutant.test,
    );
    if (own.length === 0) return `no result: ${reason ?? 'the build broke, or no such test'}`;
    const { status, why } = own.find((result) => result.status !== 'passed') ?? {
      status: 'passed',
      why: '',
    };
    const text = stripVTControlCharacters(why);
    // A test can give its expect() a message, and that comes first then.
    const says = ASSERTION.exec(text)?.[0] ?? text.split('\n')[0];
    const at = /^\s+at .*?([\w.-]+:\d+):\d+\)?$/m.exec(text)?.[1];
    return [status, says, at && `(${at})`].filter(Boolean).join(' ');
  };
}

interface Result {
  readonly file: string;
  readonly title: string;
  readonly status: string;
  readonly why: string;
}

/** The tests of one run, and why there are none: a setup or a file that did not get to them. */
function reportOf(stdout: string): { results: Result[]; reason: string | undefined } {
  const json = stdout.slice(stdout.indexOf('{'));
  if (!json.startsWith('{')) return { results: [], reason: undefined };
  const report = JSON.parse(json) as Report;
  const ofSuite = ({ suites = [], specs }: Suite): Result[] => [
    ...suites.flatMap(ofSuite),
    ...specs.flatMap(({ file, title, tests }) =>
      tests.flatMap(({ results }) =>
        results.map(({ status, error }) => {
          return { file, title, status, why: error?.stack ?? error?.message ?? '' };
        }),
      ),
    ),
  ];
  const broken = (report.testResults ?? []).filter((file) => file.assertionResults.length === 0);
  const reason = [...(report.errors ?? []), ...broken]
    .flatMap(({ message = '' }) => stripVTControlCharacters(message).split('\n'))
    .find((line) => line.trim() !== '' && !line.includes('●'))
    ?.trim();
  const results = [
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
  return { results, reason };
}

const git = (...args: string[]): string =>
  spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 }).stdout;

// What makes a line decide something. Each head and each join of two operands is one condition; the
// rest only says that there is one. Prettier's spacing tells `a < b` from a tag and a generic type.
const HEADS = /\b(?:if|while|switch) \(|^\s*case |\s\?(?=\s|$)|disabled=\{/g;
const JOINS = /(?<=\S\s*)(?:&&(?!\s*(?:<|\($))|\|\||\?\?)(?=\s*\S)/g;
const DECIDES =
  /&&|\|\||\?\?|[=!]==?|[<>]=|[\w)\]'] [<>](?: |$)|(?<![\w)\]])!(?=[\w(!])|\.includes\(/;

/** The numbers of the lines that an entry really changes: not its context, not what follows it. */
function changedBy({ find, replace }: Mutant, source: string): number[] {
  const at = source.indexOf(find);
  if (at < 0) return [];
  const first = source.slice(0, at).split('\n').length;
  const kept = new Set(replace.split('\n'));
  return find
    .split('\n')
    .flatMap((part, index) => (part.trim() === '' || kept.has(part) ? [] : [first + index]));
}

/** The changed lines of the web app with more conditions than there are mutants changing them. */
function conditionsWithoutMutant(mutants: readonly Mutant[], base: string): string[] {
  const sources = ['--', 'apps/web/src', ':!*.spec.ts'];
  const added = git('ls-files', '-o', '--exclude-standard', '-z', ...sources).split('\0');
  const files = [
    ...git('diff', '--name-only', '-z', '--diff-filter=d', base, ...sources).split('\0'),
    ...added,
  ].filter((file) => /\.tsx?$/.test(file));
  return files.flatMap((file) => {
    const source = readFileSync(path.join(ROOT, file), 'utf8');
    // From git's hunks, so that a new line with the text of an old one still counts.
    const diff = ['diff', '--no-ext-diff', '--no-color', '-U0', base, '--', `:(literal)${file}`];
    const changed = new Set(
      [...git(...diff).matchAll(/^@@ \S+ \+(\d+)(?:,(\d+))? @@/gm)].flatMap(
        ([, start, count = '1']) =>
          Array.from({ length: Number(count) }, (_, index) => Number(start) + index),
      ),
    );
    const touched = mutants
      .filter((mutant) => mutant.file === file)
      .flatMap((mutant) => changedBy(mutant, source));
    return source.split('\n').flatMap((line, index) => {
      const number = index + 1;
      const isNew = added.includes(file) || changed.has(number);
      if (!isNew || /^\s*(\/\/|\{?\/?\*)/.test(line)) return [];
      const heads = line.match(HEADS)?.length ?? 0;
      if (heads === 0 && !DECIDES.test(line)) return [];
      const conditions = Math.max(1, heads) + (line.match(JOINS)?.length ?? 0);
      if (touched.filter((one) => one === number).length >= conditions) return [];
      return [`${file}:${String(number)} ${line.trim()}`];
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
  filter: (source) => !LEFT_OUT.test(path.basename(source)),
});
cpSync(path.join(COPY, '.env.example'), path.join(COPY, '.env'));

// Said before any test runs, so that one wrong path costs its own entry and not the whole run.
const runnable = mutants.filter((mutant) => {
  const gone = [mutant.file, mutant.spec].find((name) => !existsSync(path.join(COPY, name)));
  if (gone !== undefined) console.log(`NOT PROVEN: ${mutant.rule}\n    no such file: ${gone}`);
  return gone === undefined;
});

// Once, all together: each run of the browser tests builds the application.
const groups = Map.groupBy(runnable, ({ spec, browser }) =>
  [...spec.split('/').slice(0, 2), spec.endsWith('.browser.ts'), browser].join(),
);
const before = new Map(
  [...groups.values()].flatMap((group) => {
    const outcome = run(group);
    return group.map((mutant) => [mutant, outcome(mutant)] as const);
  }),
);

let proven = 0;
for (const mutant of runnable) {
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
  const isProven = result.startsWith('failed ') && ASSERTION.test(result.slice('failed '.length));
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
