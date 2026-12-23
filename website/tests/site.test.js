import { describe, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { BackendError, createCache, postForm, visitorIp } from "../src/lib/backend.js";
import { handleForms, whenLabel } from "../src/lib/forms.js";
import { buttonHref, landingFor, linkContext, tagForApp } from "../src/lib/links.js";
import {
  findRedirect, friendlyError, imageAttrs, pageKeyForPath, paragraphs, parseContact, parseMeetGreet,
  robotsTxt, safeRedirectTarget, securityHeaders, sitemapXml,
} from "../src/lib/site.js";

const NAV = [
  { key: "home", path: "/" }, { key: "daycare", path: "/dog-daycare" }, { key: "about", path: "/about-us" },
];
const fd = (obj) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(obj)) (Array.isArray(v) ? v : [v]).forEach((x) => f.append(k, x));
  return f;
};

describe("pages and redirects", () => {
  test("paths map to page keys regardless of trailing slashes", () => {
    expect(pageKeyForPath("/", NAV)).toBe("home");
    expect(pageKeyForPath("/dog-daycare/", NAV)).toBe("daycare");
    expect(pageKeyForPath("/nope", NAV)).toBeNull();
  });

  test("redirect rules match exact paths and /* prefixes, case-insensitively", () => {
    const rules = [{ from: "/the-dogs-of-sit-happens", to: "/about-us" }, { from: "/product/*", to: "https://sithappens.app/shop" },
      { from: "/old", to: "/new", permanent: false }];
    expect(findRedirect("/The-Dogs-Of-Sit-Happens/", rules)).toEqual({ to: "/about-us", status: 301 });
    expect(findRedirect("/product/21527349/pet-id-tags", rules).to).toBe("https://sithappens.app/shop");
    expect(findRedirect("/products", rules)).toBeNull();
    expect(findRedirect("/old", rules).status).toBe(302);
  });

  test("a redirect can only go to this site or an https address", () => {
    expect(safeRedirectTarget("/about-us")).toBe("/about-us");
    expect(safeRedirectTarget("https://sithappens.app/shop")).toBe("https://sithappens.app/shop");
    ["//evil.example", "javascript:alert(1)", "http://insecure.example", ""].forEach((t) => expect(safeRedirectTarget(t)).toBeNull());
  });
});

describe("rendering helpers", () => {
  test("paragraphs split on blank lines", () => {
    expect(paragraphs("One\nline\n\n\nTwo")).toEqual(["One\nline", "Two"]);
    expect(paragraphs("")).toEqual([]);
  });

  test("images get a srcset from the sizes the app made, and decorative images empty alt", () => {
    const a = imageAttrs({ id: "abc12345", alt: "A dog", sizes: { thumb: { w: 128, h: 96 }, card: { w: 400, h: 300 }, pdp: { w: 900, h: 675 } } });
    expect(a.src).toBe("/media/website/abc12345/pdp");
    expect(a.srcset).toBe("/media/website/abc12345/thumb 128w, /media/website/abc12345/card 400w, /media/website/abc12345/pdp 900w");
    expect([a.width, a.height, a.alt]).toEqual([900, 675, "A dog"]);
    expect(imageAttrs({ id: "x", alt: "ignored", decorative: true, sizes: {} }).alt).toBe("");
    expect(imageAttrs(null)).toBeNull();
  });

  test("buttons open this page's form when it has one, else the dedicated page", () => {
    expect(buttonHref({ action: "meet_greet" }, { hasMeetGreet: true })).toBe("#meet-greet");
    expect(buttonHref({ action: "meet_greet" }, { hasMeetGreet: false })).toBe("/meet-greet#meet-greet");
    expect(buttonHref({ action: "contact" })).toBe("/contact#form");
    expect(buttonHref({ href: "tel:3309785575" })).toBe("tel:3309785575");
    expect(buttonHref({ href: "javascript:alert(1)" })).toBe("/");
  });
});

