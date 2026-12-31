import type { NextConfig } from 'next';

const config: NextConfig = {
  transpilePackages: ['@arpedia/convert', '@arpedia/core', '@arpedia/reader', '@arpedia/ui'],
  poweredByHeader: false,
  // A book edited in review (flow 12 rule 35a) can hold more than the usual 1 MB of rewritten text.
  experimental: { serverActions: { bodySizeLimit: '4mb' } },
};

export default config;
