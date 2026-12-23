// Browser checks for the public website.
//
//   npm run build && npm run test:e2e
//
// starts everything itself: a seeded test database + the app's backend
// (e2e/start-backend.mjs, :8031) and the built website (:8091). Set
// WEBSITE_URL to check an already-running website instead (nothing started).
import { defineConfig, devices } from "@playwright/test";

const external = process.env.WEBSITE_URL;
const backendPort = process.env.E2E_BACKEND_PORT || "8031";
const sitePort = process.env.E2E_SITE_PORT || "8091";
const token = process.env.WEBSITE_INTERNAL_TOKEN || "e2e-website-token-not-secret";

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: { baseURL: external || `http://127.0.0.1:${sitePort}`, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "wide", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } }, testMatch: /pages\.spec/ },
    { name: "phone", use: { ...devices["Pixel 7"] }, testMatch: /pages\.spec/ },
    { name: "small-phone", use: { ...devices["iPhone SE"], defaultBrowserType: "chromium" }, testMatch: /pages\.spec/ },
  ],
  webServer: external ? undefined : [
    {
      command: "node e2e/start-backend.mjs",
      url: `http://127.0.0.1:${backendPort}/api/health`,
      timeout: 240_000,
      reuseExistingServer: false,
      stdout: "ignore",
      env: { E2E_BACKEND_PORT: backendPort, WEBSITE_INTERNAL_TOKEN: token },
    },
    {
      command: "node dist/server/entry.mjs",
      url: `http://127.0.0.1:${sitePort}/healthz`,
      timeout: 60_000,
      reuseExistingServer: false,
      env: { HOST: "127.0.0.1", PORT: sitePort, BACKEND_URL: `http://127.0.0.1:${backendPort}`, WEBSITE_INTERNAL_TOKEN: token,
             ASTRO_TELEMETRY_DISABLED: "1" },
    },
  ],
});
