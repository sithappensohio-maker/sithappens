/* A photo order can hold several packages at once — e.g. a digital package
 * plus the 8×10 print add-on. Mounted with the server faked: tapping cards
 * adds and removes them, each has its own qty, the total adds them up, and
 * the order sends every one. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { PhotoOrdersPanel } from "./EventPhotosPanel";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
const { api } = require("../lib/api");
global.IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "/admin/photo-specials/sp1";
const PACKAGES = [
  { key: "santa-photo", name: "Santa Photo", price: 10, digitals: 1 },
  { key: "santa-photos", name: "Santa Photos", price: 20, digitals: 3 },
  { key: "print", name: "8×10 Christmas Print", price: 10, print: "8x10" },
];
const SUMMARY = { orders: 0, revenue: 0, unpaid: 0, waiting_photos: 0, to_send: 0, sent: 0, refunded: 0, prints_pending: 0 };
let root, host;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => { await act(async () => { q(id).click(); }); await settle(); };
const type = async (id, v) => {
  const el = q(id);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  await act(async () => { setter.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); });
};

beforeEach(() => {
  [api.get, api.post].forEach((m) => m.mockReset());
  api.get.mockImplementation((url) => Promise.resolve({ data: url.endsWith("/summary") ? SUMMARY : { orders: [], count: 0, shootproof: { ready: false } } }));
});
afterEach(() => { if (root) act(() => root.unmount()); host?.remove(); root = null; });

test("two packages go on one order, each with its own qty", async () => {
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root.render(<PhotoOrdersPanel owner={{ id: "sp1", name: "Santa", photo_packages: PACKAGES }} base={BASE} can={() => true} />); });
  await settle();
  await click("photo-order-add");
  await type("photo-order-name", "Pat Order");
  await type("photo-order-email", "pat@example.com");

  await click("photo-order-package-santa-photo");
  await click("photo-order-package-print");
  expect(q("photo-order-package-santa-photo").getAttribute("aria-pressed")).toBe("true");
  expect(q("photo-order-package-print").getAttribute("aria-pressed")).toBe("true");
  expect(q("photo-order-total").textContent).toBe("$20.00");
  await click("photo-order-qty-plus-print");
  expect(q("photo-order-qty-print").textContent).toBe("2");
  expect(q("photo-order-total").textContent).toBe("$30.00");
  // Tapping again takes it off.
  await click("photo-order-package-santa-photos");
  await click("photo-order-package-santa-photos");
  expect(q("photo-order-package-santa-photos").getAttribute("aria-pressed")).toBe("false");

  api.post.mockResolvedValue({ data: { order: { id: "o1", order_number: "S-P0001", status: "ordered", package_name: "x", qty: 1 }, summary: SUMMARY } });
  await act(async () => { q("photo-order-create").closest("form").requestSubmit(); });
  await settle();
  const [, body] = api.post.mock.calls.find(([u]) => u === `${BASE}/photo-orders`);
  expect(body.packages).toEqual([{ key: "santa-photo", qty: 1 }, { key: "print", qty: 2 }]);
  expect(body.picked).toBeUndefined();
});

test("no package picked is refused before anything is sent", async () => {
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root.render(<PhotoOrdersPanel owner={{ id: "sp1", name: "Santa", photo_packages: PACKAGES }} base={BASE} can={() => true} />); });
  await settle();
  await click("photo-order-add");
  await type("photo-order-name", "Pat Order");
  await type("photo-order-email", "pat@example.com");
  await act(async () => { q("photo-order-create").closest("form").requestSubmit(); });
  await settle();
  expect(q("photo-order-error").textContent).toBe("Pick a package.");
  expect(api.post.mock.calls.find(([u]) => u === `${BASE}/photo-orders`)).toBeUndefined();
});
