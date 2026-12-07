/**
 * Staff cancelling a photography session with less notice than its session
 * type asks. The server works out what a late cancellation keeps
 * (photography/change_rules.py); the cancel pop-up shows it and lets staff
 * choose: keep that share, or refund in full. Mounted.
 *
 *   - both choices are offered only where the server says this cancel is
 *     late, ends the session and something was paid;
 *   - "keep" sends late_cancel; "refund in full" sends the cancel as before;
 *   - nothing is asked for other services, and a failed read changes nothing.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";

jest.mock("../lib/auth", () => ({ useAuth: () => ({ can: () => true }) }));
jest.mock("../lib/api", () => ({
  api: {
    get: jest.fn(() => Promise.resolve({ data: {} })),
    post: jest.fn(() => Promise.resolve({ data: {} })),
    delete: jest.fn(() => Promise.resolve({ data: {} })),
    defaults: { baseURL: "/api" },
  },
  formatErr: (e) => String(e),
}));
jest.mock("../lib/registerBus", () => ({ emitRegisterChanged: jest.fn() }));
jest.mock("../lib/useLiveRefresh", () => ({ useEditLock: jest.fn() }));
jest.mock("../lib/posAgent", () => ({ printReceipt: jest.fn(), openDrawer: jest.fn() }));
jest.mock("../lib/useConfirm", () => ({ useConfirm: () => jest.fn(() => Promise.resolve(true)) }));
jest.mock("../lib/theme", () => ({ useTheme: () => ({ branding: {} }) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("./ReceiptLogo", () => () => null);

const { api } = require("../lib/api");
const { CancelBookingModal } = require("./CheckoutModal");

global.IS_REACT_ACT_ENVIRONMENT = true;

const SESSION = { id: "ph-1", dog_id: "d-1", dog_name: "Biscuit", client_id: "c-1", client_name: "Robin",
  service_type: "photography", date: "2031-05-05", time: "10:00", status: "approved" };
const late = (over = {}) => ({ data: { applies: true, state: "paid",
  cancel_now: { rule: true, late: true, notice_hours: 24, refund_pct: 50, paid: 50, refund: 25, kept: 25, ends_session: true, ...over } } });

let container; let root;
beforeEach(() => {
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  api.delete.mockClear(); api.get.mockReset(); api.get.mockResolvedValue({ data: {} });
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const q = (id) => container.querySelector(`[data-testid="${id}"]`);
const click = async (el) => { await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); }); };
const mount = async (booking) => {
  await act(async () => { root.render(<CancelBookingModal booking={booking} onClose={() => {}} />); });
  await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
};

test("a late cancellation of a paid session offers keeping the late share or refunding in full", async () => {
  api.get.mockResolvedValue(late());
  await mount(SESSION);
  expect(api.get).toHaveBeenCalledWith("/admin/photography/sessions/ph-1/fee");
  expect(q("cancel-photo-late").textContent).toMatch(/less than 24 hours away and its \$50\.00 session fee is paid/);
  expect(q("cancel-photo-late").textContent).toMatch(/refunds \$25\.00 and keeps \$25\.00/);
  expect(q("cancel-photo-keep-late").textContent).toMatch(/refund \$25\.00, keep \$25\.00/i);
  await click(q("cancel-photo-keep-late"));
  expect(api.delete).toHaveBeenCalledWith("/bookings/ph-1", { params: { forfeit: "false", late_cancel: "true" } });
});

test("refunding in full is still one press, and sends the cancel as it always was", async () => {
  api.get.mockResolvedValue(late({ refund: 0, kept: 50, refund_pct: 0 }));
  await mount(SESSION);
  expect(q("cancel-photo-late").textContent).toMatch(/keeps the whole fee/);
  expect(q("cancel-photo-keep-late").textContent).toMatch(/keep the \$50\.00 fee/i);
  await click(q("cancel-refund"));
  expect(api.delete).toHaveBeenCalledWith("/bookings/ph-1", { params: { forfeit: "false" } });
});

test("nothing is asked when there is enough notice, nothing was paid, another dog stays, or it is not photography", async () => {
  for (const answer of [late({ late: false, refund: 50, kept: 0 }), late({ paid: 0, refund: 0, kept: 0 }), late({ ends_session: false }), { data: { applies: false } }]) {
    api.get.mockResolvedValue(answer);
    await mount(SESSION);
    expect(q("cancel-photo-late")).toBeNull();
    expect(q("cancel-photo-keep-late")).toBeNull();
    expect(q("cancel-refund")).not.toBeNull();
    act(() => root.unmount()); container.remove();
    container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
  }
  api.get.mockClear();
  await mount({ ...SESSION, service_type: "daycare" });
  expect(api.get).not.toHaveBeenCalled();
  expect(q("cancel-photo-keep-late")).toBeNull();
});

test("a session whose fee can't be read cancels as before", async () => {
  api.get.mockRejectedValue({ response: { status: 403 } });
  await mount(SESSION);
  expect(q("cancel-photo-keep-late")).toBeNull();
  await click(q("cancel-refund"));
  expect(api.delete).toHaveBeenCalledWith("/bookings/ph-1", { params: { forfeit: "false" } });
});
