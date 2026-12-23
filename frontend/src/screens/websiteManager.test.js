/* Admin → Website (screens/WebsiteManager + components/website).
 *
 * Mounted with the server faked. What these pin:
 *   - the screen has its own address and a menu entry gated on the `website`
 *     permission;
 *   - prices and hours are shown read-only from the server, with links to where
 *     they are really changed (only for someone who may open Settings);
 *   - a page edit is saved as a draft against the revision it was opened at,
 *     and publishing sends that revision; a 409 conflict is shown, not swallowed;
 *   - an unknown {{placeholder}} blocks publishing before the server is asked;
 *   - a photo cannot be uploaded without a description;
 *   - the launch switch is off by default and says so;
 *   - the pure helpers (link rule, section ids, reordering) behave.
 */
import fs from "fs";
import path from "path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import WebsiteManager from "./WebsiteManager";
import { adminPathForTab, parseAdminLocation } from "../lib/adminRoutes";
import { blankSection, hrefProblem, move, newSectionId, pageTexts, statusOf, unknownTokens } from "../lib/websiteAdmin";

jest.mock("../lib/api", () => ({
  API_BASE: "/api",
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../lib/theme", () => ({ useTheme: () => ({ branding: {} }), useFeature: () => true, usePortalSurface: () => "staff" }));
jest.mock("../lib/useConfirm", () => ({ useConfirm: () => jest.fn(async () => true) }));
jest.mock("../lib/imageCompress", () => ({ compressImage: jest.fn(async () => "data:image/jpeg;base64,AAAA") }));

const { api } = require("../lib/api");
global.IS_REACT_ACT_ENVIRONMENT = true;

const FACTS = {
  daycare: { full_day_display: "$30", half_day_display: "$15", additional_dog_discount: { display: "50%" } },
  boarding: { nightly_display: "$50", additional_dog_discount: { display: "50%" } },
  additional_dog_discount: "50%", hours_summary: "Monday–Friday: 6 AM–6 PM; Weekends: By appointment",
  phone: "(330) 978-5575", address: "137 North St NW, Warren, OH 44483",
};
const TOKENS = { daycare_price: "$30", boarding_price: "$50", phone: "(330) 978-5575" };
const PAGES = [
  { key: "home", label: "Home", path: "/", never_edited: true, has_unpublished_changes: false, missing_facts: [] },
  { key: "daycare", label: "Dog Daycare", path: "/dog-daycare", never_edited: false, has_unpublished_changes: true, missing_facts: [] },
];
const CONTENT = () => ({
  hero: { eyebrow: "", heading: "Dog daycare in Warren, Ohio.", lede: "Play all day.", note: "", image_id: null, buttons: [] },
  sections: [{ id: "rates", type: "pricing", service: "daycare", eyebrow: "", heading: "Daycare rates", body: "", items: [], image_id: null, image_ids: [], buttons: [], hidden: false }],
  seo: { title: "Dog Daycare", description: "From {{daycare_price}}", og_image_id: null, noindex: false },
});
const PREVIEW = { title: "Dog Daycare", description: "From $30", noindex: true, hero: { heading: "Dog daycare in Warren, Ohio.", lede: "Play all day.", buttons: [] },
  sections: [{ id: "rates", type: "pricing", heading: "Daycare rates", items: [], buttons: [], images: [], pricing: { service: "daycare", available: true, headline_price: "$30", headline_unit: "/ full day", rows: [] } }],
  missing_facts: [] };

beforeEach(() => {
  [api.get, api.post, api.put, api.patch, api.delete].forEach((m) => m.mockReset());
  api.get.mockImplementation((url) => {
    if (url === "/admin/website/overview") return Promise.resolve({ data: { pages: PAGES, facts: FACTS, tokens: TOKENS, config: { site_noindex: true, canonical_base_url: "https://www.sithappensohiodogtraining.com" } } });
    if (url === "/admin/website/pages/daycare") return Promise.resolve({ data: { key: "daycare", draft: CONTENT(), published: CONTENT(), revision: 4, has_unpublished_changes: false, preview: PREVIEW } });
    if (url === "/admin/website/pages/daycare/versions") return Promise.resolve({ data: { versions: [] } });
    if (url === "/admin/website/photos") return Promise.resolve({ data: { photos: [] } });
    if (url === "/admin/website/config") return Promise.resolve({ data: { site_noindex: true, canonical_base_url: "https://www.sithappensohiodogtraining.com", booking_base_url: "https://sithappens.app", redirects: [{ from: "/test", to: "/", permanent: true }], price_services: {} } });
    if (url === "/services") return Promise.resolve({ data: [] });
    return Promise.resolve({ data: {} });
  });
  api.post.mockImplementation((url) => {
    if (url.endsWith("/preview")) return Promise.resolve({ data: PREVIEW });
    if (url.endsWith("/publish")) return Promise.resolve({ data: { published_version: 1, revision: 6 } });
    return Promise.resolve({ data: {} });
  });
  api.put.mockResolvedValue({ data: { revision: 5, has_unpublished_changes: true } });
});

const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => { await act(async () => { q(id).click(); }); await flush(); };
const type = async (id, value) => {
  const el = q(id);
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
};

async function mount(perms = ["website", "settings"]) {
  const allowed = new Set(perms);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const onOpenSettings = jest.fn();
  await act(async () => { root.render(<WebsiteManager can={(p) => allowed.has(p)} onOpenSettings={onOpenSettings} />); });
  await flush();
  return { onOpenSettings, close: () => { act(() => root.unmount()); host.remove(); } };
}

test("the screen has an address and a menu entry gated on the website permission", () => {
  expect(adminPathForTab("website")).toBe("/admin/website");
  expect(parseAdminLocation("/admin/website").tab).toBe("website");
  const app = fs.readFileSync(path.join(__dirname, "..", "App.js"), "utf8");
  expect(app).toMatch(/\{ id: "website", label: "Website", icon: "fa-globe", perm: "website" \}/);
  expect(app).toMatch(/tab === "website" && navAllowed\("website"\) && <WebsiteManager/);
});

test("prices and hours are shown from the server with links to where they really change", async () => {
  const { onOpenSettings, close } = await mount();
  const facts = q("website-facts").textContent;
  expect(facts).toContain("$30 / day");
  expect(facts).toContain("$50 / night");
  expect(facts).toContain("50% off");
  expect(facts).toContain("Monday–Friday");
  await click("website-facts-edit-services");
  expect(onOpenSettings).toHaveBeenCalledWith("services");
  expect(q("website-noindex-warning")).not.toBeNull();
  expect(q("website-open-home").textContent).toContain("Starter copy");
  expect(q("website-open-daycare").textContent).toContain("Unpublished changes");
  close();
});

test("without the settings permission the facts say who can change them instead of linking", async () => {
  const { close } = await mount(["website"]);
  expect(q("website-facts-edit-services")).toBeNull();
  expect(q("website-facts").textContent).toContain("Owner can change in Settings");
  close();
});

test("an edit is saved as a draft at the opened revision, then published at the new one", async () => {
  const { close } = await mount();
  await click("website-open-daycare");
  expect(q("website-preview-heading").textContent).toBe("Dog daycare in Warren, Ohio.");
  await type("website-hero-heading", "Daycare your dog will love.");
  expect(q("website-page-editor-daycare").textContent).toContain("Unsaved");
  await click("website-save-draft");
  const [url, body] = api.put.mock.calls[0];
  expect(url).toBe("/admin/website/pages/daycare/draft");
  expect(body.base_revision).toBe(4);
  expect(body.content.hero.heading).toBe("Daycare your dog will love.");
  await click("website-publish");
  const pub = api.post.mock.calls.find((c) => c[0] === "/admin/website/pages/daycare/publish");
  expect(pub[1]).toEqual({ base_revision: 5 });
  close();
});

test("a conflict from someone else's save is shown, not swallowed", async () => {
  api.put.mockRejectedValueOnce({ response: { status: 409, data: { detail: "Someone else saved this page since you opened it." } } });
  const { close } = await mount();
  await click("website-open-daycare");
  await type("website-hero-heading", "Changed");
  await click("website-save-draft");
  expect(q("website-error").textContent).toContain("Someone else saved this page");
  close();
});

test("an unknown placeholder blocks publishing before the server is asked", async () => {
  const { close } = await mount();
  await click("website-open-daycare");
  await type("website-hero-lede", "Only {{daycare_prise}} a day");
  expect(q("website-bad-tokens").textContent).toContain("{{daycare_prise}}");
  expect(q("website-publish").disabled).toBe(true);
  close();
});

test("a section can be added, hidden and reordered", async () => {
  const { close } = await mount();
  await click("website-open-daycare");
  await type("website-add-type", "faq");
  await click("website-add-section");
  expect(q("website-section-faq")).not.toBeNull();
  await click("website-section-up-faq");
  const ids = [...document.querySelectorAll("[data-testid^='website-section-']")]
    .map((el) => el.getAttribute("data-testid")).filter((t) => /^website-section-(faq|rates)$/.test(t));
  expect(ids).toEqual(["website-section-faq", "website-section-rates"]);
  await click("website-section-hide-rates");
  expect(q("website-section-rates").textContent).toContain("hidden");
  close();
});

test("a photo cannot be uploaded without a description", async () => {
  const { close } = await mount();
  await click("website-tab-photos");
  const file = new File(["x"], "dog.jpg", { type: "image/jpeg" });
  const input = q("website-photo-file");
  await act(async () => {
    Object.defineProperty(input, "files", { value: [file] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
  expect(q("website-photo-upload").disabled).toBe(true);
  await type("website-photo-new-alt", "A beagle asleep on a cot");
  expect(q("website-photo-upload").disabled).toBe(false);
  api.post.mockResolvedValueOnce({ data: { id: "p1", filename: "dog.jpg", alt: "A beagle asleep on a cot", used_on: [], sizes: {} } });
  await act(async () => { q("website-photo-upload").closest("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await flush();
  const [url, body] = api.post.mock.calls.find((c) => c[0] === "/admin/website/photos");
  expect(url).toBe("/admin/website/photos");
  expect(body).toMatchObject({ filename: "dog.jpg", alt: "A beagle asleep on a cot", decorative: false });
  expect(q("website-photo-p1")).not.toBeNull();
  close();
});

test("the launch switch starts off and saving sends it with the redirects", async () => {
  const { close } = await mount();
  await click("website-tab-settings");
  expect(q("website-settings-indexable").checked).toBe(false);
  await click("website-settings-save");
  const [url, body] = api.put.mock.calls.find((c) => c[0] === "/admin/website/config");
  expect(url).toBe("/admin/website/config");
  expect(body.site_noindex).toBe(true);
  expect(body.redirects).toEqual([{ from: "/test", to: "/", permanent: true }]);
  close();
});

describe("helpers", () => {
  test("links follow the server's rule", () => {
    ["https://sithappens.app", "/dog-daycare", "#faq", "tel:330-978-5575", "book:boarding", "action:call"].forEach((h) => expect(hrefProblem(h)).toBe(""));
    ["javascript:alert(1)", "http://x.com", "//evil.com", "", "data:text/html,x"].forEach((h) => expect(hrefProblem(h)).not.toBe(""));
  });
  test("section ids are unique and new sections have the right shape", () => {
    expect(newSectionId("faq", [{ id: "faq" }, { id: "faq-2" }])).toBe("faq-3");
    expect(blankSection("pricing", []).service).toBe("daycare");
    expect(blankSection("steps", []).items).toHaveLength(1);
  });
  test("move stays in bounds", () => {
    expect(move([1, 2, 3], 0, 1)).toEqual([2, 1, 3]);
    expect(move([1, 2, 3], 0, -1)).toEqual([1, 2, 3]);
  });
  test("unknown placeholders are found in any text field", () => {
    const c = CONTENT();
    c.sections[0].items = [{ title: "Q", body: "{{nope}}" }];
    expect(unknownTokens(pageTexts(c).join(" "), TOKENS)).toEqual(["nope"]);
    expect(statusOf({ never_edited: true }).label).toBe("Starter copy");
  });
});
