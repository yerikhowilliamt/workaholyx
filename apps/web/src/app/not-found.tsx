// Replaces the 404 page of Next.js, whose inline style has no nonce and breaks the policy.
export default function NotFound() {
  return (
    <main>
      <h1>Page not found</h1>
    </main>
  );
}
