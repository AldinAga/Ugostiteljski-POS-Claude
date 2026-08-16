/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  transpilePackages: ['@pos/contracts', '@pos/entitlement-contracts', '@pos/api-client', '@pos/ui-web', '@pos/logging'],
};

module.exports = nextConfig;
