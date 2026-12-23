// Lighthouse on the key pages, as a phone on a slow connection (Lighthouse's
// default mobile run). Reports are saved to test-results/lighthouse/.
//
// Thresholds: accessibility and best practices ≥ 95, performance ≥ 85 (a
// shared CI machine is noisy; real phones are checked by hand, see
// docs/website/PUBLIC_WEBSITE.md). SEO: every audit must pass except
// "is-crawlable", which fails on purpose until launch (site_noindex).
import fs from "node:fs";
import path from "node:path";
import { chromium, expect, test } from "@playwright/test";
import lighthouse from "lighthouse";

const PAGES = ["/", "/dog-daycare", "/dog-boarding", "/meet-greet", "/contact"];
const PORT = 9333;
const OUT = path.resolve("test-results", "lighthouse");
const MIN = { performance: 0.85, accessibility: 0.95, "best-practices": 0.95 };

test.describe.configure({ mode: "serial" });
// Runs in the "desktop" project only (playwright.config.js), so once per run.

let browser;
test.beforeAll(async () => {
  browser = await chromium.launch({ args: [`--remote-debugging-port=${PORT}`] });
  fs.mkdirSync(OUT, { recursive: true });
});
test.afterAll(async () => { await browser?.close(); });

for (const p of PAGES) {
  test(`lighthouse ${p}`, async ({ baseURL }) => {
    test.setTimeout(120_000);
    const result = await lighthouse(`${baseURL}${p}`, { port: PORT, output: "html", logLevel: "error" });
    const name = p === "/" ? "home" : p.slice(1);
    fs.writeFileSync(path.join(OUT, `${name}.html`), result.report);
    const lhr = result.lhr;
    const scores = Object.fromEntries(Object.entries(lhr.categories).map(([k, c]) => [k, c.score]));
    console.log(`[lighthouse] ${p}`, JSON.stringify(scores));
    for (const [cat, min] of Object.entries(MIN)) {
      const failing = lhr.categories[cat].auditRefs
        .map((r) => lhr.audits[r.id])
        .filter((a) => a.score !== null && a.score < 1 && a.scoreDisplayMode !== "informative" && a.scoreDisplayMode !== "manual")
        .map((a) => `${a.id}: ${a.title}${a.displayValue ? ` (${a.displayValue})` : ""}`);
      expect(scores[cat], `${cat} ${scores[cat]} on ${p}\n${failing.join("\n")}`).toBeGreaterThanOrEqual(min);
    }
    const seoFailing = lhr.categories.seo.auditRefs
      .map((r) => lhr.audits[r.id])
      .filter((a) => a.id !== "is-crawlable" && a.score !== null && a.score < 1 && !["informative", "manual", "notApplicable"].includes(a.scoreDisplayMode))
      .map((a) => `${a.id}: ${a.title}`);
    expect(seoFailing, `SEO on ${p}`).toEqual([]);
  });
}
