/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // transpile workspace packages
  transpilePackages: ['@pos/contracts', '@pos/api-client', '@pos/ui-web', '@pos/logging'],

  // env vars exposed to the browser (NEXT_PUBLIC_*)
  publicRuntimeConfig: {},

  // custom webpack config if needed
  webpack: (config) => {
    return config;
  },
};

module.exports = nextConfig;
