// The actions of a board in one place (design.md 6.6): floating above the bottom of the screen, and
// on a low screen at the right of the board's header, where it is written in the page.
import { cn } from '../../lib/cn';
import { Search } from './search';

export function Dock({
  linkOf,
  beside,
}: {
  linkOf: (id: string) => { readonly href: string; readonly open: () => void };
  /** Whether a card is open: from 1280px its panel stands beside the board (design.md 4.4). */
  beside: boolean;
}) {
  return (
    <div
      role="group"
      aria-label="Board actions"
      data-dock
      className={cn(
        'fixed inset-x-0 bottom-dock-gap z-40 mx-auto flex w-fit gap-1 rounded-full bg-popover/90 px-3 py-1.5 shadow-elevation-3 backdrop-blur-dock short:static short:mx-0 short:shrink-0 short:bg-transparent short:p-0 short:shadow-none short:backdrop-blur-none',
        // In the middle of the board that stays visible.
        beside && 'xl:right-panel-room',
      )}
    >
      <Search linkOf={linkOf} />
    </div>
  );
}
