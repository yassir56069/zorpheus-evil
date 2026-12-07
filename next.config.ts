import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: [
    '@libsql/client',
    'libsql',
    'discord.js',
    '@discordjs/ws',
    'zlib-sync',
    'utf-8-validate',
    'bufferutil',
    'canvas',
    'sharp',
  ],
  cacheComponents: true,
  partialPrefetching: true,
};

export default nextConfig;
