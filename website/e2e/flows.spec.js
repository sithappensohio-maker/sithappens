// What a visitor does, end to end against the real app (seeded test data):
// request a meet & greet (with and without JavaScript), send the contact
// form, follow a booking link, hit an old Webador address; and what a search
// engine or attacker would check: headers, CSP, robots, structured data.
import { expect, test } from "@playwright/test";

const uniq = () => Math.random().toString(36).slice(2, 8);
// A weekday far enough ahead, and different per test, so runs never collide on a slot.
function futureDay(offset) {
  const d = new Date();
  d.setDate(d.getDate() + 60 + offset + Math.floor(Math.random() * 400));
  return d.toISOString().slice(0, 10);
}

test.describe("meet & greet request", () => {
  test("with JavaScript: pick a day, times load in place, request is booked", async ({ page, request }) => {
    await page.goto("/dog-daycare");
    const day = futureDay(0);
    await page.locator("#mg-date-pick").fill(day);
    await page.locator("#mg-date-pick").dispatchEvent("change");
    const time = page.locator("#mg-time");
    await expect(time).toBeEnabled();
    await expect(page.locator("[data-mg-show]")).toBeHidden();      // the no-JS button steps aside
    const value = await time.locator("option").nth(1).getAttribute("value");
    await time.selectOption(value);
    await page.fill("#mg-name", `Website E2E ${uniq()}`);
    await page.fill("#mg-dog", "Biscuit");
    await page.fill("#mg-email", `website-e2e-${uniq()}@example.com`);
    await page.fill("#mg-phone", "330-555-0100");
    await page.getByRole("checkbox", { name: "Daycare" }).check();
    await page.getByRole("button", { name: "Request my free meet & greet" }).click();
    const ok = page.locator(".form-status.ok");
    await expect(ok).toContainText("Thank you!");
    await expect(ok).toBeFocused();
    const slots = await (await request.get(`/forms/meet-greet-slots?date=${day}`)).json();
    expect(slots.slots.find((s) => s.time === value).available).toBe(false);   // really booked
  });

  test.describe("without JavaScript", () => {
    test.use({ javaScriptEnabled: false });
    test("step 1 shows the day's times (only the date in the address), step 2 books", async ({ page }) => {
      await page.goto("/meet-greet");
      const day = futureDay(1);
      await page.fill("#mg-date-pick", day);
      await page.getByRole("button", { name: "Show times" }).click();
      await expect(page).toHaveURL(new RegExp(`mg_date=${day}`));
      expect(page.url()).not.toMatch(/email|phone|name=/);
      await page.locator("#mg-time").selectOption({ index: 1 });
      await page.fill("#mg-name", `Website E2E ${uniq()}`);
      await page.fill("#mg-dog", "Pepper");
      await page.fill("#mg-email", `website-e2e-${uniq()}@example.com`);
      await page.fill("#mg-phone", "330-555-0101");
      await page.getByRole("button", { name: "Request my free meet & greet" }).click();
      await expect(page.locator(".form-status.ok")).toContainText("Thank you!");
    });
  });

  test("an empty request explains what is missing, field by field", async ({ page }) => {
    await page.goto("/meet-greet");
    await page.getByRole("button", { name: "Request my free meet & greet" }).click();
    await expect(page.locator(".form-status.err")).toBeFocused();
    for (const id of ["mg-name", "mg-dog", "mg-email", "mg-phone", "mg-time"]) {
      await expect(page.locator(`#${id}`)).toHaveAttribute("aria-invalid", "true");
    }
    await expect(page.locator("#mg-email-err")).toHaveText("Please enter a valid email address.");
  });
});

test.describe("contact form", () => {
  test.use({ javaScriptEnabled: false });   // the form must not depend on scripts
  test("sends, and a bad email is reported in plain words with the input kept", async ({ page }) => {
    await page.goto("/contact");
    const fill = async (email) => {
      await page.fill("#cf-name", "Website E2E Contact");
      await page.fill("#cf-email", email);
      await page.fill("#cf-phone", "330-555-0102");
      await page.fill("#cf-dog", "Rex");
      await page.fill("#cf-breed", "Lab mix");
      await page.fill("#cf-age", "3 years");
      await page.getByLabel("Boarding", { exact: true }).check();
      await page.fill("#cf-msg", "Planning a trip in March.");
    };
    await fill("someone@reserved.test");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.locator(".form-status.err")).toContainText("Email:");
    await expect(page.locator("#cf-dog")).toHaveValue("Rex");
    await page.fill("#cf-email", `website-e2e-${uniq()}@example.com`);
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.locator(".form-status.ok")).toContainText("We've got your message");
  });

  test("a bot filling the hidden field gets a thank-you and nothing is sent", async ({ request }) => {
    const r = await request.post("/contact", {
      form: { form: "contact", website: "http://spam.example", name: "x" },
      headers: { Origin: "http://127.0.0.1:8091", "Sec-Fetch-Site": "same-origin" },
    });
    expect(await r.text()).toContain("We've got your message");
  });
});

