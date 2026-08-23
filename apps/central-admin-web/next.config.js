/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Minimal production Docker image (see infrastructure/docker/Dockerfile.central-admin-web):
  // traces only the deps actually used and emits .next/standalone/server.js.
  // https://nextjs.org/docs/pages/api-reference/next-config-js/output
  output: 'standalone',
  transpilePackages: [
    '@pos/contracts',
    '@pos/entitlement-contracts',
    '@pos/api-client',
    '@pos/ui-web',
    '@pos/logging',
  ],
  eslint: {
    // `next build` runs its own bundled ESLint pass and, under this pnpm
    // workspace's strict node_modules isolation, fails to resolve
    // @typescript-eslint/eslint-plugin even though it's a real devDependency
    // here (adding it explicitly did not fix this — a pnpm/Next ESLint
    // resolution quirk, not a missing package). Linting is already a
    // separate, required CI job (.github/workflows/ci.yml) that runs
    // `pnpm lint` directly, so skip the redundant/broken in-build lint
    // rather than let it block every production build.
    ignoreDuringBuilds: true,
  },
};

module.exports = nextConfig;