describe("links into the client app carry the website arrival", () => {
  const url = new URL("https://www.x.test/dog-daycare?utm_source=google&utm_medium=cpc&utm_campaign=bad%20value&email=a@b.c");
  const ctx = linkContext({ hasMeetGreet: false, bookingBase: "https://sithappens.app/", url });

  test("the context takes the page and well-formed campaign tags only", () => {
    expect(ctx).toEqual({ hasMeetGreet: false, bookingBase: "https://sithappens.app", page: "/dog-daycare",
      utm: { utm_source: "google", utm_medium: "cpc" } });
  });

  test("only links into the app are tagged, keeping their own query", () => {
    expect(buttonHref({ href: "https://sithappens.app/portal?book=daycare" }, ctx))
      .toBe("https://sithappens.app/portal?book=daycare&from=website&page=%2Fdog-daycare&utm_source=google&utm_medium=cpc");
    expect(tagForApp("https://sithappens.app.evil.test/x", ctx)).toBe("https://sithappens.app.evil.test/x");
    expect(buttonHref({ href: "https://sithappensdogtraining.mypixieset.com/" }, ctx)).toBe("https://sithappensdogtraining.mypixieset.com/");
    expect(buttonHref({ href: "/contact" }, ctx)).toBe("/contact");
  });

  test("forms send the same arrival", () => {
    expect(landingFor(ctx)).toEqual({ site: "website", page: "/dog-daycare", utm_source: "google", utm_medium: "cpc" });
  });

  test("a posted form forwards where it was sent from", async () => {
    const post = vi.fn(async () => ({ ok: true, status: 200, data: {} }));
    const req = new Request("https://www.x.test/dog-boarding?utm_source=facebook", { method: "POST", body: fd({
      form: "contact", name: "Ann", email: "a@b.co", phone: "3305550100", dog_name: "Rex", breed: "Lab", dog_age: "2",
      interests: "boarding", message: "Hi" }) });
    await handleForms(req, new URL(req.url), { post });
    expect(post.mock.calls[0][1].landing).toEqual({ site: "website", page: "/dog-boarding", utm_source: "facebook" });
  });
});

describe("search engines", () => {
  test("the sitemap lists indexable pages only, escaped", () => {
    const xml = sitemapXml([{ url: "https://www.x.test/", lastmod: "2026-12-23T10:00:00Z" }, { url: "https://www.x.test/a&b" },
      { url: "https://www.x.test/hidden", noindex: true }]);
    expect(xml).toContain("<loc>https://www.x.test/</loc><lastmod>2026-12-23</lastmod>");
    expect(xml).toContain("https://www.x.test/a&amp;b");
    expect(xml).not.toContain("hidden");
  });

  test("robots.txt blocks everything before launch and names the sitemap after", () => {
    expect(robotsTxt({ noindex: true, base: "https://www.x.test" })).toBe("User-agent: *\nDisallow: /\n");
    expect(robotsTxt({ noindex: false, base: "https://www.x.test/" })).toContain("Sitemap: https://www.x.test/sitemap.xml");
  });

  test("security headers include HSTS only over https", () => {
    expect(securityHeaders({ https: true })["Strict-Transport-Security"]).toMatch(/max-age=31536000/);
    expect(securityHeaders({ https: false })["Strict-Transport-Security"]).toBeUndefined();
    expect(securityHeaders()["X-Frame-Options"]).toBe("DENY");
  });
});

