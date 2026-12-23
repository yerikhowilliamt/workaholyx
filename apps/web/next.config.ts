import type { NextConfig } from 'next';

// The browser reaches the API under /api on the page's own origin (ADR-0010). The API has no such
// prefix, so it is removed here. Not in proxy.ts: there Next.js holds every request body in memory
// and cuts it off at 10 MB without an error.
//
// Next.js writes the destination into the build: `next start` ignores a later API_PROXY_TARGET.
const apiTarget = process.env.API_PROXY_TARGET ?? 'http://127.0.0.1:3000';

const nextConfig: NextConfig = {
  // Otherwise `next dev` writes its own instructions for AI agents into this folder.
  agentRules: false,
  experimental: { agentUpgrade: false },
  poweredByHeader: false,
  rewrites: () => Promise.resolve([{ source: '/api/:path*', destination: `${apiTarget}/:path*` }]),
};

export default nextConfig;
