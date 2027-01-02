// What the layout of a board has read, for everything inside it. A file of its own, because the
// layout renders the card panel and the panel reads this.
'use client';

import type { BoardSummary, CurrentUser, StatusLabels } from '@workaholyx/contracts';
import { createContext, useContext } from 'react';

/** One snapshot of the board: its columns are all that the API sends, the cancelled cards too. */
interface Shown extends BoardSummary {
  readonly user: CurrentUser;
  /** An effective Workspace Owner. It decides what is offered; the API decides what is done. */
  readonly isWorkspaceOwner: boolean;
  /** The workspace's names of all six statuses, also of one without a column. */
  readonly labels: StatusLabels;
  /** The server's time, the same moment for every card. */
  readonly now: Date;
}

export const ShownContext = createContext<Shown | null>(null);

/**
 * The board of the address and the person, for everything inside the board's layout. Nothing else
 * there reads `GET /boards/:id`: two reads could show two states of one board.
 */
export function useBoard(): Shown {
  const shown = useContext(ShownContext);
  if (shown === null) throw new Error('useBoard() is for the pages of a board.');
  return shown;
}
