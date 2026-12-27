import { notFound } from 'next/navigation';
import { connection } from 'next/server';
import { Showcase } from './showcase';

/**
 * The base components and their states, to look at and to test. It exists only where the server is
 * started with WEB_DESIGN_PAGE=1, so a release never shows it. `?fail=1` makes it fail while rendering,
 * which the browser tests use to reach the app's error page.
 */
export default async function DesignSystemPage({
  searchParams,
}: {
  searchParams: Promise<{ fail?: string }>;
}) {
  // Reads the variable when the request arrives, not when the app is built.
  await connection();
  if (process.env.WEB_DESIGN_PAGE !== '1') notFound();
  return <Showcase fail={(await searchParams).fail === '1'} />;
}
