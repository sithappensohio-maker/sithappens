// Sit Happens public website: server-rendered on every request (fresh prices
// and hours from the app), served by the Node adapter's standalone server.
import { defineConfig } from "astro/config";
import node from "@astrojs/node";

export default defineConfig({
  output: "server",
  adapter: node({ mode: "standalone" }),
  site: process.env.PUBLIC_SITE_URL || "https://www.sithappensohiodogtraining.com",
  trailingSlash: "ignore",
  session: false,   // no visitor sessions: the site keeps nothing about visitors
  build: { format: "file" },
  server: { host: process.env.HOST || "127.0.0.1", port: Number(process.env.PORT || 8090) },
  security: {
    // Forms post back to the same origin only (CSRF protection on every
    // non-GET request). Cloudflare sends the real Host, so origin checks work
    // behind the tunnel; the hostnames below are the only ones we answer to.
    checkOrigin: true,
    allowedDomains: [
      { hostname: "www.sithappensohiodogtraining.com", protocol: "https" },
      { hostname: "sithappensohiodogtraining.com", protocol: "https" },
      // Private preview before launch, on the app's own Cloudflare zone behind
      // Cloudflare Access (docs/website/PREVIEW_AND_LAUNCH.md).
      { hostname: "website-preview.sithappens.app", protocol: "https" },
    ],
    // A strict Content-Security-Policy <meta> with hashes for Astro's own
    // scripts and styles. No third-party scripts, fonts or frames: fonts and
    // photos are served from this site.
    csp: {
      algorithm: "SHA-256",
      directives: [
        "default-src 'self'",
        "img-src 'self' data:",
        "font-src 'self'",
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'self'",
        "object-src 'none'",
        "upgrade-insecure-requests",
      ],
    },
  },
});
