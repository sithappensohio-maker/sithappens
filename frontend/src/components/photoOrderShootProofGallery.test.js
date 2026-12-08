/* A photo order's own ShootProof gallery.
 *
 * Mounted with the server faked. What these pin:
 *   - the button is offered only on a paid order with no gallery yet, and
 *     only when the server says ShootProof is connected;
 *   - it asks first, in words that say what the gallery is (free downloads of
 *     what is uploaded, prints for sale or not), and is ONE request however
 *     many times it is pressed;
 *   - afterwards the order shows its gallery, where to upload, and whether
 *     it is switched on yet;
 *   - Send photos opens with the gallery's link already filled in and says
 *     that sending switches it on; a link typed over it is just a link;
 *   - ShootProof's refusal is shown in its own words.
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

const BASE = "/admin/photo-specials/sp1";
const LINK = "https://sithappens.shootproof.com/gallery/9002/";
const ORDER = {
  primary_contact: "Pat Order", email: "pat@example.com", dogs: ["Biscuit"], package_name: "3 Edited Digitals", qty: 1, total: 32.03, list_total: 30,
  receipt_number: "3F2A9C1B", print: "", digitals: 3, print_status: "none", refunded_amount: 0, delivery_link: "", waiting_for_photos: false,
};
const PAID = { ...ORDER, id: "o-paid", order_number: "NUM-P0001", status: "paid", shot_ref: "0412-0414" };
const UNPAID = { ...ORDER, id: "o-unpaid", order_number: "NUM-P0002", status: "ordered", shot_ref: "", total: null, receipt_number: null };
const SENT = { ...ORDER, id: "o-sent", order_number: "NUM-P0003", status: "sent", shot_ref: "0420", delivery_link: "https://drive.example/x", sent_at: "2031-05-06T15:00:00Z" };
const GALLERY = { event_id: "9002", status: "inactive", free_downloads: true, client_url: LINK, admin_url: "https://studio.shootproof.com/v2/500/gallery/9002" };
const WITH = { ...PAID, shootproof: GALLERY, delivery_link: LINK };
const SUMMARY = { orders: 3, revenue: 64.06, unpaid: 1, waiting_photos: 0, to_send: 1, sent: 1, refunded: 0, prints_pending: 0 };

let root, host, rows, shootproof, confirmSpy;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => { await act(async () => { q(id).click(); }); await settle(); };
const type = (el, value) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});

async function mount() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<PhotoOrdersPanel owner={{ id: "sp1", name: "Portraits" }} base={BASE} can={() => true} />); });
  await settle();
}

beforeEach(() => {
  rows = [PAID, UNPAID, SENT];
  shootproof = { ready: true, for_sale: true, price_sheet_name: "Studio Portraits" };
  [api.get, api.post, api.patch, toast.success, toast.error].forEach((m) => m.mockReset());
  api.get.mockImplementation((url) => (url.endsWith("/photo-orders/summary")
    ? Promise.resolve({ data: SUMMARY }) : Promise.resolve({ data: { orders: rows, count: rows.length, shootproof } })));
  confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(true);
});
afterEach(() => { confirmSpy.mockRestore(); act(() => root.unmount()); host.remove(); });

test("the button is only on a paid order with no gallery, and only when ShootProof is connected", async () => {
  await mount();
  expect(q("photo-order-gallery-make-o-paid").textContent).toBe("Create ShootProof gallery");
  expect(q("photo-order-gallery-make-o-unpaid")).toBeNull();   // not paid for yet
  expect(q("photo-order-gallery-make-o-sent")).toBeNull();     // already sent another way
  expect(q("photo-order-gallery-o-paid")).toBeNull();
  act(() => root.unmount()); host.remove();

  shootproof = { ready: false, for_sale: false, price_sheet_name: "" };
  await mount();
  expect(q("photo-order-gallery-make-o-paid")).toBeNull();
  expect(q("photo-order-send-o-paid")).not.toBeNull();         // sending a pasted link is untouched
});

test("it asks first, is one request, and then the order shows its gallery and where to upload", async () => {
  await mount();
  confirmSpy.mockReturnValueOnce(false);                         // "Cancel": nothing is made
  await click("photo-order-gallery-make-o-paid");
  expect(api.post).not.toHaveBeenCalled();
  const asked = confirmSpy.mock.calls[0][0];
  expect(asked).toMatch(/Make a ShootProof gallery for Pat Order \(NUM-P0001\)\?/);
  expect(asked).toMatch(/free downloads of every photo you put in it, so upload only the photos they bought/);
  expect(asked).toMatch(/order prints from your "Studio Portraits" price sheet/);
  expect(asked).toMatch(/told nothing, until you press Send photos/);

  let done;
  api.post.mockImplementation(() => new Promise((resolve) => { done = resolve; }));
  await click("photo-order-gallery-make-o-paid");
  await click("photo-order-gallery-make-o-paid");                // an impatient second press
  expect(api.post.mock.calls).toEqual([[`${BASE}/photo-orders/o-paid/shootproof-gallery`]]);
  await act(async () => { done({ data: { order: WITH, summary: SUMMARY, made: { again: false, for_sale: true } } }); });
  await settle();
  expect(toast.success).toHaveBeenCalledWith("Gallery made in ShootProof. Upload their photos there, then Send photos.");
  expect(q("photo-order-gallery-o-paid").textContent).toMatch(/ShootProof gallery · switched off until you send · Upload photos in ShootProof/);
  const upload = q("photo-order-gallery-upload-o-paid");
  expect(upload.getAttribute("href")).toBe(GALLERY.admin_url);
  expect(upload.getAttribute("target")).toBe("_blank");
  expect(upload.getAttribute("rel")).toContain("noopener");
  expect(q("photo-order-gallery-make-o-paid")).toBeNull();      // one gallery per order
});

test("with no price sheet chosen it says downloads only, and a refusal is shown in ShootProof's words", async () => {
  shootproof = { ready: true, for_sale: false, price_sheet_name: "" };
  await mount();
  api.post.mockRejectedValue({ response: { data: { detail: "The gallery wasn't made. ShootProof wouldn't do that (error 400: no)." } } });
  await click("photo-order-gallery-make-o-paid");
  expect(confirmSpy.mock.calls[0][0]).toMatch(/No price sheet is chosen in Photography settings, so it is downloads only/);
  expect(toast.error).toHaveBeenCalledWith("The gallery wasn't made. ShootProof wouldn't do that (error 400: no).");
  expect(q("photo-order-gallery-o-paid")).toBeNull();
  expect(q("photo-order-gallery-make-o-paid").disabled).toBe(false);   // and it can be tried again
});

test("Send photos opens with the gallery's link, says sending switches it on, and a typed link is just a link", async () => {
  rows = [WITH];
  await mount();
  expect(q("photo-order-gallery-o-paid")).not.toBeNull();
  await click("photo-order-send-o-paid");
  expect(q("photo-order-link").value).toBe(LINK);
  expect(q("photo-order-link-shootproof").textContent).toMatch(/Sending switches it on there first; an empty gallery is not sent/);
  type(q("photo-order-link"), "https://drive.example/folder/abc");
  expect(q("photo-order-link-shootproof")).toBeNull();
  type(q("photo-order-link"), LINK);

  // The server refuses while the gallery is empty: its words are shown and the window stays open.
  api.post.mockRejectedValueOnce({ response: { data: { detail: "This gallery has no photos in ShootProof yet. Upload them there first, then send it." } } });
  await click("photo-order-send-submit");
  expect(q("photo-order-send-error").textContent).toBe("This gallery has no photos in ShootProof yet. Upload them there first, then send it.");
  api.post.mockResolvedValueOnce({ data: { order: { ...WITH, status: "sent", sent_at: "2031-05-06T15:00:00Z", shootproof: { ...GALLERY, status: "active" } }, summary: SUMMARY } });
  await click("photo-order-send-submit");
  expect(api.post.mock.calls[1]).toEqual([`${BASE}/photo-orders/o-paid/send`, { delivery_link: LINK, message: "" }]);
  expect(q("photo-order-gallery-o-paid").textContent).toMatch(/ShootProof gallery · switched on/);
});
