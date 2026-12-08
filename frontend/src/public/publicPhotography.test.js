/**
 * /photography — the public Pet Photography page.
 *
 * Mounted with the real site shell and the server faked. What these pin:
 *   - a visitor sees each session type with its price, how it is paid, when
 *     the gallery comes and the notice that images and prints are separate;
 *   - "Book" sends them to sign in and then straight into that session type's
 *     booking (staff are sent to the studio workspace instead);
 *   - showcase photos and covers are real images from the public picture
 *     addresses, never embedded frames;
 *   - seasonal specials link to their own booking page;
 *   - sections with nothing to show are simply absent, and a failed read still
 *     leaves a page someone can use;
 *   - the FAQ uses the studio's own numbers and wording.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn() },
  API_BASE: "/api",
  formatErr: (d) => (typeof d === "string" ? d : ""),
}));
jest.mock("../lib/auth", () => ({ useAuth: jest.fn() }));

const { api } = require("../lib/api");
const { useAuth } = require("../lib/auth");
const { _resetPublicSiteCacheForTests } = require("./publicSite");
const { _resetPublicEventsCacheForTests } = require("./publicEvents");
const PublicPhotography = require("./PublicPhotography").default;
const { photoBookHref, sessionFacts, specialDates } = require("./PublicPhotography");

global.IS_REACT_ACT_ENVIRONMENT = true;

const SITE = { phone: "(330) 555-0100", email: "hello@example.com", address_line: "1 Main St", city: "Warren", state: "OH", zip: "44481" };
const FEE = { base_price: 50, included_pets: 1, max_pets: 2, extra_pet_fee: 15, pay_when: "online", gallery_delivery_days: null, location: "Studio B",
  notice: "The session fee covers your session. Digital images and prints are not included.", payment: { short: "Pay online to book" } };
const STUDIO = { gallery_days: 10, fee_notice: "The session fee covers your session. Prints are not included." };
const TYPE = { id: "s1", name: "Standard Studio Portrait", description: "A calm studio session.", base_price: 50, duration_minutes: 30,
  kind_label: "Studio portraits", session_fee: FEE, cover_version: "ab12cd34" };
const OLDER = { id: "s9", name: "Outdoor Adventure", description: "", base_price: 120, duration_minutes: 60, kind_label: "", session_fee: null, cover_version: null };
const PHOTOS = [{ id: "p1", title: "Bella in the leaves", caption: "Autumn mini" }, { id: "p2", title: "", caption: "" }];
const SPECIAL = { slug: "santa-paws", name: "Santa Paws", headline: "Holiday portraits", location_name: "Sit Happens", first_date: "2031-12-06",
  last_date: "2031-12-14", days: 4, booking_open: true, has_hero_image: true, hero_version: "ff00aa11" };

let container, root, page, specials;
const q = (id) => container.querySelector(`[data-testid="${id}"]`);
const flush = () => act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });

async function mount() {
  act(() => root.render(
    <MemoryRouter initialEntries={["/photography"]}>
      <Routes><Route path="/photography" element={<PublicPhotography />} /><Route path="*" element={<p>elsewhere</p>} /></Routes>
    </MemoryRouter>,
  ));
  await flush();
}

beforeEach(() => {
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  page = { session_types: [TYPE, OLDER], photos: PHOTOS, studio: STUDIO };
  specials = [SPECIAL];
  _resetPublicSiteCacheForTests();
  _resetPublicEventsCacheForTests();
  useAuth.mockReturnValue({ user: false });
  api.get.mockReset();
  api.get.mockImplementation((url) => {
    if (url === "/public/site") return Promise.resolve({ data: { site: SITE, business_hours: {}, photography_page: { headline: "Portraits with personality." } } });
    if (url === "/public/photography") return page ? Promise.resolve({ data: page }) : Promise.reject(new Error("offline"));
    if (url === "/public/photo-specials") return Promise.resolve({ data: { specials } });
    return Promise.resolve({ data: {} });
  });
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

test("a visitor sees each session type with its price, how it is paid and what the fee leaves out", async () => {
  await mount();
  expect(q("site-photo-hero").textContent).toMatch(/Portraits with personality\./);
  const card = q("site-photo-service-s1");
  expect(q("site-photo-service-price-s1").textContent).toBe("$50.00 · +$15.00 each extra pet");
  expect(card.textContent).toMatch(/Studio portraits/);
  expect(card.textContent).toMatch(/30 minutes/);
  expect(card.textContent).toMatch(/Up to 2 pets/);
  expect(card.textContent).toMatch(/Pay online to book/);
  expect(card.textContent).toMatch(/Private gallery in about 10 days/);
  expect(card.textContent).toMatch(/Studio B/);
  expect(q("site-photo-service-notice-s1").textContent).toMatch(/prints are not included/);
  expect(q("site-photo-service-cover-s1").getAttribute("src")).toBe("/api/public/photography/covers/s1?v=ab12cd34");
  // An older session type with no fee of its own: its price, paid at the visit, and no cover.
  expect(q("site-photo-service-price-s9").textContent).toBe("$120.00");
  expect(q("site-photo-service-s9").textContent).toMatch(/Paid at your visit/);
  expect(q("site-photo-service-cover-s9")).toBeNull();
  expect(q("site-photo-service-notice-s9")).toBeNull();
});

test("a cover is cut around the part the owner chose, and around the middle when none was chosen", async () => {
  await mount();
  expect(q("site-photo-service-cover-s1").style.objectPosition).toBe("");
  act(() => root.unmount());
  container.remove();
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  _resetPublicSiteCacheForTests();
  page = { session_types: [{ ...TYPE, cover_focus: { x: 20, y: 80 } }, OLDER], photos: PHOTOS, studio: STUDIO };
  await mount();
  expect(q("site-photo-service-cover-s1").style.objectPosition).toBe("20% 80%");
});

test("session types are listed under their groups, in the server's order, with the pricing note", async () => {
  const type = (id, name, category, more = {}) => ({ ...TYPE, id, name, category, cover_version: null, eligibility_note: "", ...more });
  page = { photos: [], studio: STUDIO,
    categories: [{ key: "studio", label: "Studio Portraits" }, { key: "outdoor_action", label: "Outdoor & Action" }, { key: "special_memories", label: "Special Memories" }],
    session_types: [type("a", "The Sit Pretty Session", "studio"), type("b", "The Top Dog Experience", "studio"), type("c", "Paws in the Wild", "outdoor_action"),
      type("d", "The Graduate", "special_memories", { eligibility_note: "For dogs who have completed a Sit Happens training program." })] };
  await mount();
  const groups = [...container.querySelectorAll('[data-testid^="site-photo-group-"]')];
  expect(groups.map((g) => g.dataset.testid)).toEqual(["site-photo-group-studio", "site-photo-group-outdoor_action", "site-photo-group-special_memories"]);
  expect(groups.map((g) => g.querySelector("h3").textContent)).toEqual(["Studio Portraits", "Outdoor & Action", "Special Memories"]);
  expect([...groups[0].querySelectorAll("h4")].map((h) => h.textContent)).toEqual(["The Sit Pretty Session", "The Top Dog Experience"]);
  expect(groups[1].querySelectorAll("article")).toHaveLength(1);
  // Who a graduates-only session is for is said on its card, and only there.
  expect(q("site-photo-service-eligibility-d").textContent).toMatch(/completed a Sit Happens training program/);
  expect(q("site-photo-service-eligibility-a")).toBeNull();
  expect(q("site-photo-price-notice").textContent).toMatch(/All listed prices are photography session fees\..*purchased separately through ShootProof\./);
  expect(q("site-photo-specials").textContent).toMatch(/Seasonal Events/);
});

test("a group with no session types is not drawn, and an older answer with no groups still lists everything", async () => {
  page = { session_types: [TYPE, OLDER], photos: PHOTOS, studio: STUDIO };   // no `categories`, no `category` on the types
  await mount();
  const groups = [...container.querySelectorAll('[data-testid^="site-photo-group-"]')];
  expect(groups.map((g) => g.dataset.testid)).toEqual(["site-photo-group-studio"]);
  expect(groups[0].querySelectorAll("article")).toHaveLength(2);
});

test("Photography Collections shows the photography packs the public Shop shows, and nothing when the Shop is off", async () => {
  await mount();
  expect(q("site-photo-collections")).toBeNull();   // the public Shop answered with nothing

  act(() => root.unmount());
  container.remove();
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  _resetPublicSiteCacheForTests();
  const base = api.get.getMockImplementation();
  api.get.mockImplementation((url) => (url === "/public/shop/catalog"
    ? Promise.resolve({ data: { items: [{ kind: "credit_pack", id: "pk1", service_type: "photography", name: "From Paws to Grown", qty: 3, effective_price: 125 },
      { kind: "credit_pack", id: "pk2", service_type: "boarding", name: "5 Nights", qty: 5, effective_price: 250 }] } })
    : base(url)));
  page = { session_types: [{ ...TYPE, name: "The Sit Pretty Session", session_fee: { ...FEE, accepts_credit: true } }, OLDER], photos: PHOTOS, studio: STUDIO };
  await mount();
  expect(q("site-photo-collections").textContent).toMatch(/Photography Collections/);
  expect(q("site-photo-pack-pk2")).toBeNull();
  expect(q("site-photo-pack-price-pk1").textContent).toBe("$125.00 · 3 sessions");
  expect(q("site-photo-pack-saves-pk1").textContent).toBe("Regular value $150.00 · Save $25.00");
  expect(q("site-photo-pack-buy-pk1").getAttribute("href")).toBe("/shop/item/credit_pack/pk1");
});

test("Book sends a visitor to sign in and then into that session type; staff go to the studio", async () => {
  await mount();
  expect(q("site-photo-book").getAttribute("href")).toBe("/portal?view=photography");
  expect(q("site-photo-book").textContent).toMatch(/Book a photo session/);
  expect(q("site-photo-service-book-s1").getAttribute("href")).toBe("/portal?view=photography&book=s1");
  expect(photoBookHref({ role: "client" }, "s1")).toBe("/portal?view=photography&book=s1");
  expect(photoBookHref({ role: "admin" }, "s1")).toBe("/admin/photography");
  expect(photoBookHref({ role: "employee" })).toBe("/admin/photography");
});

test("showcase photos are real images that open larger; specials link to their own page", async () => {
  await mount();
  const tiles = [...q("site-photo-showcase").querySelectorAll("img")];
  expect(tiles.map((t) => t.getAttribute("src"))).toEqual(["/api/public/photography/photos/p1", "/api/public/photography/photos/p2"]);
  expect(tiles[0].getAttribute("alt")).toBe("Bella in the leaves");
  expect(tiles[1].getAttribute("alt")).toBeTruthy();           // an untitled photo still has words for a screen reader
  expect(container.querySelector("iframe")).toBeNull();

  expect(q("site-photo-lightbox")).toBeNull();
  await act(async () => { q("site-photo-showcase-p1").click(); });
  expect(q("site-photo-lightbox").textContent).toMatch(/Autumn mini/);
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })); });
  expect(q("site-photo-lightbox").querySelector("img").getAttribute("src")).toBe("/api/public/photography/photos/p2");
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(q("site-photo-lightbox")).toBeNull();

  const special = q("site-photo-special-santa-paws");
  expect(special.textContent).toMatch(/Santa Paws/);
  expect(special.textContent).toMatch(/Holiday portraits/);
  expect(special.querySelector("img").getAttribute("src")).toBe("/api/public/photo-specials/santa-paws/hero?v=ff00aa11");
  expect(q("site-photo-special-open-santa-paws").getAttribute("href")).toBe("/photo-specials/santa-paws");
  expect(q("site-photo-special-open-santa-paws").textContent).toMatch(/Pick your time/);
});

test("the FAQ uses the studio's own numbers and tells a visitor they need an account", async () => {
  await mount();
  const faq = q("site-photo-faq").textContent;
  expect(faq).toMatch(/Prints are not included/);
  expect(faq).toMatch(/within 10 days/);
  expect(faq).toMatch(/paid for on ShootProof, not in this app/);
  expect(faq).toMatch(/Do I need an account to book\?/);
  expect(q("site-photo-how").querySelectorAll("li")).toHaveLength(4);
});

test("sections with nothing to show are absent, and a failed read still leaves a usable page", async () => {
  page = { session_types: [], photos: [], studio: STUDIO };
  specials = [];
  await mount();
  expect(q("site-photo-showcase")).toBeNull();
  expect(q("site-photo-specials")).toBeNull();
  expect(q("site-photo-see-sessions")).toBeNull();
  expect(q("site-photo-packages").textContent).toMatch(/Session options and pricing are shared when you book/);
  act(() => root.unmount());
  root = createRoot(container);
  page = null;                                    // the read fails
  await mount();
  expect(q("site-photo-book").getAttribute("href")).toBe("/portal?view=photography");
  expect(q("site-photo-packages").textContent).toMatch(/shared when you book/);
  expect(q("site-photo-faq").textContent).toMatch(/A little while after your session/);
});

test("a signed-in client is offered booking, not sign-in words; the small helpers say what they should", async () => {
  useAuth.mockReturnValue({ user: { role: "client", name: "Sarah" } });
  await mount();
  expect(q("site-photo-book").textContent).toMatch(/Book a session/);
  expect(sessionFacts(OLDER, STUDIO).map((f) => f.text)).toEqual(["60 minutes", "Paid at your visit"]);
  expect(sessionFacts({ ...TYPE, session_fee: { ...FEE, gallery_delivery_days: 5, max_pets: 1, location: "" } }, STUDIO).map((f) => f.text))
    .toEqual(["30 minutes", "Pay online to book", "Private gallery in about 5 days"]);
  expect(sessionFacts({ ...TYPE, session_fee: { ...FEE, available_words: "Mon, Dec 1 to Sat, Dec 20" } }, STUDIO)[0].text).toBe("Offered Mon, Dec 1 to Sat, Dec 20");
  expect(specialDates({ first_date: "2031-12-06", last_date: "2031-12-06" })).not.toMatch(/ to /);
  expect(specialDates(SPECIAL)).toMatch(/ to /);
});
