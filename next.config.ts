import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  // Database drivers and web-push load native/WASM assets from their own package
  // folders, so they must stay external to the server bundle.
  serverExternalPackages: ["@electric-sql/pglite", "pg", "web-push"],
  experimental: {
    serverActions: {
      // Signatures, incident sketches and paper tech-form photos are posted through Server Actions.
      // Vercel refuses any request body over 4.5 MB before the app sees it, so this matches that
      // limit rather than promising more; the forms keep what they send under it (src/lib/uploads.ts).
      bodySizeLimit: "4.5mb",
    },
  },
  turbopack: {
    // Pin the workspace root to this folder (there is another lockfile higher up the tree).
    root: process.cwd(),
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
