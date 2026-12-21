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
  // Sent with every response.
  //  - No other site may put the app in a frame: one-tap administrator buttons (issue a sticker,
  //    approve a form, cancel a session) are worth protecting from clickjacking.
  //  - The policy is the part of a Content-Security-Policy that cannot break the app's own scripts;
  //    a script policy would need a nonce on every inline script Next writes.
  //  - The shop's link is its credential and sits in the address, so pages under /tech never send
  //    their address on as a referrer.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
      { source: "/tech/:path*", headers: [{ key: "Referrer-Policy", value: "no-referrer" }] },
    ];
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
