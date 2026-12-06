/* Photo Specials — more than one dog in a portrait, and how a special went.
 *
 * Mounted. What these pin:
 *   - "one dog per appointment" stays the rule unless the owner turns on
 *     "a family may bring more than one dog" for that special;
 *   - when it is on, the form asks for the other dogs' names, the review
 *     names them, and they are sent with the ONE reservation;
 *   - the desk's numbers strip shows the server's counts as they are, and
 *     only says "bought photos" or "day passed" when there is something to say.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import PublicPhotoSpecial from "./PublicPhotoSpecial";
import { SpecialStats } from "../screens/PhotoSpecials";

jest.mock("../lib/api", () => ({ api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() }, formatErr: (e) => String(e || "") }));
jest.mock("./PublicSiteShell", () => ({ __esModule: true, default: ({ children }) => <div>{children}</div> }));
jest.mock("react-router-dom", () => ({ ...jest.requireActual("react-router-dom"), useParams: () => ({ slug: "santa-paws" }) }));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../lib/useConfirm", () => ({ useConfirm: () => jest.fn(async () => true), usePromptDialog: () => jest.fn() }));

const { api } = require("../lib/api");
global.IS_REACT_ACT_ENVIRONMENT = true;
beforeAll(() => { Element.prototype.scrollIntoView = jest.fn(); });

const DAY = "2031-12-06";
const SPECIAL = { id: "ps1", name: "Santa Paws", slug: "santa-paws", booking_open: true, dates: [DAY], slot_minutes: 15, packages: [], what_to_expect: [] };
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });

async function mount(special) {
  api.get.mockReset(); api.post.mockReset();
  api.get.mockImplementation((url) => {
    if (url === "/public/photo-specials/santa-paws") return Promise.resolve({ data: special });
    if (url === "/public/photo-specials/santa-paws/availability") return Promise.resolve({ data: { closed: false, slots: [{ time: "10:00", available: true }] } });
    return Promise.resolve({ data: {} });
  });
  api.post.mockResolvedValue({ data: { ok: true, reservation: { booking_id: "b1", date: DAY, time: "10:00", dog_name: "Biscuit", status: "approved" } } });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(<MemoryRouter><PublicPhotoSpecial /></MemoryRouter>); });
  await flush();
  const q = (id) => host.querySelector(`[data-testid="${id}"]`);
  const click = async (id) => { await act(async () => { q(id).click(); }); await flush(); };
  const type = async (id, value) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(q(id), value);
    q(id).dispatchEvent(new Event("input", { bubbles: true }));
  });
  const toDetails = async () => {
    await click(`photo-special-date-${DAY}`);
    await click("photo-special-slot-10:00");
    await type("photo-special-first-name", "Sam");
    await type("photo-special-phone", "330-555-0101");
    await type("photo-special-email", "sam@example.com");
    await type("photo-special-dog-name", "Biscuit");
  };
  return { q, click, type, toDetails, text: () => host.textContent || "", cleanup: () => { act(() => root.unmount()); host.remove(); } };
}

test("one dog per appointment stays the rule unless the special allows more", async () => {
  const v = await mount(SPECIAL);
  await v.toDetails();
  expect(v.q("photo-special-other-dogs")).toBeNull();
  expect(v.text()).toMatch(/One dog per appointment/);
  await v.click("photo-special-to-review");
  await v.click("photo-special-reserve");
  expect(api.post.mock.calls[0][1].other_dogs).toBe("");
  v.cleanup();
});

test("a special that allows it asks for the other dogs and sends them with the one reservation", async () => {
  const v = await mount({ ...SPECIAL, allow_other_dogs: true });
  await v.toDetails();
  expect(v.text()).not.toMatch(/One dog per appointment/);
  expect(v.text()).toMatch(/Your own dogs can share one portrait/);
  await v.type("photo-special-other-dogs", "Max and Coco");
  await v.click("photo-special-to-review");
  expect(v.q("photo-special-step-review").textContent).toMatch(/Biscuit with Max and Coco/);
  await v.click("photo-special-reserve");
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post.mock.calls[0][0]).toBe("/public/photo-specials/santa-paws/reserve");
  expect(api.post.mock.calls[0][1]).toMatchObject({ date: DAY, time: "10:00", dog_name: "Biscuit", other_dogs: "Max and Coco" });
  v.cleanup();
});

test("the numbers strip shows the server's counts and only says what there is to say", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const stats = { reserved: 12, came: 8, no_show: 1, cancelled: 2, still_to_come: 0, unmarked: 1, orders: 6, revenue: 310.5, orders_unpaid: 1, came_and_bought: 5 };
  await act(async () => { root.render(<SpecialStats stats={stats} />); });
  const q = (id) => host.querySelector(`[data-testid="${id}"]`);
  expect(q("photo-special-stats").textContent).toMatch(/Reserved12Came8Still to come0No-shows1Cancelled2Photo orders6Photo sales\$310\.50/);
  expect(q("photo-special-stats-bought").textContent).toMatch(/5 of the 8 who came bought photos\. 1 order is not paid yet\./);
  expect(q("photo-special-stats-unmarked").textContent).toMatch(/1 reservation's day has passed/);
  await act(async () => { root.render(<SpecialStats stats={{ ...stats, came: 0, unmarked: 0, orders_unpaid: 0 }} />); });
  expect(q("photo-special-stats-bought")).toBeNull();
  expect(q("photo-special-stats-unmarked")).toBeNull();
  act(() => root.unmount()); host.remove();
});
