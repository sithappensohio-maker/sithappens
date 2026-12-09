/* "OK to post their photos?" on event and Photo Special photo orders.
 *
 * Mounted with the server faked. What these pin:
 *   - each order says plainly whether its photos may be posted;
 *   - a reservation or registration that said yes brings the tick into a
 *     new order, and the order sends it;
 *   - Edit sends the answer only when it was changed;
 *   - event screens show the event wording, Photo Special screens their own;
 *   - the forms that ask (public event + Photo Special, walk-in, the
 *     registration window) send what was ticked.
 */
import fs from "fs";
import path from "path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { PhotoOrdersPanel, orderDetailChanges } from "./EventPhotosPanel";
import { PHOTO_USE_TEXT, photoUseKind, photoUseWords } from "../lib/photoUse";
import { orderFillFromReservation } from "../lib/photoDesk";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));

const { api } = require("../lib/api");
global.IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "/admin/photo-specials/sp1";
const ORDER = { primary_contact: "Pat Order", email: "pat@exmaple.com", phone: "", dogs: ["Biscuit"], notes: "", package_name: "3 Edited Digitals",
  qty: 1, total: 32.03, list_total: 30, receipt_number: "R1", print: "", digitals: 3, print_status: "none", refunded_amount: 0, delivery_link: "",
  waiting_for_photos: false, shot_ref: "0412", status: "paid" };
const YES = { ...ORDER, id: "o-yes", order_number: "NUM-P0001", photo_use_ok: true, photo_use: { given: true, by_role: "customer", at: "2031-05-06T15:00:00Z" } };
const NO = { ...ORDER, id: "o-no", order_number: "NUM-P0002", photo_use_ok: false };
const SUMMARY = { orders: 2, revenue: 64.06, unpaid: 0, waiting_photos: 0, to_send: 2, sent: 0, refunded: 0, prints_pending: 0 };
const PACKAGES = [{ key: "3-edited-digitals", name: "3 Edited Digitals", price: 30, digitals: 3 }];
const RESERVATION = { booking_id: "b1", client_id: "c1", client_name: "Pat Order", client_email: "pat@exmaple.com", client_phone: "330", dog_name: "Biscuit", photo_use_ok: true };

let root, host;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => { await act(async () => { q(id).click(); }); await settle(); };

async function mount(base = BASE, extra = {}) {
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => {
    root.render(<PhotoOrdersPanel owner={{ id: "sp1", name: "Portraits", photo_packages: PACKAGES }} base={base} can={() => true} {...extra} />);
  });
  await settle();
}

beforeEach(() => {
  [api.get, api.post, api.patch].forEach((m) => m.mockReset());
  api.get.mockImplementation((url) => (url.endsWith("/photo-orders/summary")
    ? Promise.resolve({ data: SUMMARY }) : Promise.resolve({ data: { orders: [YES, NO], count: 2, shootproof: { ready: false } } })));
});
afterEach(() => { if (root) act(() => root.unmount()); host?.remove(); root = null; });

test("each order says whether its photos may be posted", async () => {
  await mount();
  expect(q("photo-order-photo-use-o-yes").textContent).toMatch(/OK to post photos/);
  expect(q("photo-order-photo-use-o-no").textContent).toMatch(/Don't post photos/);
});

test("Edit sends the answer only when it changed", async () => {
  await mount();
  await click("photo-order-edit-o-no");
  const box = q("photo-order-edit-photo-use-box");
  expect(box.checked).toBe(false);
  expect(q("photo-order-edit-photo-use").textContent).toContain(PHOTO_USE_TEXT.special);
  api.patch.mockResolvedValue({ data: { order: { ...NO, photo_use_ok: true }, summary: SUMMARY } });
  await act(async () => { box.click(); });
  await act(async () => { q("photo-order-edit-save").closest("form").requestSubmit(); });
  await settle();
  expect(api.patch).toHaveBeenCalledWith(`${BASE}/photo-orders/o-no`, { photo_use: true });

  // Unchanged: nothing about it is sent.
  expect(orderDetailChanges(YES, { primary_contact: "Pat Order", email: "pat@exmaple.com", phone: "", notes: "", dogs: "Biscuit", photo_use: true })).toEqual({});
  // An older caller that doesn't know the field never sends it.
  expect(orderDetailChanges(YES, { primary_contact: "Pat Order", email: "pat@exmaple.com", phone: "", notes: "", dogs: "Biscuit" })).toEqual({});
});

test("a reservation that said yes brings the tick into the new order, and it is sent", async () => {
  const fill = orderFillFromReservation(RESERVATION);
  expect(fill.photo_use).toBe(true);
  await mount(BASE, { startOrder: fill, onStartOrderUsed: () => {} });
  if (!q("photo-order-new")) await click("photo-order-add");
  const box = q("photo-order-photo-use-box");
  expect(box.checked).toBe(true);
  api.post.mockResolvedValue({ data: { order: { ...YES, id: "o-new", status: "ordered" }, summary: SUMMARY } });
  await click("photo-order-package-3-edited-digitals");
  await act(async () => { q("photo-order-create").closest("form").requestSubmit(); });
  await settle();
  const [url, body] = api.post.mock.calls.find(([u]) => u.endsWith("/photo-orders"));
  expect(url).toBe(`${BASE}/photo-orders`);
  expect(body.photo_use).toBe(true);
  expect(body.booking_id).toBe("b1");
});

test("a walk-up starts unticked, and event screens use the event wording", async () => {
  await mount("/admin/events/ev1");
  await click("photo-order-add");
  expect(q("photo-order-photo-use-box").checked).toBe(false);
  expect(q("photo-order-photo-use").textContent).toContain(PHOTO_USE_TEXT.event);
  expect(photoUseKind("/admin/events/ev1")).toBe("event");
  expect(photoUseKind("/admin/photo-specials/sp1")).toBe("special");
});

test("staff read who gave the answer", () => {
  expect(photoUseWords(null)).toMatch(/^No\./);
  expect(photoUseWords({ given: true, by_role: "customer", at: "2031-05-06T15:00:00Z" })).toMatch(/^Yes, OK to post \(they ticked it, May \d+, 2031\)$/);
  expect(photoUseWords({ given: false, by_role: "staff", by_name: "Sam", at: "2031-05-06T15:00:00Z" })).toMatch(/^No, don't post \(recorded by Sam/);
});

test("the forms that ask send what was ticked", () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
  const publicEvent = read("public/PublicEvent.jsx");
  expect(publicEvent).toMatch(/data-testid="ev-photo-use"/);
  expect(publicEvent).toMatch(/photo_use: !!f\.photo_use/);
  const special = read("public/PublicPhotoSpecial.jsx");
  expect(special).toMatch(/data-testid="photo-special-photo-use-box"/);
  expect(special).toMatch(/\.\.\.form, idempotency_key/);   // photo_use rides in the form
  expect(special).toMatch(/photo_use: false/);
  const events = read("screens/Events.jsx");
  expect(events).toMatch(/data-testid="walkin-photo-use"/);
  expect(events).toMatch(/\{ photo_use: !reg\.photo_use_ok \}/);
  expect(events).toMatch(/onPhotoUse=\{photoUse\}/);
});
