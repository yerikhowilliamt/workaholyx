import { cn } from '../lib/cn';

/** The first letters of the first and the last word of a name. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/);
  const letters = (words.length > 1 ? [words[0], words.at(-1)] : words).map(
    // By code point, so that a character outside the basic plane is not cut in half.
    (word) => Array.from(word ?? '')[0] ?? '',
  );
  return letters.join('').toUpperCase();
}

/**
 * Decorative: what is around it names the person. A control names itself with these letters in the
 * name (WCAG 2.5.3). `small` is the avatar of a card, ringed so that two can overlap.
 */
export function Avatar({ name, small = false }: { name: string; small?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex items-center justify-center rounded-full bg-avatar text-muted-foreground shadow-raised',
        // An outline one pixel out: a ring would be drawn over the avatar's own hairline.
        small
          ? 'size-avatar-sm text-overline outline-2 outline-offset-1 outline-card'
          : 'size-7 text-caption font-medium',
      )}
    >
      {initials(name)}
    </span>
  );
}
