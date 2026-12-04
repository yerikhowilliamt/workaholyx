import type { BoardCard, CardPriority } from './models/boards.js';

/** The fields of a summary card the personal sort reads. */
export type PersonalSortCard = Pick<BoardCard, 'id' | 'priority' | 'dueAt' | 'createdAt'>;

const PRIORITY_RANK: Record<CardPriority, number> = { HIGH: 0, NORMAL: 1, LOW: 2 };

/**
 * The personal sort of a column (FR-39, System Design §6.2): priority High, Normal, Low; due time
 * ascending with no due time last; then creation time; then card ID, so two different cards never
 * compare equal. A comparator for `Array.prototype.toSorted`; it never changes the shared order,
 * which the server keeps in `columnPosition`.
 */
export function comparePersonalSort(a: PersonalSortCard, b: PersonalSortCard): number {
  const byPriority = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  if (byPriority !== 0) return byPriority;
  if (a.dueAt !== b.dueAt) {
    if (a.dueAt === null) return 1;
    if (b.dueAt === null) return -1;
    return Date.parse(a.dueAt) - Date.parse(b.dueAt);
  }
  if (a.createdAt !== b.createdAt) return Date.parse(a.createdAt) - Date.parse(b.createdAt);
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
