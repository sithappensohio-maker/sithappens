/**
 * Cancel from the booking details (owner request 2026-12-04: "cancel a
 * booking from [the calendar] needs to be an option as well as editing").
 * The calendar opens BookingDetailModal on a click; it already had Edit, and
 * now has Cancel — the same cancel window every other screen uses. Mounted.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import BookingDetailModal from "./BookingDetailModal";

jest.mock("../lib/api", () => ({ api: { get: jest.fn(), post: jest.fn(), delete: jest.fn() }, formatErr: (e) => String(e) }));
jest.mock("../lib/useLiveRefresh", () => ({ useEditLock: jest.fn() }));
jest.mock("./CareLogStrip", () => () => null);
jest.mock("./CheckoutModal", () => ({
  CancelBookingModal: ({ booking, onClose }) => (
    <button data-testid="stub-cancel" data-booking={booking.id} onClick={onClose}>cancel</button>),
}));
let mockAuth;
jest.mock("../lib/auth", () => ({ useAuth: () => mockAuth }));

const { api } = require("../lib/api");
global.IS_REACT_ACT_ENVIRONMENT = true;

const BASE = { id: "bk-1", dog_id: "d-1", dog_name: "TJ", client_id: "c-1", client_name: "Kim",
               service_type: "daycare", date: "2026-12-02", status: "approved" };
let container, root, row, groupRows, onChanged;

beforeEach(() => {
  mockAuth = { can: () => true, features: {}, user: { role: "admin" } };
  row = { ...BASE };
  groupRows = [];
  onChanged = jest.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  api.get.mockReset();
  api.get.mockImplementation((url) => {
    if (url === "/bookings/bk-1") return Promise.resolve({ data: row });
    if (url === "/bookings/group/g-1") return Promise.resolve({ data: { bookings: groupRows } });
    if (url === "/services") return Promise.resolve({ data: [] });
    return Promise.resolve({ data: null });
  });
});
afterEach(() => { act(() => root?.unmount()); container.remove(); });

const flush = async () => { for (let i = 0; i < 8; i += 1) await act(async () => { await Promise.resolve(); }); };
const mount = async () => {
  await act(async () => {
    root = createRoot(container);
    root.render(<BookingDetailModal booking={{ id: "bk-1" }} onClose={() => {}} onChanged={onChanged} onEdit={() => {}} />);
  });
  await flush();
};
const q = (id) => container.querySelector(`[data-testid="${id}"]`);

test("a booked visit has Cancel next to Edit; it opens the cancel window, then the calendar reloads", async () => {
  await mount();
  expect(q("booking-detail-edit")).toBeTruthy();
  await act(async () => { q("booking-detail-cancel").click(); });
  const stub = document.body.querySelector('[data-testid="stub-cancel"]');
  expect(stub.getAttribute("data-booking")).toBe("bk-1");
  await act(async () => { stub.click(); });
  await flush();
  expect(onChanged).toHaveBeenCalled();
});

test("a checked-in dog still gets Cancel (the window itself steers to checkout)", async () => {
  row = { ...BASE, checked_in_at: "2026-12-02T13:00:00Z" };
  await mount();
  expect(q("booking-detail-cancel")).toBeTruthy();
});

test("no Cancel once gone home, once cancelled, or without booking_edit", async () => {
  row = { ...BASE, checked_in_at: "x", checked_out_at: "y", status: "completed" };
  await mount();
  expect(q("booking-detail-cancel")).toBeFalsy();
  act(() => root.unmount());
  row = { ...BASE, status: "cancelled" };
  await mount();
  expect(q("booking-detail-cancel")).toBeFalsy();
  expect(container.textContent).toContain("Cancelled");
  act(() => root.unmount());
  row = { ...BASE };
  mockAuth = { can: (k) => k !== "booking_edit", features: {}, user: { role: "staff" } };
  await mount();
  expect(q("booking-detail-cancel")).toBeFalsy();
});

test("several dogs: each dog's Remove cancels it; the last dog left gets the Cancel button", async () => {
  const ZOEY = { ...BASE, id: "bk-2", dog_id: "d-2", dog_name: "Zoey", group_id: "g-1" };
  row = { ...BASE, group_id: "g-1" };
  groupRows = [row, ZOEY];
  await mount();
  expect(q("booking-detail-cancel")).toBeFalsy();
  expect(q("booking-detail-remove-bk-1")).toBeTruthy();
  act(() => root.unmount());
  groupRows = [{ ...row, status: "cancelled" }, ZOEY];
  await mount();
  await act(async () => { q("booking-detail-cancel").click(); });
  expect(document.body.querySelector('[data-testid="stub-cancel"]').getAttribute("data-booking")).toBe("bk-2");
});
