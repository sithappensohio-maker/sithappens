// Every public page: renders, has one h1, a title and description, no
// accessibility violations (axe, WCAG 2.2 A/AA), no console errors (which is
// also how a Content-Security-Policy violation would show), and fits a phone
// screen without sideways scrolling.
import { createRequire } from "node:module";
import { expect, test } from "@playwright/test";

const require = createRequire(import.meta.url);
const AXE = require.resolve("axe-core/axe.min.js");
const PAGES = ["/", "/dog-daycare", "/dog-boarding", "/training", "/pet-photography", "/about-us", "/contact", "/meet-greet", "/this-page-does-not-exist"];

for (const path of PAGES) {
  test(`page ${path}`, async ({ page }) => {
    // axe is added by the test runner before the page loads (an init script is
    // not subject to the page's Content-Security-Policy, which stays strict).
    await page.addInitScript({ path: AXE });
    const errors = [];
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    page.on("pageerror", (e) => errors.push(String(e)));
    const res = await page.goto(path);
    expect(res.status()).toBe(path.includes("does-not-exist") ? 404 : 200);
    await expect(page.locator("h1")).toHaveCount(1);
    // Headings never skip a level (h1 → h3 confuses screen-reader navigation).
    const levels = await page.locator("main :is(h1,h2,h3,h4)").evaluateAll((els) => els.map((e) => Number(e.tagName[1])));
    levels.forEach((lvl, i) => { if (i) expect(lvl - levels[i - 1], `heading levels ${levels.join(",")}`).toBeLessThanOrEqual(1); });
    expect(await page.title()).not.toBe("");
    expect(await page.locator('meta[name="description"]').getAttribute("content")).toBeTruthy();

    const result = await page.evaluate(async () => window.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
    }));
    const violations = result.violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
    expect(violations, violations.join("\n")).toEqual([]);

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, "page scrolls sideways").toBeLessThanOrEqual(1);
    // The 404 page's own status shows as a failed resource load; that one is expected.
    const real = errors.filter((e) => !(path.includes("does-not-exist") && e.includes("404")));
    expect(real, real.join("\n")).toEqual([]);
  });
}
