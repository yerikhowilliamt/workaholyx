import type { Metadata } from 'next';
import { CreateBoard } from './create-board';

export const metadata: Metadata = { title: 'New board · Workaholyx' };

// The heading is the workspace layout's, which knows the workspace's name.
export default function NewBoardPage() {
  return <CreateBoard />;
}
