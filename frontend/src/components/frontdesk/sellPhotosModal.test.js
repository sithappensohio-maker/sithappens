/* Front Desk → "Sell photos".
 *
 * Mounted with the server faked. What these pin:
 *   - a Photo Special opens on TODAY's appointments (a cancelled one is left
 *     out), each with what was already bought;
 *   - "Sell photos" on a row starts an order already filled in from that
 *     reservation, every dog included, and saves it to the special's own
 *     photo-order route tied to that booking;
 *   - paying it is the special's own checkout; cash opens the drawer with the
 *     server's token and the row then shows the order;
 *   - an event opens its orders (searching registrations), with no gallery
 *     controls at the desk;
 *   - with two things on, staff pick which; one with no price list says so;
 *   - one list failing to load does not hide the other.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import SellPhotosModal from "./SellPhotosModal";
import { loadPhotoSalesToday, reservationMatches } from "../../lib/photoDesk";

jest.mock("../../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() },
  formatErr: (e) => (typeof e === "string" ? e : ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../../lib/posAgent", () => ({ openDrawer: jest.fn(() => Promise.resolve({ ok: true })), printReceipt: jest.fn(() => Promise.resolve({ ok: true })) }));

const { api } = require("../../lib/api");
const posAgent = require("../../lib/posAgent");
global.IS_REACT_ACT_ENVIRONMENT = true;

const DAY = "2031-12-10";
const PACKAGES = [{ key: "three", name: "3 Edited Digitals", price: 30, digitals: 3, print: "" }];
const SPECIAL = { kind: "special", id: "sp1", name: "Santa Paws", date: DAY, packages: 1, booked: 2 };
const EVENT = { kind: "event", id: "ev1", name: "Trunk or Treat", date: DAY, packages: 1 };
const RES = (over) => ({ booking_id: "b1", date: DAY, time: "09:00", dog_name: "Biscuit", other_dogs: "Max", client_id: "c1",
  client_name: "Sam Tester", client_email: "sam@example.com", client_phone: "3305550101", status: "approved", photo_orders: [], ...over });
const ORDER = { id: "o1", order_number: "SAN-P0001", primary_contact: "Sam Tester", email: "sam@example.com", package_name: "3 Edited Digitals",
  qty: 1, list_total: 30, status: "ordered", booking_id: "b1" };

let reservations, orders, special;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => { if (!q(id)) throw new Error(`no ${id}`); await act(async () => { q(id).click(); }); await settle(); };
const type = async (id, value) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(q(id), value);
    q(id).dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
};

let host, root;
async function mount(places, can = () => true) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<SellPhotosModal places={places} can={can} onClose={() => {}} />); });
  await settle();
}
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = null; });
beforeEach(() => {
  reservations = [RES(), RES({ booking_id: "b2", time: "09:15", dog_name: "Clover", other_dogs: "", client_name: "Robin Vale", status: "cancelled" })];
  orders = [];
  special = { id: "sp1", name: "Santa Paws", photos_title: "Santa Paws Portraits", photo_packages: PACKAGES };
  [api.get, api.post, posAgent.openDrawer, posAgent.printReceipt].forEach((m) => m.mockClear());
  api.get.mockImplementation((url, opts) => {
    if (url === "/admin/photo-specials/sp1/reservations") {
      const day = opts?.params?.date;
      return Promise.resolve({ data: { special, reservations: reservations.filter((r) => !day || r.date === day) } });
    }
    if (url === "/admin/events/ev1") return Promise.resolve({ data: { event: { id: "ev1", name: "Trunk or Treat", photo_packages: PACKAGES } } });
    if (url.endsWith("/photo-orders/summary")) return Promise.resolve({ data: { orders: orders.length, revenue: 0, unpaid: orders.length, to_send: 0, sent: 0, prints_pending: 0 } });
    if (url.endsWith("/photo-orders")) return Promise.resolve({ data: { orders, count: orders.length } });
    return Promise.resolve({ data: {} });
  });
  api.post.mockImplementation((url) => {
    if (url === "/admin/photo-specials/sp1/photo-orders") {
      orders = [ORDER];
      reservations = [RES({ photo_orders: [{ id: "o1", order_number: "SAN-P0001", package_name: "3 Edited Digitals", qty: 1, status: "ordered" }] }), reservations[1]];
      return Promise.resolve({ data: { order: ORDER, summary: {} } });
    }
    if (url.endsWith("/preview")) return Promise.resolve({ data: { subtotal: 30, tax_amount: 2.03, total: 32.03 } });
    if (url.endsWith("/checkout")) {
      reservations = [RES({ photo_orders: [{ id: "o1", order_number: "SAN-P0001", package_name: "3 Edited Digitals", qty: 1, status: "paid" }] }), reservations[1]];
      return Promise.resolve({ data: { order: { ...ORDER, status: "paid", receipt_number: "R-77", total: 32.03 }, summary: {},
        pos: { pos_sale_id: "s1", pos_open_drawer_token: "tok-drawer", pos_print_receipt_token: null } } });
    }
    return Promise.resolve({ data: {} });
  });
});

test("a special opens on today's appointments and sells from the reservation through its own routes", async () => {
  await mount([SPECIAL]);
  expect(q("sell-photos-title").textContent).toBe("Sell photos — Santa Paws");
  expect(q("sell-photos-places")).toBeNull();                                  // one thing on: nothing to choose
  expect(api.get).toHaveBeenCalledWith("/admin/photo-specials/sp1/reservations", { params: { date: DAY } });
  expect(q("sell-photos-row-b1").textContent).toMatch(/9:00 AM.*Biscuit \+ Max.*Sam Tester/);
  expect(q("sell-photos-row-b2")).toBeNull();                                  // cancelled
  expect(q("sell-photos-today").textContent).toMatch(/Today's appointments \(1\)/);

  await click("sell-photos-order-b1");
  expect(q("photo-order-name").value).toBe("Sam Tester");
  expect(q("photo-order-email").value).toBe("sam@example.com");
  expect(q("photo-order-dogs").value).toBe("Biscuit, Max");
  expect(q("photo-order-linked")).not.toBeNull();
  await click("photo-order-package-three");
  await click("photo-order-create");
  const made = api.post.mock.calls.find((c) => c[0] === "/admin/photo-specials/sp1/photo-orders");
  expect(made[1]).toMatchObject({ booking_id: "b1", client_id: "c1", primary_contact: "Sam Tester", email: "sam@example.com",
    dogs: ["Biscuit", "Max"], package_key: "three", qty: 1 });
  // Saved: the row shows the order, and the payment window is up with the register's total.
  expect(q("sell-photos-row-order-o1").textContent).toMatch(/SAN-P0001 · 3 Edited Digitals · Unpaid/);
  expect(q("photo-order-pay-total").textContent).toBe("$32.03");

  await type("photo-order-tendered", "40");
  expect(q("photo-order-change").textContent).toBe("Change due $7.97");
  await click("photo-order-pay-submit");
  const paid = api.post.mock.calls.find((c) => c[0] === "/admin/photo-specials/sp1/photo-orders/o1/checkout");
  expect(paid[1].tenders).toEqual([{ method: "cash", amount: 32.03, tendered_amount: 40, notes: null }]);
  expect(posAgent.openDrawer).toHaveBeenCalledWith("tok-drawer");               // cash: the drawer opens
  expect(posAgent.printReceipt).not.toHaveBeenCalled();                        // no print token, no print
  expect(q("sell-photos-row-order-o1").textContent).toMatch(/Paid/);
  expect(q("photo-change-due").textContent).toMatch(/\$7\.97/);
});

test("someone who may not take payments can start the order but is not offered the payment", async () => {
  await mount([SPECIAL], (perm) => perm !== "take_payments");
  await click("sell-photos-order-b1");
  await click("photo-order-package-three");
  await click("photo-order-create");
  expect(q("photo-order-pay")).toBeNull();
  expect(q("photo-order-pay-o1")).toBeNull();
});

test("an event opens its orders, and with two things on staff pick which", async () => {
  await mount([SPECIAL, EVENT]);
  expect(q("sell-photos-place-sp1").getAttribute("aria-pressed")).toBe("true");
  await click("sell-photos-place-ev1");
  expect(q("sell-photos-title").textContent).toBe("Sell photos — Trunk or Treat");
  expect(api.get).toHaveBeenCalledWith("/admin/events/ev1");
  expect(q("sell-photos-today")).toBeNull();
  expect(q("photo-order-add")).not.toBeNull();
  expect(api.get).toHaveBeenCalledWith("/admin/events/ev1/photo-orders", expect.anything());
  expect(host.querySelector('[data-testid^="shared-gallery"]')).toBeNull();    // gallery emails stay on the Events screen
});

test("a special with nobody booked today or no price list says so plainly", async () => {
  reservations = [];
  special = { ...special, photo_packages: [] };
  await mount([SPECIAL]);
  expect(q("sell-photos-none-today").textContent).toMatch(/Nobody is booked today.*New photo order/);
  expect(q("sell-photos-no-packages").textContent).toMatch(/Santa Paws has no photo packages yet/);
});

test("today's list is the server's two lists; one failing does not hide the other", async () => {
  api.get.mockImplementation((url) => {
    if (url === "/admin/photo-specials/today") return Promise.resolve({ data: { date: DAY, specials: [
      { special: { id: "sp1", name: "Santa Paws", packages: 3 }, date: DAY, booked_count: 4, timeline: [] }] } });
    if (url === "/admin/events/today") return Promise.resolve({ data: { date: DAY, events: [{ id: "ev1", name: "Trunk or Treat", packages: 7 }] } });
    return Promise.resolve({ data: {} });
  });
  expect(await loadPhotoSalesToday()).toEqual([
    { kind: "special", id: "sp1", name: "Santa Paws", date: DAY, packages: 3, booked: 4 },
    { kind: "event", id: "ev1", name: "Trunk or Treat", date: DAY, packages: 7 }]);
  api.get.mockImplementation((url) => (url === "/admin/events/today"
    ? Promise.resolve({ data: { date: DAY, events: [{ id: "ev1", name: "Trunk or Treat", packages: 7 }] } })
    : Promise.reject(new Error("down"))));
  expect((await loadPhotoSalesToday()).map((p) => p.id)).toEqual(["ev1"]);
  api.get.mockImplementation(() => Promise.resolve({ data: {} }));
  expect(await loadPhotoSalesToday()).toEqual([]);
});

test("the reservation search finds a second dog and never offers a cancelled reservation", () => {
  const found = reservationMatches([RES(), RES({ booking_id: "b2", dog_name: "Clover", other_dogs: "", status: "cancelled" })], "max");
  expect(found.map((m) => m.id)).toEqual(["b1"]);
  expect(found[0].fill).toEqual({ booking_id: "b1", client_id: "c1", primary_contact: "Sam Tester", email: "sam@example.com",
    phone: "3305550101", dogs: "Biscuit, Max" });
  expect(reservationMatches([RES({ status: "cancelled" })], "biscuit")).toEqual([]);
});
