// The tokens of globals.css against the tables of docs/design.md, and the rule that code outside
// globals.css uses token names only.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { cn } from './lib/cn';

const DESIGN = readFileSync(path.resolve(__dirname, '../../../docs/design.md'), 'utf8');
const CSS = readFileSync(path.resolve(__dirname, 'app/globals.css'), 'utf8');

/** Case and layout aside, which the formatter changes. */
const plain = (value: string) => value.replace(/\s+/g, '').toLowerCase();

/** The declarations of the first block that starts with `opening`. */
function declarations(opening: string): Map<string, string> {
  const start = CSS.indexOf(`${opening} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const block = CSS.slice(start, CSS.indexOf('\n}', start)).replace(/\/\*[\s\S]*?\*\//g, '');
  return new Map(
    [...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name = '', value = '']) => [
      name,
      plain(value),
    ]),
  );
}

const dark = declarations(':root');
const light = new Map([...dark, ...declarations("[data-theme='light']")]);
const theme = declarations('@theme');

/** The cells of every table row between two headings whose first cell is a `token`. */
function rows(from: string, to: string): string[][] {
  const section = DESIGN.slice(DESIGN.indexOf(from), DESIGN.indexOf(to));
  return section
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
}

const quoted = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map(([, value = '']) => value);

// Section 8.1: the platinum accent carries shadcn's names.
const RENAMED: Record<string, string> = { accent: 'primary', 'on-accent': 'primary-foreground' };
const variable = (token: string) => `--${RENAMED[token] ?? token}`;

describe('the tokens', () => {
  it('match the colour tables of design.md in both themes', () => {
    const table = rows('## 2. Color Tokens', '### 2.4');
    expect(table).toHaveLength(17);
    for (const [name = '', inDark = '', inLight = ''] of table) {
      const [token = ''] = quoted(name);
      expect([token, dark.get(variable(token))]).toEqual([token, plain(quoted(inDark)[0] ?? '')]);
      expect([token, light.get(variable(token))]).toEqual([token, plain(quoted(inLight)[0] ?? '')]);
    }
  });

  it('match the state colours and their tints', () => {
    const table = rows('### 2.4', '### 2.5');
    expect(table).toHaveLength(5);
    for (const [name = '', inDark = '', inLight = ''] of table) {
      const [token = ''] = quoted(name);
      for (const [values, cell] of [
        [dark, inDark],
        [light, inLight],
      ] as const) {
        expect([token, values.get(`--${token}`), values.get(`--${token}-tint`)]).toEqual([
          token,
          ...quoted(cell).map(plain),
        ]);
      }
    }
  });

  it('match the depth tokens', () => {
    const table = rows('### 4.3', '| Level |');
    expect(table).toHaveLength(7);
    for (const [name = '', inDark = '', inLight = ''] of table) {
      const [token = ''] = quoted(name);
      const wanted = plain(quoted(inDark)[0] ?? '');
      expect([token, dark.get(`--${token}`)]).toEqual([token, wanted]);
      expect([token, light.get(`--${token}`)]).toEqual([
        token,
        inLight === 'same' ? wanted : plain(quoted(inLight)[0] ?? ''),
      ]);
    }
  });

  it('match the radii', () => {
    const table = rows('### 4.2', '### 4.3');
    expect(table).toHaveLength(7);
    for (const [name = '', value = ''] of table) {
      const [token = ''] = quoted(name);
      // radius-full is Tailwind's own rounded-full.
      if (token === 'radius-full') continue;
      expect([token, theme.get(`--${token}`)]).toEqual([token, value.split(' ')[0]]);
    }
  });

  it('match the type scales', () => {
    const table = rows('### 3.2', '## 4.');
    expect(table).toHaveLength(12);
    for (const [name = '', size = '', weight = '', tracking = ''] of table) {
      const [token = ''] = quoted(name);
      const [font = '', line = ''] = size.replace(/px/g, '').split('/').map(plain);
      const key = `--text-${token}`;
      expect([
        token,
        theme.get(key),
        theme.get(`${key}--line-height`),
        theme.get(`${key}--font-weight`),
        theme.get(`${key}--letter-spacing`),
      ]).toEqual([token, `${font}px`, `${line}px`, weight, plain(tracking.split(',')[0] ?? '')]);
    }
  });

  it('match the motion durations and curves', () => {
    const table = rows('### 6.9', '### 6.10');
    expect(table).toHaveLength(3);
    for (const [name = '', duration = '', easing = ''] of table) {
      const [token = ''] = quoted(name);
      const curve = token === 'motion-fast' ? '--ease-fast' : '--ease-settle';
      expect([token, dark.get(`--${token}`), dark.get(curve)]).toEqual([
        token,
        duration,
        plain(quoted(easing)[0] ?? ''),
      ]);
    }
  });
});

/** Every source file that may style something. globals.css is where the values live. */
function sources(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) return sources(file);
    return /\.(tsx?|css)$/.test(file) && !/\.spec\.ts$|globals\.css$/.test(file) ? [file] : [];
  });
}

// The spacing scale of section 4.1.
const SPACING = '0 0.5 1 1.5 2 2.5 3 3.5 4 4.5 5 6 7 8 9 10 11 12 16'.split(' ');

function findings(source: string): string[] {
  const colours = source.match(/#[0-9a-fA-F]{3,8}\b|\b(rgba?|hsla?|oklch)\(/g) ?? [];
  // A bracket after a utility's dash, unless a colon makes it a variant.
  const arbitrary = source.match(/(?<![\w-])[a-z][a-z0-9/-]*-\[[^\]\s]*\](?![:\w/-])/g) ?? [];
  const offScale = [
    ...source.matchAll(/(?<![\w-])-?(?:p|m)[xytrbl]?-(\d+(?:\.\d+)?)(?![\w./-])/g),
    ...source.matchAll(/(?<![\w-])(?:gap|space)(?:-[xy])?-(\d+(?:\.\d+)?)(?![\w./-])/g),
  ]
    .filter(([, step = '']) => !SPACING.includes(step))
    .map(([whole]) => whole);
  return [...colours, ...arbitrary, ...offScale];
}

describe('the code', () => {
  it('uses tokens only', () => {
    const files = sources(__dirname);
    expect(files.length).toBeGreaterThan(15);
    const wrong = files.flatMap((file) =>
      findings(readFileSync(file, 'utf8')).map((value) => `${path.basename(file)}: ${value}`),
    );
    expect(wrong).toEqual([]);
  });

  it('would notice a raw value', () => {
    const bad = 'className="p-[13px] bg-[#fff] w-[88dvh] gap-13 data-[state=open]:fade-in-0"';
    expect(findings(bad)).toEqual(['#fff', 'p-[13px]', 'bg-[#fff]', 'w-[88dvh]', 'gap-13']);
  });

  it('keeps a text size beside a text colour', () => {
    expect(cn('text-label', 'text-primary-foreground')).toBe('text-label text-primary-foreground');
    expect(cn('text-body', 'text-label')).toBe('text-label');
  });
});
