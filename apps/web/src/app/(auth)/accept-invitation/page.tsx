import type { Metadata } from 'next';
import { AcceptInvitation } from './accept-invitation';

export const metadata: Metadata = { title: 'Accept your invitation · Workaholyx' };

export default function AcceptInvitationPage() {
  return <AcceptInvitation />;
}
