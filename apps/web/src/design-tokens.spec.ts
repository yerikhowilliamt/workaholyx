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
const inline = declarations('@theme inline');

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

  it('match the elevation levels', () => {
    const table = rows('| Level |', '### 4.4');
    expect(table).toHaveLength(5);
    for (const [name = '', composition = ''] of table) {
      const [token = ''] = quoted(name);
      const parts = quoted(composition).map((part) => `var(--${part})`);
      expect([token, inline.get(`--shadow-${token}`)]).toEqual([token, parts.join(',')]);
    }
  });

  it('match the page gutter', () => {
    const [, step = '', fluid = ''] =
      /page gutter `(\d+)` on phone and `([^`]+)` from 768px/.exec(DESIGN) ?? [];
    expect(dark.get('--gutter')).toBe(`${String(Number(step) * 4)}px`);
    expect(declarations('@media (min-width: 48rem)').get('--gutter')).toBe(plain(fluid));
  });

  it('step the two largest sizes down on a phone', () => {
    const phone = declarations('@media (width < 48rem)');
    for (const [from, to] of [
      ['display-xl', 'display-lg'],
      ['display-lg', 'display-md'],
    ] as const) {
      for (const part of ['', '--line-height']) {
        const key = `--text-${from}${part}`;
        expect([key, phone.get(key)]).toEqual([key, theme.get(`--text-${to}${part}`)]);
      }
    }
  });

  it("give shadcn's names the tokens of section 8.1", () => {
    const table = rows('### 8.1', '### 8.2');
    expect(table).toHaveLength(12);
    for (const [names = '', tokens = ''] of table) {
      for (const [index, name] of quoted(names).entries()) {
        const token = quoted(tokens)[index] ?? '';
        // The accent is stored under these two names; the colour tables compare its values.
        if (`--${RENAMED[token] ?? ''}` === name) continue;
        const wanted =
          name === '--radius'
            ? `${String(parseFloat(theme.get(`--${token}`) ?? '') / 16)}rem`
            : `var(${variable(token)})`;
        expect([name, dark.get(name)]).toEqual([name, wanted]);
      }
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
  const named =
    source.match(
      /\b(?:color|background|backgroundColor|borderColor|fill|stroke)\s*[:=]\s*\{?\s*['"](?!(?:none|currentColor|transparent|inherit)['"])[a-zA-Z]+['"]/g,
    ) ?? [];
  // A bracket or a CSS variable after a utility's dash or in its modifier, also negative. A colon
  // after it makes it a variant.
  const arbitrary =
    source.match(
      /(?<![\w-])-?[a-z][a-z0-9/-]*[-/](?:\[[^\]\s]*\]|\((?:[\w-]+:)?--[\w-]+\))(?:\/[\w.[\]-]+)?(?![:\w/\]-])/g,
    ) ?? [];
  // After a colon: behind a variant.
  const properties = source.match(/(?<=[\s'"`:!])\[[\w-]+:[^\]\s]+\](?!:)/g) ?? [];
  const offScale = [
    ...source.matchAll(/(?<![\w-])-?(?:p|m)[xytrblse]?-(\d+(?:\.\d+)?)(?![\w./-])/g),
    ...source.matchAll(/(?<![\w-])(?:gap|space)(?:-[xy])?-(\d+(?:\.\d+)?)(?![\w./-])/g),
    ...source.matchAll(
      /(?<![\w-])-?(?:(?:min|max)-)?(?:w|h|size|basis|top|right|bottom|left|start|end|inset(?:-[xy])?|translate-[xy])-(\d+(?:\.\d+)?)(?![\w./-])/g,
    ),
  ]
    .filter(([, step = '']) => !SPACING.includes(step))
    .map(([whole]) => whole);
  return [...colours, ...named, ...arbitrary, ...properties, ...offScale];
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

  it('would notice every other way to write one', () => {
    for (const raw of [
      '-mt-[13px]',
      'text-[13px]/[18px]',
      'p-(--gutter)',
      '[mask-type:luminance]',
      'bg-foreground/[0.07]',
      'text-body/[18px]',
      'bg-foreground/(--alpha)',
      'text-(length:--x)',
      'md:[mask-type:luminance]',
      'hover:[color:red]',
      '![color:red]',
      'h-13',
      'size-13',
      '-top-13',
      'ps-13',
      'pe-13',
      'ms-13',
      '-me-13',
      'basis-13',
      'start-13',
      'end-13',
      'max-w-120',
      'style={{ color: "red" }}',
      'fill="red"',
    ]) {
      expect([raw, findings(`"${raw}"`).length > 0]).toEqual([raw, true]);
    }
    for (const fine of [
      'group-data-[side=top]/menu:pb-1',
      '[&:hover]:pb-1',
      'bg-foreground/4',
      'col-start-13',
      'max-w-3xl',
      'top-1/2',
      'fill="none"',
      'w-dialog',
    ]) {
      expect([fine, findings(`"${fine}"`)]).toEqual([fine, []]);
    }
  });

  it('keeps a text size beside a text colour', () => {
    const sizes = [...theme.keys()].flatMap(
      (key) => /^--text-([a-z]+(?:-[a-z]+)*)$/.exec(key)?.[1] ?? [],
    );
    expect(sizes).toHaveLength(13);
    for (const size of sizes) {
      expect(cn(`text-${size}`, 'text-foreground')).toBe(`text-${size} text-foreground`);
      expect(cn('text-body', `text-${size}`)).toBe(`text-${size}`);
    }
  });

  it('merges the radii, shadows and named sizes of the theme', () => {
    const names = (tokens: Map<string, string>, prefix: string) =>
      [...tokens.keys()].filter((key) => key.startsWith(prefix)).map((k) => k.slice(prefix.length));
    for (const radius of names(theme, '--radius-')) {
      expect(cn('rounded-full', `rounded-${radius}`)).toBe(`rounded-${radius}`);
    }
    for (const shadow of names(inline, '--shadow-')) {
      expect(cn('shadow-raised', `shadow-${shadow}`)).toBe(`shadow-${shadow}`);
      expect(cn(`shadow-${shadow}`, 'shadow-raised')).toBe('shadow-raised');
    }
    for (const size of [...names(theme, '--spacing-'), ...names(inline, '--spacing-')]) {
      expect(cn('h-full', `h-${size}`)).toBe(`h-${size}`);
    }
  });
});
