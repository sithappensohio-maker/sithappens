/**
 * Front Desk's "Sell Photos" quick action.
 *
 * It is there only on a day the server lists a Photo Special or an event,
 * only for staff who could open those screens anyway, and pressing it opens
 * the sale window for what is on. Mounted, same harness as
 * posDropoffPayment.test.js.
 */
import { act } from "react";
import { todayISO } from "../lib/date";
import { createRoot } from "react-dom/client";
import Pos from "./Pos";

jest.mock("../lib/api", () => ({ api: { get: jest.fn(), post: jest.fn() }, formatErr: (x) => String(x || "") }));
jest.mock("../lib/auth", () => ({ useAuth: jest.fn() }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("../lib/useConfirm", () => ({ useConfirm: () => async () => true, ConfirmProvider: ({ children }) => children }));
jest.mock("../lib/posAgent", () => ({ checkPosHealth: jest.fn(() => Promise.resolve({ ready: false })), printReceipt: jest.fn(), openDrawer: jest.fn() }));
jest.mock("../components/PageHero", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/PendingActionsPanel", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/CheckoutModal", () => ({ CheckoutModal: () => null }));
jest.mock("../components/TakePaymentModal", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/StripeRefundModal", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/ShopRefundModal", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/ItemThumbnail", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/AdminBookingModal", () => ({ __esModule: true, default: () => null }));
jest.mock("../lib/printGiftCard", () => ({ printGiftCard: jest.fn(() => true) }));
jest.mock("./Staff", () => ({ RegisterTab: () => null }));
const mockSeen = jest.fn();
jest.mock("../components/frontdesk/SellPhotosModal", () => ({
  __esModule: true,
  default: (props) => { mockSeen(props); return <div data-testid="sell-photos"><button data-testid="sell-photos-close" onClick={props.onClose}/></div>; },
}));

const { api } = require("../lib/api");
const { useAuth } = require("../lib/auth");

global.IS_REACT_ACT_ENVIRONMENT = true;
beforeAll(() => { window.HTMLElement.prototype.scrollIntoView = jest.fn(); });

const TODAY = todayISO();
let specialsToday, eventsToday, asked;
const GET = () => ({
  "/admin/register/status": { date: TODAY, status: "OPEN" },
  "/admin/register/day": { totals: {}, activity: [], register_closed: false, method_labels: {} },
  "/employee/roster-today": { roster: [] },
  "/clients": [], "/services": [], "/pos/sales": [], "/pos/catalog": { items: [] },
  "/admin/shop-orders": { orders: [] }, "/admin/shop-orders/unseen-count": { unseen: 0 },
  "/admin/stripe-online-payments": { payments: [] }, "/clients/options": [],
  "/admin/photo-specials/today": { date: TODAY, specials: specialsToday },
  "/admin/events/today": { date: TODAY, events: eventsToday },
});

let container, root;
beforeEach(() => {
  jest.useFakeTimers();
  specialsToday = []; eventsToday = []; asked = [];
  mockSeen.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  useAuth.mockReturnValue({ can: () => true });
  api.get.mockReset();
  api.get.mockImplementation((path) => {
    asked.push(path);
    const table = GET();
    return Promise.resolve({ data: path in table ? table[path] : {} });
  });
  api.post.mockReset(); api.post.mockResolvedValue({ data: {} });
});
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  root = null;
  container.remove();
  jest.useRealTimers();
});

const settle = async () => { await act(async () => { jest.advanceTimersByTime(600); }); };
const q = (id) => container.querySelector(`[data-testid="${id}"]`);
const mount = async () => {
  root = createRoot(container);
  await act(async () => { root.render(<Pos />); });
  await settle();
  await settle();
};

test("on an ordinary day there is no Sell Photos button", async () => {
  await mount();
  expect(asked).toContain("/admin/photo-specials/today");
  expect(asked).toContain("/admin/events/today");
  expect(q("pos-quick-checkin-button")).not.toBeNull();          // the screen is up
  expect(q("pos-quick-sell-photos")).toBeNull();
});

test("on a Photo Special's day the button names it and opens its sale window", async () => {
  specialsToday = [{ special: { id: "sp1", name: "Santa Paws", packages: 3 }, date: TODAY, booked_count: 5, timeline: [] }];
  await mount();
  expect(q("pos-quick-sell-photos").textContent).toMatch(/Sell Photos.*Santa Paws · today/);
  expect(q("sell-photos")).toBeNull();
  await act(async () => { q("pos-quick-sell-photos").click(); });
  expect(q("sell-photos")).not.toBeNull();
  const props = mockSeen.mock.calls.pop()[0];
  expect(props.places).toEqual([{ kind: "special", id: "sp1", name: "Santa Paws", date: TODAY, packages: 3, booked: 5 }]);
  expect(props.can("take_payments")).toBe(true);                 // the window decides who may take the payment
  await act(async () => { q("sell-photos-close").click(); });
  expect(q("sell-photos")).toBeNull();
});

test("a special and an event on the same day are both behind the one button", async () => {
  specialsToday = [{ special: { id: "sp1", name: "Santa Paws", packages: 3 }, date: TODAY, booked_count: 0, timeline: [] }];
  eventsToday = [{ id: "ev1", name: "Trunk or Treat", packages: 7 }];
  await mount();
  expect(q("pos-quick-sell-photos").textContent).toMatch(/2 photo events today/);
});

test("staff who cannot run events are not shown it and the lists are never asked for", async () => {
  specialsToday = [{ special: { id: "sp1", name: "Santa Paws", packages: 3 }, date: TODAY, booked_count: 5, timeline: [] }];
  useAuth.mockReturnValue({ can: (perm) => perm !== "manage_events" });
  await mount();
  expect(q("pos-quick-checkin-button")).not.toBeNull();
  expect(q("pos-quick-sell-photos")).toBeNull();
  expect(asked).not.toContain("/admin/photo-specials/today");
  expect(asked).not.toContain("/admin/events/today");
});
