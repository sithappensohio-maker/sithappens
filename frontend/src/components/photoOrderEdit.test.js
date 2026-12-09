/* Editing a photo order's customer details after it is saved.
 *
 * A mistyped email sends the photos to the wrong address, and a paid order
 * can't be deleted and made again. Mounted with the server faked. What these pin:
 *   - every order but a refunded one has Edit, paid and sent ones included;
 *   - the window opens with what is on the order, and Save sends ONLY what
 *     changed (never the package, price or payment);
 *   - an empty name or a broken email is refused before anything is sent;
 *   - changing the email of an order already sent says to send it again;
 *   - the server's refusal is shown in its own words and the window stays.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { PhotoOrdersPanel, orderDetailChanges } from "./EventPhotosPanel";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));

const { api } = require("../lib/api");
const { toast } = require("sonner");
global.IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "/admin/photo-specials/sp1";
const ORDER = { primary_contact: "Pat Order", email: "pat@exmaple.com", phone: "330-555-0101", dogs: ["Biscuit", "Waffles"], notes: "Santa hat",
  package_name: "3 Edited Digitals", qty: 1, total: 32.03, list_total: 30, receipt_number: "3F2A9C1B", print: "", digitals: 3, print_status: "none",
  refunded_amount: 0, delivery_link: "", waiting_for_photos: false, shot_ref: "0412" };
const PAID = { ...ORDER, id: "o-paid", order_number: "NUM-P0001", status: "paid" };
const SENT = { ...ORDER, id: "o-sent", order_number: "NUM-P0002", status: "sent", sent_at: "2031-05-06T15:00:00Z" };
const BACK = { ...ORDER, id: "o-back", order_number: "NUM-P0003", status: "refunded", refunded_amount: 32.03 };
const SUMMARY = { orders: 3, revenue: 32.03, unpaid: 0, waiting_photos: 0, to_send: 1, sent: 1, refunded: 1, prints_pending: 0 };

let root, host;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => { await act(async () => { q(id).click(); }); await settle(); };
const type = async (id, value) => {
  const el = q(id);
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const save = async () => { await act(async () => { q("photo-order-edit-save").closest("form").requestSubmit(); }); await settle(); };

beforeEach(async () => {
  [api.get, api.patch, toast.success].forEach((m) => m.mockReset());
  api.get.mockImplementation((url) => (url.endsWith("/photo-orders/summary")
    ? Promise.resolve({ data: SUMMARY }) : Promise.resolve({ data: { orders: [PAID, SENT, BACK], count: 3, shootproof: { ready: false } } })));
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root.render(<PhotoOrdersPanel owner={{ id: "sp1", name: "Portraits" }} base={BASE} can={() => true} />); });
  await settle();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

test("paid and sent orders can be edited; a refunded one can't", () => {
  expect(q("photo-order-edit-o-paid")).not.toBeNull();
  expect(q("photo-order-edit-o-sent")).not.toBeNull();
  expect(q("photo-order-edit-o-back")).toBeNull();
});

test("it opens with the order's details and sends only what changed", async () => {
  await click("photo-order-edit-o-paid");
  expect(q("photo-order-edit-email").value).toBe("pat@exmaple.com");
  expect(q("photo-order-edit-dogs").value).toBe("Biscuit, Waffles");
  expect(q("photo-order-edit").textContent).toMatch(/The package and payment don't change here/);

  api.patch.mockResolvedValue({ data: { order: { ...PAID, email: "pat@example.com" }, summary: SUMMARY } });
  await type("photo-order-edit-email", " Pat@Example.com ");
  await save();
  expect(api.patch.mock.calls).toEqual([[`${BASE}/photo-orders/o-paid`, { email: "pat@example.com" }]]);
  expect(toast.success).toHaveBeenCalledWith("Saved NUM-P0001");
  expect(q("photo-order-edit")).toBeNull();
});

test("nothing changed: nothing is sent; a broken email or empty name is refused first", async () => {
  await click("photo-order-edit-o-paid");
  await save();
  expect(api.patch).not.toHaveBeenCalled();
  expect(q("photo-order-edit")).toBeNull();

  await click("photo-order-edit-o-paid");
  await type("photo-order-edit-email", "pat at example");
  await save();
  expect(q("photo-order-edit-error").textContent).toBe("An email is needed to deliver the photos.");
  await type("photo-order-edit-email", "pat@example.com");
  await type("photo-order-edit-name", " ");
  await save();
  expect(q("photo-order-edit-error").textContent).toBe("Who is this for?");
  expect(api.patch).not.toHaveBeenCalled();
});

test("changing the email of an order already sent says to send it again; a refusal keeps the window", async () => {
  await click("photo-order-edit-o-sent");
  expect(q("photo-order-edit-resend-note")).toBeNull();
  await type("photo-order-edit-email", "pat@example.com");
  expect(q("photo-order-edit-resend-note").textContent).toMatch(/press Send photos again/);

  api.patch.mockRejectedValue({ response: { data: { detail: "value is not a valid email address" } } });
  await save();
  expect(q("photo-order-edit-error").textContent).toBe("value is not a valid email address");
  expect(q("photo-order-edit-email").value).toBe("pat@example.com");
});

test("only real changes are sent, dogs as a list", () => {
  const form = { primary_contact: "Pat Order", email: "PAT@exmaple.com", phone: "330-555-0101", dogs: "Biscuit,  Waffles ,", notes: "Santa hat" };
  expect(orderDetailChanges(PAID, form)).toEqual({});
  expect(orderDetailChanges(PAID, { ...form, dogs: "Biscuit" })).toEqual({ dogs: ["Biscuit"] });
  expect(orderDetailChanges(PAID, { ...form, notes: "", phone: " 330-555-0199 " })).toEqual({ notes: "", phone: "330-555-0199" });
});
