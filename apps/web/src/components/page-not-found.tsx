import Link from 'next/link';

/** What every 404 page says. The page around it has the `<main>`, which the app layout gives. */
export function PageNotFound() {
  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <h1 className="text-display-md">Page not found</h1>
      <p className="text-body-lg text-muted-foreground">There is nothing at this address.</p>
      <Link href="/" className="inline-flex min-h-11 items-center text-body-lg underline">
        Go to the start page
      </Link>
    </div>
  );
}
