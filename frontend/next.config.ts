import type { NextConfig } from 'next';

const config: NextConfig = {
  // Emit a self-contained server (server.js plus only the files it needs),
  // which keeps the runtime image small.
  output: 'standalone',
  // Trace dependencies from this package, not from whatever parent directory
  // happens to contain another lockfile, so the output layout is always the same.
  outputFileTracingRoot: __dirname,
};

export default config;
