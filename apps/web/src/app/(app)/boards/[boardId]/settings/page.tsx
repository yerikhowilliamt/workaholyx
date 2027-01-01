import type { Metadata } from 'next';
import { BoardSettings } from './board-settings';

export const metadata: Metadata = { title: 'Board settings · Workaholyx' };

export default function BoardSettingsPage() {
  return <BoardSettings />;
}
