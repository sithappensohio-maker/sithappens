/* The general booking wizard hands a photography session with a session fee
 * to its own booking screen instead of saving it itself.
 *
 * Why it matters: the wizard has no questions step, no agreement step and no
 * way to take the fee. Saving such a session from here would leave a booking
 * holding a time that nobody was ever asked to pay for.
 *
 * Mounted, same harness as bookingPayNow.test.js.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import PortalBookWizard from "./PortalBookWizard";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../lib/useLiveRefresh", () => ({ useEditLock: () => {} }));
jest.mock("../lib/theme", () => ({
  useTheme: () => ({ branding: { payment_options: [], booking_flow_controls: { show_price_estimate: false } } }),
  useFeature: () => true,
}));
jest.mock("../lib/leavePage", () => ({ leaveTo: jest.fn() }));
jest.mock("./MultiDatePicker", () => ({ __esModule: true, default: () => null }));

const { api } = require("../lib/api");

global.IS_REACT_ACT_ENVIRONMENT = true;
beforeAll(() => { Element.prototype.scrollIntoView = jest.fn(); });

const FLOW = { instant_book: true, require_approval: false, client_booking_enabled: true };
const FEE_SESSION = { id: "svc-fee", name: "Standard Studio Portrait", service_type: "photography", base_price: 50, active: true,
  booking_flow: FLOW, session_fee: { base_price: 50, included_pets: 1, max_pets: 2, extra_pet_fee: 15, pay_when: "online" } };
const CLASSIC = { id: "svc-classic", name: "Classic Session", service_type: "photography", base_price: 80, active: true, booking_flow: FLOW };
const ROSIE = { id: "d-rosie", name: "Rosie", breed: "Border Collie" };

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
  api.get.mockImplementation((url) => {
    if (url === "/services") return Promise.resolve({ data: [FEE_SESSION, CLASSIC] });
    if (url === "/services/addons") return Promise.resolve({ data: [] });
    if (url === "/bookings/time-slots") return Promise.resolve({ data: { closed: false, duration_minutes: 30, slots: [] } });
    return Promise.resolve({ data: {} });
  });
  api.post.mockResolvedValue({ data: {} });
});

const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const q = (id) => document.querySelector(`[data-testid="${id}"]`);

async function openOn(serviceId, onPhotoSession) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<PortalBookWizard dogs={[ROSIE]} seed={{ service_type: "photography", service_id: serviceId }}
                                  onClose={jest.fn()} onBooked={jest.fn()} onPhotoSession={onPhotoSession} />);
  });
  await flush();
  await act(async () => { q("wiz-step1-next").click(); });
  await flush();
  return () => { act(() => root.unmount()); host.remove(); };
}

test("a session with a fee of its own is handed to the photography booking screen", async () => {
  const onPhotoSession = jest.fn();
  const close = await openOn("svc-fee", onPhotoSession);
  expect(onPhotoSession).toHaveBeenCalledTimes(1);
  expect(onPhotoSession.mock.calls[0][0].id).toBe("svc-fee");
  expect(q("portal-book-wizard").textContent).toContain("Step 1 of 3");   // the wizard did not go on to its own date step
  expect(api.post).not.toHaveBeenCalled();
  close();
});

test("a photography service with no session fee books in the wizard exactly as before", async () => {
  const onPhotoSession = jest.fn();
  const close = await openOn("svc-classic", onPhotoSession);
  expect(onPhotoSession).not.toHaveBeenCalled();
  expect(q("portal-book-wizard").textContent).toContain("Step 2 of 3");
  close();
});
