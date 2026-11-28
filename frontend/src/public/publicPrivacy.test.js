/**
 * /privacy — the Privacy Policy (added 2026-11-28: the site had none, and
 * Google will not let the "Meet link per session" connection leave test
 * mode without a privacy policy to link to).
 *
 * Mounted with the real site shell, so the page, the business's own contact
 * details and the footer link that leads to it are all really rendered. The
 * policy's promises are pinned on purpose: each one describes something the
 * app does (or doesn't do), so changing the app means changing these words.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn() },
  formatErr: (d) => (typeof d === "string" ? d : ""),
}));
jest.mock("../lib/auth", () => ({ useAuth: jest.fn() }));

const { api } = require("../lib/api");
const { useAuth } = require("../lib/auth");
const { _resetPublicSiteCacheForTests } = require("./publicSite");
const PublicPrivacy = require("./PublicPrivacy").default;
const PublicSiteShell = require("./PublicSiteShell").default;
const { PRIVACY_SECTIONS, UPDATED } = require("./privacyContent");
const fs = require("fs");
const path = require("path");

global.IS_REACT_ACT_ENVIRONMENT = true;

const SITE = { phone: "(330) 555-0100", email: "hello@example.com", address_line: "1 Main St", city: "Warren", state: "OH", zip: "44481" };

let container, root, site;
const q = (id) => container.querySelector(`[data-testid="${id}"]`);
const flush = () => act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });

async function mount(node, at = "/privacy") {
  act(() => root.render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path="/privacy" element={node} />
        <Route path="/" element={<PublicSiteShell><p>home</p></PublicSiteShell>} />
      </Routes>
    </MemoryRouter>,
  ));
  await flush();
}

beforeEach(() => {
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  site = SITE;
  _resetPublicSiteCacheForTests();
  useAuth.mockReturnValue({ user: false });
  api.get.mockReset();
  api.get.mockImplementation((url) => Promise.resolve({ data: url === "/public/site" ? { site, business_hours: {} } : {} }));
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

test("a visitor who is not signed in can read the whole policy, as a real document", async () => {
  await mount(<PublicPrivacy />);
  expect(q("public-privacy")).not.toBeNull();
  expect(container.querySelector("h1").textContent).toBe("Privacy Policy");
  expect(q("privacy-updated").textContent).toBe(`Last updated ${UPDATED}`);
  // One real heading per section, in order, each with something under it.
  const headings = [...container.querySelectorAll("article h2")].map((h) => h.textContent);
  expect(headings).toEqual([...PRIVACY_SECTIONS.map((s) => s.title), "Contact us"]);
  for (const s of PRIVACY_SECTIONS) expect(q(`privacy-section-${s.key}`).querySelectorAll("li").length).toBeGreaterThan(0);
});

test("it says the things the app really does, and the things it does not", async () => {
  await mount(<PublicPrivacy />);
  const said = (key) => q(`privacy-section-${key}`).textContent;
  expect(said("payments")).toMatch(/Stripe.*never see or store your full card number/);
  expect(said("share")).toMatch(/do not sell your information/);
  for (const company of ["Stripe", "Resend", "Google", "Printify and FedEx", "Cloudflare"]) expect(said("share")).toContain(company);
  expect(said("cookies")).toMatch(/do not use advertising cookies or third-party tracking tools/);
  expect(said("keep")).toMatch(/ask us to delete your information/);
  // What connecting Google is for, and the statement Google asks apps that use its services to make.
  expect(said("video")).toMatch(/connects to our own Google account for one purpose: to create the Google Meet link/);
  expect(said("video")).toMatch(/does not access your Google account/);
  expect(said("video")).toMatch(/Google API Services User Data Policy, including the Limited Use requirements/);
  expect(said("video")).toMatch(/will not record a video session without asking you first/);
});

test("the contact details are the business's own, from the site settings, never typed in here", async () => {
  await mount(<PublicPrivacy />);
  expect(q("privacy-contact-email").getAttribute("href")).toBe("mailto:hello@example.com");
  expect(q("privacy-contact-phone").getAttribute("href")).toBe("tel:3305550100");
  expect(q("privacy-contact-details").textContent).toContain("1 Main St, Warren, OH 44481");
  // No contact details hard-coded in the words themselves.
  const words = fs.readFileSync(path.join(__dirname, "privacyContent.js"), "utf8");
  expect(words).not.toMatch(/@[a-z0-9-]+\.[a-z]{2,}|\(\d{3}\)\s?\d{3}-\d{4}/i);
});

test("with no contact details saved it points to the Contact page instead of showing nothing", async () => {
  site = {};
  await mount(<PublicPrivacy />);
  expect(q("privacy-contact-details").textContent).toMatch(/Use the Contact page/);
});

test("it reads the same for someone who is signed in", async () => {
  useAuth.mockReturnValue({ user: { role: "client", name: "Robin" } });
  await mount(<PublicPrivacy />);
  expect(container.querySelector("h1").textContent).toBe("Privacy Policy");
  expect(q("site-account-link").textContent).toMatch(/My portal/);
});

test("the site's footer links to it from every public page, and the address is a real route", async () => {
  await mount(<PublicPrivacy />, "/");
  const link = q("site-footer-privacy");
  expect(link.textContent).toBe("Privacy Policy");
  expect(link.getAttribute("href")).toBe("/privacy");
  await act(async () => { link.click(); });
  await flush();
  expect(container.querySelector("h1").textContent).toBe("Privacy Policy");
  const app = fs.readFileSync(path.join(__dirname, "..", "App.js"), "utf8");
  expect(app).toContain('<Route path="/privacy" element={<AppProviders><PublicPrivacy /></AppProviders>} />');
});
