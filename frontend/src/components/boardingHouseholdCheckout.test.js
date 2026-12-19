/**
 * A family's boarding dogs check out together, like daycare (owner, 2026-12-19).
 *
 * The screen used to keep only household dogs whose stay STARTED the same day
 * as the pressed dog (or shared its group_id), so two boarding dogs booked
 * apart — one dropped off a day later — were checked out one at a time even
 * when the server listed both. Now a family's boarding dogs that go home the
 * same day are one "Household Check Out". Mounted (same harness as
 * friendsFamilyCheckout.test.js). Server side: backend/test_boarding_household_checkout.py.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { CheckoutModal } from "./CheckoutModal";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), defaults: { baseURL: "/api" } },
  formatErr: (e) => String(e),
}));
jest.mock("../lib/registerBus", () => ({ emitRegisterChanged: jest.fn() }));
jest.mock("../lib/useLiveRefresh", () => ({ useEditLock: jest.fn() }));
jest.mock("../lib/posAgent", () => ({ printReceipt: jest.fn(), openDrawer: jest.fn() }));
jest.mock("./ReceiptLogo", () => () => null);
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("../lib/auth", () => ({ useAuth: () => ({ can: () => true }) }));

const { api } = require("../lib/api");

global.IS_REACT_ACT_ENVIRONMENT = true;

const HOME_DAY = "2026-12-19";
const STAY = { client_id: "c-1", client_name: "Dana", service_type: "boarding", service_id: "svc-b",
               status: "checked_in", end_date: HOME_DAY, pickup_time: "09:00", unit_price: 50 };
// Moss came on the 16th; Pip, booked on her own, on the 17th. Both go home on the 19th.
const MOSS = { ...STAY, id: "bk-moss", dog_id: "d-moss", dog_name: "Moss", date: "2026-12-16",
               checked_in_at: "2026-12-16T13:00:00Z", estimated_price: 150, checkout_preview_total: 150 };
const PIP = { ...STAY, id: "bk-pip", dog_id: "d-pip", dog_name: "Pip", date: "2026-12-17",
              checked_in_at: "2026-12-17T13:00:00Z", estimated_price: 100, checkout_preview_total: 75 };
// Bolt arrived with Pip but stays two more nights.
const BOLT = { ...STAY, id: "bk-bolt", dog_id: "d-bolt", dog_name: "Bolt", date: "2026-12-17", end_date: "2026-12-21",
               checked_in_at: "2026-12-17T13:00:00Z", estimated_price: 200, checkout_preview_total: 200 };
const SERVICES = [{ id: "svc-b", name: "Boarding", service_type: "boarding", base_price: 50, active: true, is_default: true }];

let container, root, preview;

const respond = (url) => {
  if (url.includes("checkout-group-preview")) return Promise.resolve({ data: { bookings: preview } });
  if (url.startsWith("/clients/")) return Promise.resolve({ data: url.endsWith("credit-lots") ? [] : { credits: 0, account_balance: 0 } });
  if (url.includes("money-modifier-preview")) return Promise.resolve({ data: { sales_tax: { enabled: false } } });
  return Promise.resolve({ data: {} });
};

beforeEach(() => {
  preview = [MOSS, PIP];
  container = document.createElement("div");
  document.body.appendChild(container);
  api.get.mockReset();
  api.get.mockImplementation((url) => respond(String(url)));
  api.post.mockReset();
  api.post.mockResolvedValue({ data: {} });
});

afterEach(() => {
  act(() => root?.unmount());
  container.remove();
});

const flush = async () => { for (let i = 0; i < 8; i += 1) await act(async () => { await Promise.resolve(); }); };
const mount = async (booking = MOSS) => {
  await act(async () => {
    root = createRoot(container);
    root.render(<CheckoutModal booking={booking} services={SERVICES} onClose={() => {}} />);
  });
  await flush();
};
const q = (id) => container.querySelector(`[data-testid="${id}"]`);
const checkoutPost = () => api.post.mock.calls.find(([path]) => String(path).includes("/check-out"));

test("two boarding dogs that arrived on different days but go home together are one household checkout", async () => {
  await mount();
  expect(container.textContent).toContain("Household Check Out · 2 Dogs");
  expect(container.textContent).toContain("Moss + Pip");
  expect(q("confirm-checkout").textContent).toContain("Check Out All 2 Dogs");
  await act(async () => { q("confirm-checkout").click(); });
  await flush();
  expect(checkoutPost()[0]).toBe("/bookings/bk-moss/check-out-group");
});

test("pressed from the later dog, the earlier one comes along too", async () => {
  await mount(PIP);
  expect(container.textContent).toContain("Household Check Out · 2 Dogs");
});

test("a dog going home on another day is not added to the household", async () => {
  preview = [MOSS, PIP, BOLT];
  await mount();
  expect(container.textContent).toContain("Household Check Out · 2 Dogs");
  expect(container.textContent).not.toContain("Bolt");
});

test("a single boarding dog still checks out on its own", async () => {
  preview = [MOSS];
  await mount();
  expect(container.textContent).toContain("Check Out · Moss");
  await act(async () => { q("confirm-checkout").click(); });
  await flush();
  expect(checkoutPost()[0]).toBe("/bookings/bk-moss/check-out");
});
