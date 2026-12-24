// Replaces the 404 page of Next.js, whose inline style has no nonce and breaks the policy.
import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 px-gutter text-center">
      <h1 className="text-display-md">Page not found</h1>
      <p className="text-body-lg text-muted-foreground">There is nothing at this address.</p>
      <Link href="/" className="inline-flex min-h-11 items-center text-body-lg underline">
        Go to the start page
      </Link>
    </main>
  );
}
