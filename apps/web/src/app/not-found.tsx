// Replaces the 404 page of Next.js, whose inline style has no nonce and breaks the policy.
import { PageNotFound } from '../components/page-not-found';

export default function NotFound() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center px-gutter">
      <PageNotFound />
    </main>
  );
}