describe("forms", () => {
  test("meet & greet: required fields, normalised email, interests fall back to not sure", () => {
    const { body, errors } = parseMeetGreet(fd({ owner_name: " Ann ", email: "ANN@Example.com", phone: "330 555 0100", dog_name: "Rex",
      date: "2027-01-05", time: "10:00", interests: ["daycare", "online_school"], heard_from: "google" }));
    expect(errors).toEqual({});
    expect(body).toMatchObject({ owner_name: "Ann", email: "ann@example.com", interests: ["daycare"], heard_from: "google" });
    const bad = parseMeetGreet(fd({ email: "nope" }));
    expect(Object.keys(bad.errors).sort()).toEqual(["date", "dog_name", "email", "owner_name", "phone", "time"]);
    expect(bad.body.interests).toEqual(["not_sure"]);
  });

  test("contact: the app's required fields are checked before sending", () => {
    const { errors } = parseContact(fd({ name: "Ann" }));
    expect(Object.keys(errors).sort()).toEqual(["breed", "dog_age", "dog_name", "email", "interests", "message", "phone"]);
    const ok = parseContact(fd({ name: "Ann", email: "a@b.co", phone: "3305550100", dog_name: "Rex", breed: "Lab", dog_age: "2",
      interests: "boarding", message: "Hi", preferred_contact: "text" }));
    expect(ok.errors).toEqual({});
    expect(ok.body.concerns).toEqual(["other"]);
  });

  test("a bot that fills the hidden field is thanked and nothing is sent", async () => {
    const post = vi.fn();
    const req = new Request("https://www.x.test/contact", { method: "POST", body: fd({ form: "contact", website: "http://spam", name: "x" }) });
    const out = await handleForms(req, new URL(req.url), { post });
    expect(out.contact.status).toBe("ok");
    expect(post).not.toHaveBeenCalled();
  });

  test("a valid contact form is forwarded; an app error is shown and the input kept", async () => {
    const good = { form: "contact", name: "Ann", email: "a@b.co", phone: "3305550100", dog_name: "Rex", breed: "Lab", dog_age: "2", interests: "daycare", message: "Hi" };
    const post = vi.fn(async () => ({ ok: true, status: 200, data: { ok: true } }));
    let req = new Request("https://www.x.test/contact", { method: "POST", body: fd(good) });
    expect((await handleForms(req, new URL(req.url), { post })).contact.status).toBe("ok");
    expect(post.mock.calls[0][0]).toBe("/public/contact-inquiry");
    const failing = vi.fn(async () => ({ ok: false, status: 429, data: {} }));
    req = new Request("https://www.x.test/contact", { method: "POST", body: fd(good) });
    const out = (await handleForms(req, new URL(req.url), { post: failing })).contact;
    expect(out.status).toBe("err");
    expect(out.message).toMatch(/Too many requests/);
    expect(out.values.name).toBe("Ann");
  });

  test("friendly errors and dates", () => {
    expect(friendlyError(400, "That time was just taken.")).toBe("That time was just taken.");
    expect(friendlyError(500, null)).toMatch(/Something went wrong/);
    expect(friendlyError(422, [{ loc: ["body", "email"], msg: "value is not a valid email address: bad", ctx: { reason: "The domain name does not exist." } }]))
      .toBe("Email: The domain name does not exist.");
    expect(whenLabel("2027-01-05", "13:30")).toBe("Tuesday, January 5 at 1:30 PM");
  });
});

describe("talking to the app", () => {
  test("the cache serves a fresh copy, then the last good copy while the app is down", async () => {
    let t = 0;
    const cache = createCache({ ttlMs: 10, staleLimitMs: 1000, now: () => t });
    expect(await cache.get("k", async () => "v1")).toBe("v1");
    t = 5;
    expect(await cache.get("k", async () => "v2")).toBe("v1");          // still fresh
    t = 20;
    expect(await cache.get("k", async () => { throw new Error("down"); })).toBe("v1");   // stale on outage
    await expect(cache.get("k", async () => { throw new BackendError("gone", 404); })).rejects.toThrow("gone");
    t = 2000;
    await expect(cache.get("k", async () => { throw new Error("down"); })).rejects.toThrow("down");  // too old
  });

  test("forms carry the visitor's IP to the app, never the website token", async () => {
    process.env.WEBSITE_INTERNAL_TOKEN = "secret";
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const req = new Request("https://www.x.test/contact", { headers: { "CF-Connecting-IP": "203.0.113.9" } });
    await postForm("/public/contact-inquiry", { a: 1 }, req, { fetchImpl });
    const headers = fetchImpl.mock.calls[0][1].headers;
    expect(headers["CF-Connecting-IP"]).toBe("203.0.113.9");
    expect(headers["X-Website-Token"]).toBeUndefined();
    expect(visitorIp(new Request("https://x.test", { headers: { "X-Forwarded-For": "198.51.100.1, 10.0.0.1" } }))).toBe("198.51.100.1");
    delete process.env.WEBSITE_INTERNAL_TOKEN;
  });
});

describe("design", () => {
  // WCAG relative luminance contrast, for the colours the stylesheet promises.
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

  test("text colours pass WCAG AA on every surface they sit on", () => {
    const css = readFileSync(new URL("../src/styles/site.css", import.meta.url), "utf8");
    const v = (name) => css.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "i"))[1];
    for (const fg of ["ivory", "muted", "bronze", "gold"]) {
      for (const bg of ["bg", "surface", "bg-deep"]) expect(ratio(v(fg), v(bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(ratio(v("espresso"), v("gold"))).toBeGreaterThanOrEqual(4.5);      // button text
    expect(ratio(v("espresso"), v("bronze"))).toBeGreaterThanOrEqual(4.5);    // banner text
  });

  test("no inline style attributes (the CSP would block them)", () => {
    const { readdirSync } = require("node:fs");
    const files = ["layouts/Base.astro", ...readdirSync(new URL("../src/components", import.meta.url)).map((f) => `components/${f}`)];
    for (const f of files) expect(readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"), f).not.toMatch(/\sstyle=["{]/);
  });
});
