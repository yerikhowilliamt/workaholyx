import type { NextConfig } from 'next';

// The browser reaches the API under /api on the page's own origin (ADR-0010). The API has no such
// prefix, so it is removed here. Next.js holds each request body in memory and passes on at most
// 10 MiB of it, without an error; the largest file the API accepts is 10,000,000 bytes.
//
// Next.js writes the destination into the build: `next start` ignores a later API_PROXY_TARGET.
const apiTarget = process.env.API_PROXY_TARGET ?? 'http://127.0.0.1:3000';

const nextConfig: NextConfig = {
  // Otherwise `next dev` writes its own instructions for AI agents into this folder.
  agentRules: false,
  experimental: { agentUpgrade: false },
  poweredByHeader: false,
  // Turns off /_next/image, which no page uses: it makes this server itself request any path of the
  // site, /api included, so a caller could reach API paths that the reverse proxy refuses.
  images: { unoptimized: true },
  rewrites: () => Promise.resolve([{ source: '/api/:path*', destination: `${apiTarget}/:path*` }]),
};

export default nextConfig;
