/* A photo order paid on the card reader.
 *
 * Mounted with the server faked; the reader is the real hook
 * (lib/useStripeTerminalCharge) and the real control (TerminalChargeControl),
 * driven through fake timers. What these pin:
 *   - "Card reader" charges the reader for the register's total, and the
 *     moment the card goes through the order's checkout is sent that charge,
 *     once, keyed by the charge;
 *   - if the order can't be marked paid, the card is still charged: the sheet
 *     says so in the server's words, cannot be closed, never offers the
 *     reader again, and "Save the payment again" sends the SAME charge;
 *   - refunding that card gives it back and returns to the start;
 *   - closing while waiting cancels the charge; a decline charges nothing;
 *   - "Card (other)" only records a card and says so.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { PhotoOrdersPanel } from "./EventPhotosPanel";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
  formatErr: (e) => (typeof e === "string" ? e : ""),
}));
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../lib/posAgent", () => ({ openDrawer: jest.fn(() => Promise.resolve({ ok: true })), printReceipt: jest.fn(() => Promise.resolve({ ok: true })) }));

const { api } = require("../lib/api");
const posAgent = require("../lib/posAgent");
global.IS_REACT_ACT_ENVIRONMENT = true;

const BASE = "/admin/photo-specials/sp1";
const ORDER = { id: "o1", order_number: "SAN-P0001", primary_contact: "Sam Tester", email: "sam@example.com", package_name: "3 Edited Digitals",
  qty: 1, list_total: 30, status: "ordered" };
const PAID = { ...ORDER, status: "paid", receipt_number: "R-77", total: 32.03 };

let intentStatus, checkoutAnswer, intents;
const posts = (url) => api.post.mock.calls.filter((c) => c[0] === url);
const tick = async (ms = 1600) => { await act(async () => { jest.advanceTimersByTime(ms); }); await act(async () => { await Promise.resolve(); }); };
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
const click = async (id) => { if (!q(id)) throw new Error(`no ${id}`); await act(async () => { q(id).click(); }); await tick(50); };

let host, root;
beforeEach(async () => {
  jest.useFakeTimers();
  let n = 0;
  if (!global.crypto?.randomUUID) Object.defineProperty(global, "crypto", { value: { randomUUID: () => `uuid-${++n}` }, configurable: true });
  intentStatus = { status: "succeeded" };
  checkoutAnswer = () => Promise.resolve({ data: { order: PAID, summary: {}, pos: { pos_sale_id: "s1", pos_open_drawer_token: null, pos_print_receipt_token: "tok-print" } } });
  intents = 0;
  [api.get, api.post, posAgent.openDrawer, posAgent.printReceipt].forEach((m) => m.mockReset());
  posAgent.openDrawer.mockResolvedValue({ ok: true }); posAgent.printReceipt.mockResolvedValue({ ok: true });
  api.get.mockImplementation((url) => {
    if (url.endsWith("/photo-orders/summary")) return Promise.resolve({ data: { orders: 1, revenue: 0, unpaid: 1, to_send: 0, sent: 0, prints_pending: 0 } });
    if (url.endsWith("/photo-orders")) return Promise.resolve({ data: { orders: [ORDER], count: 1 } });
    if (url.startsWith("/pos/terminal/charges/")) return Promise.resolve({ data: { payment_intent_id: url.split("/").pop(), ...intentStatus } });
    return Promise.resolve({ data: {} });
  });
  api.post.mockImplementation((url) => {
    if (url.endsWith("/preview")) return Promise.resolve({ data: { subtotal: 30, tax_amount: 2.03, total: 32.03 } });
    if (url === "/pos/terminal/charges") return Promise.resolve({ data: { payment_intent_id: `pi_${++intents}`, status: "requires_payment_method" } });
    if (url.endsWith("/cancel")) return Promise.resolve({ data: { ok: true, already_succeeded: false } });
    if (url.endsWith("/refund-unused")) return Promise.resolve({ data: { ok: true, refunded: true } });
    if (url.endsWith("/checkout")) return checkoutAnswer();
    return Promise.resolve({ data: {} });
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<PhotoOrdersPanel owner={{ id: "sp1", name: "Santa Paws" }} base={BASE} can={() => true} />); });
  await tick(50);
  await click("photo-order-pay-o1");
  await click("photo-order-method-stripe_terminal");
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  jest.useRealTimers();
});

test("the reader is charged the register's total and the charge pays the order, once", async () => {
  expect(q("photo-order-pay-submit")).toBeNull();                       // the reader has its own button
  expect(q("checkout-terminal-charge-photo").textContent).toMatch(/Charge the card · \$32\.03 on the reader/);
  await click("checkout-terminal-charge-photo");
  expect(posts("/pos/terminal/charges")[0][1]).toMatchObject({ amount: 32.03 });
  expect(posts("/pos/terminal/charges")[0][1].booking_id).toBeUndefined();
  expect(q("photo-order-method-cash").disabled).toBe(true);             // no changing your mind mid-charge
  expect(posts(`${BASE}/photo-orders/o1/checkout`)).toHaveLength(0);    // nothing is paid until the card goes through
  await tick();
  const sent = posts(`${BASE}/photo-orders/o1/checkout`);
  expect(sent).toHaveLength(1);
  expect(sent[0][1]).toEqual({ tenders: [{ method: "stripe_terminal", amount: 32.03, tendered_amount: null, notes: null, provider_ref: "pi_1" }],
    idempotency_key: "reader-pi_1" });
  await tick();
  expect(posts(`${BASE}/photo-orders/o1/checkout`)).toHaveLength(1);    // never twice
  expect(q("photo-order-pay")).toBeNull();                              // the sheet closed
  expect(q("photo-order-status-o1").textContent).toBe("Paid");
  expect(posAgent.printReceipt).toHaveBeenCalledWith("tok-print");
  expect(posAgent.openDrawer).not.toHaveBeenCalled();                   // a card sale does not open the drawer
  expect(posts("/pos/terminal/charges")).toHaveLength(1);
});

test("a card that went through but could not be saved is kept, said plainly, and saved again as the same charge", async () => {
  checkoutAnswer = () => Promise.reject({ response: { data: { detail: "This sale is already being processed. Wait a moment and try again." } } });
  await click("checkout-terminal-charge-photo");
  await tick();
  expect(q("photo-order-held").textContent).toMatch(/The card was charged \$32\.03, but the order isn't marked paid yet\./);
  expect(q("photo-order-held").textContent).toMatch(/This sale is already being processed/);
  expect(q("photo-order-held").textContent).toMatch(/Don't charge it again/);
  expect(q("checkout-terminal-charge-photo")).toBeNull();               // the reader is not offered a second time
  expect(q("checkout-terminal-status-photo").textContent).toMatch(/\$32\.03 charged/);
  // It cannot be closed and walked away from.
  await click("photo-order-pay-close");
  expect(q("photo-order-pay")).not.toBeNull();
  expect(posts("/pos/terminal/charges/pi_1/cancel")).toHaveLength(0);

  checkoutAnswer = () => Promise.resolve({ data: { order: PAID, summary: {}, pos: {} } });
  await click("photo-order-save-again");
  const sent = posts(`${BASE}/photo-orders/o1/checkout`);
  expect(sent).toHaveLength(2);
  expect(sent[1][1]).toEqual(sent[0][1]);                               // the same charge, the same key
  expect(posts("/pos/terminal/charges")).toHaveLength(1);
  expect(q("photo-order-pay")).toBeNull();
  expect(q("photo-order-status-o1").textContent).toBe("Paid");
});

test("no answer from the server also keeps the charge, and refunding it gives the card back", async () => {
  checkoutAnswer = () => Promise.reject(new Error("Network Error"));
  await click("checkout-terminal-charge-photo");
  await tick();
  expect(q("photo-order-held").textContent).toMatch(/The connection dropped before the answer came back\./);
  await click("checkout-terminal-refund-photo");
  expect(posts("/pos/terminal/charges/pi_1/refund-unused")).toHaveLength(1);
  expect(q("photo-order-held")).toBeNull();
  expect(q("checkout-terminal-charge-photo")).not.toBeNull();           // back to the start, nothing owed to the card
  expect(q("photo-order-method-cash").disabled).toBe(false);
  expect(q("photo-order-status-o1").textContent).toBe("Unpaid");
});

test("closing while waiting cancels the charge, and a declined card charges nothing", async () => {
  intentStatus = { status: "requires_action" };                          // still at the reader
  await click("checkout-terminal-charge-photo");
  await tick();
  expect(q("checkout-terminal-status-photo").textContent).toMatch(/Waiting for the card/);
  await click("photo-order-pay-close");
  expect(posts("/pos/terminal/charges/pi_1/cancel")).toHaveLength(1);
  expect(q("photo-order-pay")).toBeNull();
  expect(posts(`${BASE}/photo-orders/o1/checkout`)).toHaveLength(0);

  await click("photo-order-pay-o1");
  await click("photo-order-method-stripe_terminal");
  intentStatus = { status: "requires_payment_method", last_payment_error: "Your card was declined." };
  await click("checkout-terminal-charge-photo");
  await tick();
  expect(q("checkout-terminal-status-photo").textContent).toMatch(/Your card was declined\./);
  expect(q("checkout-terminal-retry-photo")).not.toBeNull();
  expect(posts(`${BASE}/photo-orders/o1/checkout`)).toHaveLength(0);
});

test("a cancel that lost the race to the card keeps the payment instead of dropping it", async () => {
  intentStatus = { status: "requires_action" };
  api.post.mockImplementation((url) => {
    if (url.endsWith("/preview")) return Promise.resolve({ data: { subtotal: 30, tax_amount: 2.03, total: 32.03 } });
    if (url === "/pos/terminal/charges") return Promise.resolve({ data: { payment_intent_id: "pi_1" } });
    if (url.endsWith("/cancel")) return Promise.resolve({ data: { ok: true, already_succeeded: true } });
    if (url.endsWith("/checkout")) return checkoutAnswer();
    return Promise.resolve({ data: {} });
  });
  await click("checkout-terminal-charge-photo");
  await tick();
  await click("photo-order-pay-close");
  await tick(50);
  const sent = posts(`${BASE}/photo-orders/o1/checkout`);
  expect(sent).toHaveLength(1);
  expect(sent[0][1].tenders[0]).toMatchObject({ method: "stripe_terminal", provider_ref: "pi_1" });
  expect(q("photo-order-status-o1").textContent).toBe("Paid");
});

test("Card (other) only records a card, says so, and never touches the reader", async () => {
  await click("photo-order-method-card");
  expect(q("photo-order-card-note").textContent).toMatch(/does not charge the card reader/);
  expect(q("photo-order-reader")).toBeNull();
  expect(q("photo-order-pay-submit").textContent).toBe("Record $32.03");
  await click("photo-order-pay-submit");
  const sent = posts(`${BASE}/photo-orders/o1/checkout`);
  expect(sent[0][1].tenders).toEqual([{ method: "card", amount: 32.03, tendered_amount: null, notes: null }]);
  expect(posts("/pos/terminal/charges")).toHaveLength(0);
});
