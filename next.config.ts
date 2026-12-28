import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // Contains a compiled .node file, which Turbopack can't bundle.
  serverExternalPackages: ["ssh2"],
  // The bridge runs outside Next.js, so its files have to be named here.
  outputFileTracingIncludes: {
    "/api/auth/login": ["./bridge/**", "./node_modules/node-pty/**"],
  },
  typescript: {
    ignoreBuildErrors: true,
  },
  reactStrictMode: false,
  // Next.js adds 308 trailing-slash redirects by default which can interfere
  // with some API routes that match query strings — disable that behavior.
  skipTrailingSlashRedirect: true,
};

export default nextConfig;