test("prices and hours come from the app, the banner only where it belongs", async ({ page }) => {
  await page.goto("/dog-daycare");
  const rates = page.locator("[data-section=pricing]");
  await expect(rates).toContainText("$30");
  await expect(rates).toContainText("$15");
  await expect(rates).toContainText("50% off");
  await expect(page.locator(".site-footer")).toContainText("Monday–Friday: 6 AM–6 PM");
  await expect(page.locator(".banner-bar")).toHaveCount(0);
  await page.goto("/dog-boarding");
  await expect(page.locator(".banner-bar")).toContainText("$50/night");
});

test("booking links go to the portal's wizard, tagged with the page and campaign", async ({ page }) => {
  await page.goto("/dog-boarding?utm_source=google&utm_medium=cpc");
  const href = await page.getByRole("link", { name: "Book boarding" }).getAttribute("href");
  const u = new URL(href);
  expect(u.origin + u.pathname).toBe("https://sithappens.app/portal");
  expect(Object.fromEntries(u.searchParams)).toEqual({ book: "boarding", from: "website", page: "/dog-boarding", utm_source: "google", utm_medium: "cpc" });
});

test("old Webador addresses redirect; unknown pages are a real 404", async ({ request }) => {
  const r1 = await request.get("/the-dogs-of-sit-happens", { maxRedirects: 0 });
  expect(r1.status()).toBe(301);
  expect(r1.headers().location).toBe("/about-us");
  const r2 = await request.get("/product/21527349/pet-id-tags-metal-dog-bone", { maxRedirects: 0 });
  expect(r2.headers().location).toBe("https://sithappens.app/shop");
  expect((await request.get("/no-such-page")).status()).toBe(404);
});

test("security headers and a strict content security policy", async ({ page, request }) => {
  const r = await request.get("/");
  const h = r.headers();
  expect(h["x-frame-options"]).toBe("DENY");
  expect(h["x-content-type-options"]).toBe("nosniff");
  expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(h["permissions-policy"]).toContain("camera=()");
  // Astro sends the policy as a response header (Node adapter) or a <meta>; either way it must be strict.
  await page.goto("/");
  const meta = page.locator('meta[http-equiv="content-security-policy"]');
  const csp = h["content-security-policy"] || ((await meta.count()) ? await meta.getAttribute("content") : "");
  expect(csp, "no Content-Security-Policy at all").toBeTruthy();
  expect(csp).toMatch(/default-src 'self'/);
  expect(csp).toMatch(/script-src 'self'/);
  expect(csp).not.toContain("unsafe-inline");
  expect(csp).not.toContain("unsafe-eval");
  // A cross-site form post is refused.
  const forged = await request.post("/contact", { form: { form: "contact" }, headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" } });
  expect(forged.status()).toBe(403);
});

test("before launch: search engines are told to stay away everywhere", async ({ request }) => {
  const page = await request.get("/");
  expect(page.headers()["x-robots-tag"]).toBe("noindex, nofollow");
  expect(await page.text()).toContain('<meta name="robots" content="noindex, nofollow"');
  expect(await (await request.get("/robots.txt")).text()).toBe("User-agent: *\nDisallow: /\n");
  expect(await (await request.get("/sitemap.xml")).text()).not.toContain("<loc>");
});

test("structured data and the hero photo", async ({ page, request }) => {
  await page.goto("/");
  const ld = await page.locator('script[type="application/ld+json"]').allTextContents();
  const data = ld.map((t) => JSON.parse(t));
  const biz = data.find((d) => d["@type"] === "LocalBusiness");
  expect(biz.address.streetAddress).toBe("137 North St NW");
  expect(biz.telephone).toBeTruthy();
  expect(biz.openingHoursSpecification.map((o) => o.dayOfWeek)).toEqual(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", "https://www.sithappensohiodogtraining.com/");

  const hero = page.locator(".hero-photo img");
  await expect(hero).toHaveAttribute("alt", "A placeholder picture in warm browns and gold");
  expect(await hero.getAttribute("srcset")).toContain("400w");
  const img = await request.get(await hero.getAttribute("src"));
  expect(img.headers()["content-type"]).toBe("image/webp");
  expect(img.headers()["cache-control"]).toContain("immutable");

  await page.goto("/dog-daycare");
  const service = (await page.locator('script[type="application/ld+json"]').allTextContents()).map((t) => JSON.parse(t))
    .find((d) => d["@type"] === "Service");
  expect(service.offers.map((o) => o.price)).toEqual(["30.00", "15.00"]);
});
