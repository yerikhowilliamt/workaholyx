import type { BoardColumn } from '@workaholyx/contracts';
import { Button } from '../ui/button';

/** Chooses the one column a phone shows (design.md §4.4, §6.6). */
export function ColumnSwitcher({
  columns,
  current,
  onChoose,
}: {
  columns: readonly BoardColumn[];
  current: BoardColumn['status'] | undefined;
  onChoose: (status: BoardColumn['status']) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Column"
      className="-mx-gutter flex gap-1 overflow-x-auto px-gutter py-1 md:hidden"
    >
      {columns.map(({ status, label, cards }) => (
        <Button
          key={status}
          variant="ghost"
          aria-pressed={status === current}
          className="aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-elevation-0"
          onClick={() => {
            onChoose(status);
          }}
        >
          {label} <span className="text-tertiary tabular-nums">{cards.length}</span>
        </Button>
      ))}
    </div>
  );
}
