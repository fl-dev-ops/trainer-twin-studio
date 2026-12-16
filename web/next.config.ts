import type { NextConfig } from "next";
import { withWorkflow } from "workflow/next";

import "./env"; // Fail fast at build/dev startup if required env keys are missing

import path from "path";

const baseDomain = process.env.NEXT_PUBLIC_BASE_DOMAIN ?? "trainertwin.localhost";

const nextConfig: NextConfig = {
  // The browser tests' dev server (e2e/) builds into its own folder, so it runs next to the normal one.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // Links and router calls are checked against the app's routes; dash/auth URLs go through lib/routes.ts (the proxy
  // serves app/dash at dash.<base>/ and app/auth at auth.<base>/, so their folder paths carry a prefix the URL doesn't).
  typedRoutes: true,
  // Allow dev assets (HMR etc.) on the local domain's subdomains (portless *.trainertwin.localhost by default)
  allowedDevOrigins: [baseDomain, `*.${baseDomain}`],
  experimental: {
    // Security-only upgrade reminders and the default policy for `next upgrade --agent`.
    agentUpgrade: "security",
    // Pages render in the browser and load their data through /api/trpc (lib/api.ts), so a page's router payload holds
    // no data: reuse it for 5 minutes and repeat navigations make no server request. useRefresh() clears it on a change.
    staleTimes: { dynamic: 300 },
    // The browser tests' server (e2e/env.ts) restarted on an old on-disk cache serves stale client bundles, and every
    // page then reloads forever ("HMR hash mismatch"): it compiles fresh each start instead.
    turbopackFileSystemCacheForDev: process.env.NEXT_DIST_DIR !== ".next-e2e",
  },
  // native/wasm binaries must not be bundled into ESM chunks
  serverExternalPackages: [
    "@firecrawl/anydoc",
    "@aws-sdk/client-s3",
    "@aws-sdk/s3-request-presigner",
    "chromadb",
    "@chroma-core/default-embed",
    "@chroma-core/ai-embeddings-common",
    "@embedpdf/pdfium",
  ],
  webpack: (config) => {
    config.resolve.alias = {
      ...config.resolve.alias,
      "@shared": path.resolve(__dirname, "../shared"),
      "@daily-co/daily-js": path.resolve(__dirname, "lib/daily-stub.ts"),
    };
    return config;
  },
  turbopack: {
    root: path.resolve(__dirname, ".."),
    resolveAlias: {
      "@shared": path.resolve(__dirname, "../shared"),
      // Pipecat's transport imports Daily only for a media manager our calls don't use (lib/daily-stub.ts).
      "@daily-co/daily-js": path.resolve(__dirname, "lib/daily-stub.ts"),
    },
  },
};

// Workflow SDK: compiles "use workflow" / "use step" (twin session reports) and serves /.well-known/workflow/*.
export default withWorkflow(nextConfig);
