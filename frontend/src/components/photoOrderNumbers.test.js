/* Photo numbers are written on a photo order AFTER the sale.
 *
 * Photos are paid for before they are taken, so a paid order starts with no
 * photo numbers and is "waiting for photos". Mounted, not source-read: what
 * matters is what the studio's screen shows and what a tap sends.
 *   - a waiting order says so and its main button adds the photo numbers;
 *   - the Waiting for photos filter asks the SERVER for its list (the rule is
 *     the server's, the screen never works it out) and shows how many wait;
 *   - saving the numbers sends only the numbers, and the order leaves the
 *     waiting list at once;
 *   - a save that fails keeps the window open with what was typed;
 *   - the waiting list keeps itself up to date (the desk and the studio are
 *     two devices), and an old answer never puts a finished order back.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { PhotoOrdersPanel, WAITING } from "./EventPhotosPanel";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));

const { api } = require("../lib/api");

global.IS_REACT_ACT_ENVIRONMENT = true;

const ORDER = {
  primary_contact: "Pat Order", email: "pat@example.com", dogs: ["Biscuit"], package_name: "3 Edited Digitals",
  qty: 1, total: 32.03, list_total: 30, receipt_number: "3F2A9C1B", print: "", digitals: 3, print_status: "none", refunded_amount: 0,
};
const WAITS = { ...ORDER, id: "o-waits", order_number: "NUM-P0001", status: "paid", shot_ref: "", waiting_for_photos: true };
const DONE = { ...ORDER, id: "o-done", order_number: "NUM-P0002", status: "paid", shot_ref: "0412-0418", waiting_for_photos: false };
const UNPAID = { ...ORDER, id: "o-unpaid", order_number: "NUM-P0003", status: "ordered", shot_ref: "", waiting_for_photos: false, total: null, receipt_number: null };
const REFUNDED = { ...ORDER, id: "o-back", order_number: "NUM-P0004", status: "refunded", shot_ref: "", waiting_for_photos: false, refunded_amount: 32.03 };

let root, host, rows;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
// The pop-up windows are drawn on the page itself (a portal), outside `host`.
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const listCalls = () => api.get.mock.calls.filter(([u]) => u.endsWith("/photo-orders"));
const type = (el, value) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(async () => {
  rows = [WAITS, DONE, UNPAID, REFUNDED];
  api.get.mockReset(); api.patch.mockReset();
  api.get.mockImplementation((url, opts) => {
    const waiting = rows.filter((o) => o.waiting_for_photos);
    if (url.endsWith("/photo-orders/summary")) return Promise.resolve({ data: { orders: rows.length, revenue: 64.06, unpaid: 1, waiting_photos: waiting.length, to_send: 2, sent: 0, refunded: 1, prints_pending: 0 } });
    if (url.endsWith("/photo-orders")) {
      const want = opts?.params?.status;
      const found = want === WAITING ? waiting : rows.filter((o) => !want || want === "all" || o.status === want);
      return Promise.resolve({ data: { orders: found, count: found.length } });
    }
    return Promise.resolve({ data: {} });
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<PhotoOrdersPanel owner={{ id: "sp1", name: "Portraits" }} base="/admin/photo-specials/sp1" can={() => true} />);
  });
  await settle();
});
afterEach(() => { jest.useRealTimers(); act(() => root.unmount()); host.remove(); });

test("a paid order with no photo numbers says it is waiting, and its main button adds them", () => {
  expect(q("photo-order-waiting-o-waits").textContent).toContain("Waiting for photos");
  expect(q("photo-order-numbers-o-waits").textContent).toBe("Add photo numbers");
  expect(q("photo-order-numbers-o-waits").className).toContain("bg-shGreen");
  expect(q("photo-order-shot-o-waits")).toBeNull();
});

test("an order with photo numbers shows them and lets them be changed", () => {
  expect(q("photo-order-shot-o-done").textContent).toBe("Photos 0412-0418");
  expect(q("photo-order-numbers-o-done").textContent).toBe("Change photo numbers");
  expect(q("photo-order-waiting-o-done")).toBeNull();
});

test("an unpaid order is not waiting for the camera, and a refunded one has no photo numbers button", () => {
  expect(q("photo-order-waiting-o-unpaid")).toBeNull();
  expect(q("photo-order-numbers-o-unpaid")).not.toBeNull();   // photos taken first, paid after: still allowed
  expect(q("photo-order-numbers-o-back")).toBeNull();
});

test("the Waiting for photos filter shows how many wait and asks the server for its own list", async () => {
  expect(q("photo-waiting-count").textContent).toBe("1");
  await act(async () => { q(`photo-filter-${WAITING}`).click(); });
  await settle();
  expect(listCalls().pop()[1].params.status).toBe("waiting_photos");
  expect(q("photo-waiting-hint")).not.toBeNull();
  expect(q("photo-order-o-waits")).not.toBeNull();
  expect(q("photo-order-o-done")).toBeNull();
  expect(q("photo-order-o-unpaid")).toBeNull();
});

test("saving the photo numbers sends only the numbers and the order leaves the waiting list at once", async () => {
  await act(async () => { q(`photo-filter-${WAITING}`).click(); });
  await settle();
  const saved = { ...WAITS, shot_ref: "0500-0507", waiting_for_photos: false };
  api.patch.mockImplementation(() => { rows = [saved, DONE, UNPAID, REFUNDED]; return Promise.resolve({ data: { order: saved, summary: { orders: 4, revenue: 64.06, unpaid: 1, waiting_photos: 0, to_send: 2, sent: 0, refunded: 1, prints_pending: 0 } } }); });

  await act(async () => { q("photo-order-numbers-o-waits").click(); });
  expect(q("photo-order-numbers").textContent).toContain("NUM-P0001");
  expect(q("photo-order-numbers").textContent).toContain("Pat Order");
  await type(q("photo-order-numbers-input"), "  0500-0507 ");
  await act(async () => { q("photo-order-numbers-save").click(); });

  expect(api.patch).toHaveBeenCalledTimes(1);
  expect(api.patch).toHaveBeenCalledWith("/admin/photo-specials/sp1/photo-orders/o-waits", { shot_ref: "0500-0507" });
  expect(q("photo-order-numbers")).toBeNull();            // the window closed
  expect(q("photo-order-o-waits")).toBeNull();            // and they are off the line
  expect(q("photo-waiting-count")).toBeNull();
  expect(q("photo-orders-empty").textContent).toBe("Nobody is waiting for photos.");
});

test("on the everyday list a saved order stays put and shows its numbers", async () => {
  const saved = { ...WAITS, shot_ref: "0500-0507", waiting_for_photos: false };
  api.patch.mockResolvedValue({ data: { order: saved } });
  await act(async () => { q("photo-order-numbers-o-waits").click(); });
  await type(q("photo-order-numbers-input"), "0500-0507");
  await act(async () => { q("photo-order-numbers-save").click(); });
  expect(q("photo-order-shot-o-waits").textContent).toBe("Photos 0500-0507");
  expect(q("photo-order-numbers-o-waits").textContent).toBe("Change photo numbers");
});

test("the window opens with the numbers already on the order, so a change starts from them", async () => {
  await act(async () => { q("photo-order-numbers-o-done").click(); });
  expect(q("photo-order-numbers-input").value).toBe("0412-0418");
});

test("the window is drawn on the page itself, so a scrolled or framed list can never push it off screen", async () => {
  // Front Desk's Sell Photos is a scrolling window with a blurred backdrop: a
  // "fixed" window left inside it opened above the top of the screen.
  await act(async () => { q("photo-order-numbers-o-waits").click(); });
  expect(q("photo-order-numbers").parentElement).toBe(document.body);
  expect(q("photo-order-numbers").className).toContain("z-[130]");   // above Sell Photos (120), under confirm dialogs (200)
});

test("a save that fails keeps the window open with what was typed", async () => {
  api.patch.mockRejectedValue({ response: { data: { detail: "Photo order not found" } } });
  await act(async () => { q("photo-order-numbers-o-waits").click(); });
  await type(q("photo-order-numbers-input"), "0600");
  await act(async () => { q("photo-order-numbers-save").click(); });
  expect(q("photo-order-numbers-error").textContent).toBe("Photo order not found");
  expect(q("photo-order-numbers-input").value).toBe("0600");
  expect(q("photo-order-numbers-save").disabled).toBe(false);
  expect(q("photo-order-waiting-o-waits")).not.toBeNull();   // nothing changed on the list
});

test("the waiting list keeps itself up to date, and only that list does", async () => {
  jest.useFakeTimers();
  const tick = (ms) => act(async () => { jest.advanceTimersByTime(ms); await Promise.resolve(); await Promise.resolve(); });
  const everyday = listCalls().length;
  await tick(60000);
  expect(listCalls().length).toBe(everyday);                 // the everyday list does not poll

  await act(async () => { q(`photo-filter-${WAITING}`).click(); });
  await tick(1);
  const opened = listCalls().length;
  // someone pays at the front desk
  rows = [...rows, { ...WAITS, id: "o-new", order_number: "NUM-P0005", primary_contact: "Sam Next" }];
  await tick(15000);
  expect(listCalls().length).toBe(opened + 1);
  expect(q("photo-order-o-new")).not.toBeNull();
  expect(q("photo-waiting-count").textContent).toBe("2");

  // while a window is open nothing reloads underneath it
  await act(async () => { q("photo-order-numbers-o-new").click(); });
  const withWindow = listCalls().length;
  await tick(45000);
  expect(listCalls().length).toBe(withWindow);
});

test("a list that was asked for before a save never puts the finished order back", async () => {
  await act(async () => { q(`photo-filter-${WAITING}`).click(); });
  await settle();
  // a slow list: asked for now, answered after the save below
  let answer;
  api.get.mockImplementation((url) => (url.endsWith("/photo-orders/summary")
    ? Promise.resolve({ data: { orders: 4, waiting_photos: 1 } })
    : new Promise((resolve) => { answer = () => resolve({ data: { orders: [WAITS], count: 1 } }); })));
  await act(async () => { q("photo-orders-search").focus(); });
  await type(q("photo-orders-search"), "Pat");
  await act(async () => { await new Promise((r) => setTimeout(r, 250)); });
  expect(typeof answer).toBe("function");

  const saved = { ...WAITS, shot_ref: "0700", waiting_for_photos: false };
  api.patch.mockResolvedValue({ data: { order: saved, summary: { orders: 4, waiting_photos: 0 } } });
  await act(async () => { q("photo-order-numbers-o-waits").click(); });
  await type(q("photo-order-numbers-input"), "0700");
  await act(async () => { q("photo-order-numbers-save").click(); });
  expect(q("photo-order-o-waits")).toBeNull();

  await act(async () => { answer(); await Promise.resolve(); });
  await settle();
  expect(q("photo-order-o-waits")).toBeNull();
});
