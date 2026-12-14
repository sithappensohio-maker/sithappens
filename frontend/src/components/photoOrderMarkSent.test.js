/* "Mark sent": the photos reached them some other way, no email goes out.
 *
 * Mounted with the server faked. What these pin:
 *   - offered on a paid/ready order only (not unpaid, not already sent);
 *   - it asks first, says no email goes out, and that a switched-off
 *     ShootProof gallery stays switched off;
 *   - Cancel sends nothing; OK calls /mark-sent and the order shows Sent · no email;
 *   - an order marked sent by hand can be put back ("Not sent yet").
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { PhotoOrdersPanel } from "./EventPhotosPanel";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));

const { api } = require("../lib/api");
const { toast } = require("sonner");
global.IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "/admin/events/ev1";
const ORDER = {
  primary_contact: "Pat Order", email: "pat@example.com", dogs: ["Biscuit"], package_name: "Santa Photo", qty: 1, total: 10, list_total: 10,
  receipt_number: "B7E67303", print: "", digitals: 1, print_status: "none", refunded_amount: 0, delivery_link: "", waiting_for_photos: false,
};
const GALLERY = { event_id: "9002", status: "inactive", client_url: "https://x.shootproof.com/gallery/9002/", admin_url: "https://studio.shootproof.com/g/9002" };
const READY = { ...ORDER, id: "o-ready", order_number: "SH-EV-P0005", status: "ready", shot_ref: "3262 3268", shootproof: GALLERY };
const UNPAID = { ...ORDER, id: "o-unpaid", order_number: "SH-EV-P0006", status: "ordered", shot_ref: "" };
const SENT = { ...ORDER, id: "o-sent", order_number: "SH-EV-P0001", status: "sent", shot_ref: "013", sent_at: "2031-05-06T15:00:00Z" };
const SUMMARY = { orders: 3, revenue: 20, unpaid: 1, waiting_photos: 0, to_send: 1, sent: 1, refunded: 0, prints_pending: 0 };

let root, host, confirmSpy;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => { await act(async () => { q(id).click(); }); await settle(); };

beforeEach(async () => {
  [api.get, api.post, api.patch, toast.success, toast.error].forEach((m) => m.mockReset());
  api.get.mockImplementation((url) => (url.endsWith("/photo-orders/summary")
    ? Promise.resolve({ data: SUMMARY }) : Promise.resolve({ data: { orders: [READY, UNPAID, SENT], shootproof: {} } })));
  confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<PhotoOrdersPanel owner={{ id: "ev1", name: "Santa" }} base={BASE} can={() => true} />); });
  await settle();
});
afterEach(() => { confirmSpy.mockRestore(); act(() => root.unmount()); host.remove(); });

test("offered only on a paid or ready order", () => {
  expect(q("photo-order-mark-sent-o-ready")).not.toBeNull();
  expect(q("photo-order-mark-sent-o-unpaid")).toBeNull();
  expect(q("photo-order-mark-sent-o-sent")).toBeNull();
  expect(q("photo-order-unsend-o-sent")).toBeNull();   // sent by email, not by hand
});

test("asks first, emails nobody, and the order shows Sent · no email; it can be put back", async () => {
  confirmSpy.mockReturnValueOnce(false);
  await click("photo-order-mark-sent-o-ready");
  expect(api.post).not.toHaveBeenCalled();
  const asked = confirmSpy.mock.calls[0][0];
  expect(asked).toMatch(/Mark SH-EV-P0005 \(Pat Order\) as sent\?/);
  expect(asked).toMatch(/No email goes out/);
  expect(asked).toMatch(/ShootProof gallery stays as it is \(switched off\)/);

  const done = { ...READY, status: "sent", sent_at: "2031-05-07T15:00:00Z", sent_manually: true };
  api.post.mockResolvedValue({ data: { order: done, summary: SUMMARY } });
  await click("photo-order-mark-sent-o-ready");
  expect(api.post.mock.calls).toEqual([[`${BASE}/photo-orders/o-ready/mark-sent`]]);
  expect(toast.success).toHaveBeenCalledWith("SH-EV-P0005 marked sent");
  expect(q("photo-order-o-ready").getAttribute("data-status")).toBe("sent");
  expect(q("photo-order-o-ready").textContent).toMatch(/· no email/);
  expect(q("photo-order-send-o-ready")).toBeNull();

  api.patch.mockResolvedValue({ data: { order: { ...done, status: "ready" }, summary: SUMMARY } });
  await click("photo-order-unsend-o-ready");
  expect(api.patch).toHaveBeenCalledWith(`${BASE}/photo-orders/o-ready`, { status: "ready" });
  expect(q("photo-order-o-ready").getAttribute("data-status")).toBe("ready");
});
