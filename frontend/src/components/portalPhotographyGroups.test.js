/* The client's Photography page: session types in groups.
 *
 * Mounted with the server faked. What these pin:
 *   - session types sit under their groups, in the owner's order inside each,
 *     and a group with nothing in it is not drawn;
 *   - the pricing note is shown with them;
 *   - a training-graduates session type says who it is for; a client with no
 *     graduate dog is told so and is NOT given a Book button, one with a
 *     graduate dog is;
 *   - Seasonal Events lists the Photo Specials still ahead, and is not drawn
 *     when there are none.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import PortalPhotography from "./PortalPhotography";

jest.mock("../lib/api", () => ({ api: { get: jest.fn(), post: jest.fn() }, API_BASE: "/api" }));
jest.mock("./photography/MyPhotoGalleries", () => () => null);
jest.mock("./photography/MyPhotoSessions", () => ({ __esModule: true, default: () => null, PhotoFaq: () => null }));
jest.mock("./video/VideoBookModal", () => ({ payForVideoSession: jest.fn() }));

const { api } = require("../lib/api");
global.IS_REACT_ACT_ENVIRONMENT = true;

const fee = (more = {}) => ({ base_price: 50, included_pets: 1, max_pets: 2, extra_pet_fee: 15, pay_when: "online", payment: { short: "Pay online to book" },
  eligibility: "anyone", eligibility_note: "", ...more });
const svc = (id, name, photo_category, photo_display_order, base_price, more = {}) => ({ id, name, service_type: "photography", active: true, base_price,
  duration_minutes: 30, description: `${name} description`, photo_category, photo_display_order, session_fee: fee({ base_price }), ...more });
const GRADUATES = { eligibility: "training_graduates", eligibility_note: "For dogs who have completed a Sit Happens training program.", extra_pet_fee: 0, max_pets: 1 };

let host, root, specials;
const q = (id) => host.querySelector(`[data-testid="${id}"]`);
const flush = () => act(async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); });

async function mount(services, onBookSession = jest.fn()) {
  await act(async () => { root.render(<PortalPhotography pubSettings={{}} client={{}} services={services} onBookSession={onBookSession} />); });
  await flush();
  return onBookSession;
}

beforeEach(() => {
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  specials = [];
  api.get.mockReset();
  api.get.mockImplementation((url) => {
    if (url === "/public/photo-specials") return Promise.resolve({ data: { specials } });
    return Promise.resolve({ data: [] });
  });
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

test("session types sit under their groups, in the owner's order, with the pricing note", async () => {
  // Given in the order GET /services returns them: by name.
  await mount([
    svc("bash", "The Barkday Bash", "special_memories", 20, 75), svc("paws", "Paws in the Wild", "outdoor_action", 10, 100),
    svc("sit", "The Sit Pretty Session", "studio", 0, 50), svc("top", "The Top Dog Experience", "studio", 10, 90),
    svc("bond", "The Unbreakable Bond", "studio", 20, 100), svc("zoom", "The Zoomies Session", "outdoor_action", 20, 85),
    svc("old", "An older session type"),   // no group from the server: still shown, in the first group
  ]);
  const groups = [...host.querySelectorAll('[data-testid^="photography-group-"]')];
  expect(groups.map((g) => g.dataset.testid)).toEqual(["photography-group-studio", "photography-group-outdoor_action", "photography-group-special_memories"]);
  const cards = (g) => [...g.querySelectorAll('[data-testid^="photography-package-price-"]')].map((p) => p.dataset.testid.replace("photography-package-price-", ""));
  expect(cards(groups[0])).toEqual(["old", "sit", "top", "bond"]);
  expect(cards(groups[1])).toEqual(["paws", "zoom"]);
  expect(cards(groups[2])).toEqual(["bash"]);
  expect(groups[1].textContent).toMatch(/^Outdoor & Action/);
  expect(q("photography-price-notice").textContent).toMatch(/All listed prices are photography session fees\..*purchased separately through ShootProof\./);
  expect(q("photography-package-price-top").textContent).toBe("$90.00 · +$15.00 each extra pet");
  expect(q("photography-seasonal-section")).toBeNull();   // no Photo Specials ahead
});

test("a training-graduates session is only offered to a client with a dog that has graduated", async () => {
  const graduate = (dogIds) => svc("grad", "The Graduate", "special_memories", 30, 25, { session_fee: fee({ base_price: 25, ...GRADUATES }), photo_eligible_dog_ids: dogIds });

  // No graduate in the family: told who it is for and why they can't book it yet, with no button to press.
  await mount([graduate([]), svc("sit", "The Sit Pretty Session", "studio", 0, 50)]);
  expect(q("photography-package-eligibility-grad").textContent).toMatch(/completed a Sit Happens training program/);
  expect(q("photography-package-not-yet-grad").textContent).toMatch(/once your dog has graduated/);
  expect(q("photography-book-package-grad")).toBeNull();
  expect(q("photography-book-package-sit")).not.toBeNull();        // every other session type is untouched
  expect(q("photography-package-eligibility-sit")).toBeNull();

  // One graduate: it is bookable, and it opens that session type.
  act(() => root.unmount()); host.remove();
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  const onBook = await mount([graduate(["dog-1"])]);
  expect(q("photography-package-not-yet-grad")).toBeNull();
  await act(async () => { q("photography-book-package-grad").click(); });
  expect(onBook).toHaveBeenCalledWith("grad");
});

test("Seasonal Events lists the Photo Specials still ahead", async () => {
  specials = [{ slug: "santa-paws", name: "Santa Paws", headline: "Holiday portraits", location_name: "Sit Happens", first_date: "2031-12-06",
    last_date: "2031-12-14", booking_open: true, has_hero_image: true, hero_version: "ff00aa11" }];
  await mount([svc("sit", "The Sit Pretty Session", "studio", 0, 50)]);
  const card = q("photography-special-santa-paws");
  expect(q("photography-seasonal-section").textContent).toMatch(/Seasonal Events/);
  expect(card.textContent).toMatch(/Santa Paws/);
  expect(card.textContent).toMatch(/Holiday portraits/);
  expect(card.querySelector("img").getAttribute("src")).toBe("/api/public/photo-specials/santa-paws/hero?v=ff00aa11");
  expect(q("photography-special-open-santa-paws").getAttribute("href")).toBe("/photo-specials/santa-paws");
  expect(q("photography-special-open-santa-paws").textContent).toMatch(/Pick your time/);
});

test("Photography Collections lists the photography packs, says what one saves, and opens it in the Shop", async () => {
  api.get.mockImplementation((url) => {
    if (url === "/shop/catalog") return Promise.resolve({ data: { items: [
      { kind: "credit_pack", id: "pk1", service_type: "photography", name: "From Paws to Grown", qty: 3, effective_price: 125, description: "Three sessions as they grow." },
      { kind: "credit_pack", id: "pk2", service_type: "daycare", name: "10 Daycare Days", qty: 10, effective_price: 300 }] } });
    return Promise.resolve({ data: [] });
  });
  const onOpenPack = jest.fn();
  const sit = svc("sit", "The Sit Pretty Session", "studio", 0, 50, { session_fee: fee({ base_price: 50, accepts_credit: true, credit_covers: 50 }) });
  await act(async () => { root.render(<PortalPhotography pubSettings={{}} client={{ photography_credits: 2 }} services={[sit, svc("top", "The Top Dog Experience", "studio", 10, 90)]} onBookSession={jest.fn()} onOpenPack={onOpenPack} />); });
  await flush();
  expect(q("photography-collections-section").textContent).toMatch(/Photography Collections/);
  expect(q("photography-pack-pk2")).toBeNull();                       // a daycare pack is not a photography collection
  expect(q("photography-pack-price-pk1").textContent).toBe("$125.00 · 3 sessions");
  expect(q("photography-pack-saves-pk1").textContent).toBe("Regular value $150.00 · Save $25.00");
  expect(q("photography-pack-pk1").textContent).toMatch(/Each credit pays for: The Sit Pretty Session\./);
  expect(q("photography-credits-left").textContent).toMatch(/You have 2 photo session credits to use/);
  await act(async () => { q("photography-pack-buy-pk1").click(); });
  expect(onOpenPack).toHaveBeenCalledWith(expect.objectContaining({ id: "pk1" }));
});

test("with no photography pack on sale there is no Collections section", async () => {
  await mount([svc("sit", "The Sit Pretty Session", "studio", 0, 50)]);
  expect(q("photography-collections-section")).toBeNull();
});
