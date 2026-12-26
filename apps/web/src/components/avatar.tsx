/** The first letters of the first and the last word of a name. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/);
  const letters = (words.length > 1 ? [words[0], words.at(-1)] : words).map(
    // By code point, so that a character outside the basic plane is not cut in half.
    (word) => Array.from(word ?? '')[0] ?? '',
  );
  return letters.join('').toUpperCase();
}

/** Decorative: the control around it names itself, with these letters in the name (WCAG 2.5.3). */
export function Avatar({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-7 items-center justify-center rounded-full bg-avatar text-caption font-medium text-muted-foreground shadow-raised"
    >
      {initials(name)}
    </span>
  );
}
