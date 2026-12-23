// Browser checks against a running website (WEBSITE_URL, default the local
// server). Start the app and the website first; see docs/website/PUBLIC_WEBSITE.md.
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  reporter: [["list"]],
  use: { baseURL: process.env.WEBSITE_URL || "http://127.0.0.1:8090" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "wide", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } },
    { name: "phone", use: { ...devices["Pixel 7"] } },
    { name: "small-phone", use: { ...devices["iPhone SE"], defaultBrowserType: "chromium" } },
  ],
});
