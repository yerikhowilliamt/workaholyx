/** The logo mark and the name (design.md 6.6). The mark is decorative: the text is the name. */
export function Wordmark() {
  return (
    <span className="flex items-center gap-2.5">
      <svg aria-hidden="true" viewBox="0 0 830 565" className="w-8 shrink-0 fill-primary">
        <path d="M0 0H67L268 425L235 496ZM230 0H297L416 252L534 0H601L450 323L564 565H439L468 503L416 394L367 499L398 565H269L383 323ZM762 0H830L598 494L564 423Z" />
      </svg>
      <span className="text-wordmark">Workaholyx</span>
    </span>
  );
}
