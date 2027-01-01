import type { CardPriority } from '@workaholyx/contracts';

const PRIORITIES = {
  HIGH: { filled: 3, color: 'text-foreground', label: 'Priority: High' },
  NORMAL: { filled: 2, color: 'text-muted-foreground', label: 'Priority: Normal' },
  LOW: { filled: 1, color: 'text-tertiary', label: 'Priority: Low' },
} as const;

/** Three rising bars; the word shows on hover and is the name of the image (design.md §5.4). */
export function PriorityGlyph({ priority }: { priority: CardPriority }) {
  const { filled, color, label } = PRIORITIES[priority];
  return (
    <svg role="img" aria-label={label} viewBox="0 0 12 12" width={12} height={12} className={color}>
      <title>{label}</title>
      {[5, 8, 12].map((height, bar) => (
        <rect
          key={height}
          x={bar * 4.5}
          y={12 - height}
          width={3}
          height={height}
          rx={1}
          className={bar < filled ? 'fill-current' : 'fill-border-strong'}
        />
      ))}
    </svg>
  );
}
