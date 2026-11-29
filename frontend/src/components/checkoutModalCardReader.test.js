/**
 * Checking a dog out with the Stripe Terminal card reader (owner,
 * 2026-10-18: "checking out a dog doesnt offer our card reader").
 *
 * Mounted — source-pinned text tests cannot execute the charge-and-poll
 * state machine this adds, and that state machine (not the markup around
 * it) is where a real bug would hide. Mirrors posMoneyPath.test.js's own
 * Stripe Terminal coverage for the Register, with the twist this screen
 * needs and the Register doesn't: a checkout can owe money for the stay
 * AND for merchandise bought at pickup in the same request, and those are
 * two separate real charges (server backing: backend/test_checkout_card_
 * reader.py).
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
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { success: jest.fn(), error: jest.fn() }) }));
jest.mock("../lib/auth", () => ({ useAuth: () => ({ can: () => true }) }));

const { api } = require("../lib/api");
const { toast } = require("sonner");

global.IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  const cryptoObj = (typeof window.crypto === "object" && window.crypto) || {};
  if (!cryptoObj.randomUUID) {
    try { cryptoObj.randomUUID = () => `test-${Math.random().toString(36).slice(2)}`; } catch { /* frozen */ }
  }
  try { Object.defineProperty(window, "crypto", { value: cryptoObj, configurable: true }); } catch { /* fine */ }
  if (typeof global.crypto === "undefined") global.crypto = cryptoObj;
});

// A plain $40 daycare pickup, no credits — the simplest case that still
// owes real money, so the reader option actually has something to charge.
const BOOKING = {
  id: "bk-1", dog_id: "d-1", dog_name: "Luna", client_id: "c-1", client_name: "Dana",
  service_type: "daycare", service_id: "svc-1", date: "2026-09-19",
  status: "checked_in", estimated_price: 40, unit_price: 40,
};
const SERVICES = [
  { id: "svc-1", name: "Daycare", service_type: "daycare", base_price: 40, active: true, is_default: true },
];
const LEASH = { kind: "product", id: "p-leash", name: "Leash", effective_price: 20.00, list_price: 20.00,
                in_stock: true, taxable: true, track_inventory: false };

let container, root, posted;

const GET = (extraProducts = []) => (url) => {
  const u = String(url);
  if (u.includes("checkout-group-preview")) return Promise.resolve({ data: { bookings: [BOOKING] } });
  if (u.includes("/pos/catalog")) return Promise.resolve({ data: { items: [LEASH, ...extraProducts] } });
  // Sales tax disabled — this file is about the card-reader flow, not tax math.
  if (u.includes("money-modifier-preview")) return Promise.resolve({ data: { sales_tax: { enabled: false, rate_pct: 0, applies: false } } });
  if (u.includes("discount-preview")) return Promise.resolve({ data: { eligible: false, preview_base_price: 40, discount: null } });
  if (u.includes("/clients/")) return Promise.resolve({ data: { credits: 0, account_balance: 0 } });
  return Promise.resolve({ data: {} });
};

const mockTerminal = (piId = "pi_test123") => {
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path) === "/pos/terminal/charges") return Promise.resolve({ data: { payment_intent_id: piId, status: "processing" } });
    if (String(path) === `/pos/terminal/charges/${piId}/cancel`) return Promise.resolve({ data: { ok: true } });
    if (String(path).includes("/check-out")) return Promise.resolve({ data: { ok: true, id: BOOKING.id } });
    return Promise.resolve({ data: {} });
  });
};

beforeEach(() => {
  jest.useFakeTimers();
  posted = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  api.get.mockReset();
  api.get.mockImplementation(GET());
  api.post.mockReset();
  api.post.mockResolvedValue({ data: {} });
  toast.mockClear?.();
  toast.success.mockClear();
  toast.error.mockClear();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container.remove();
  jest.useRealTimers();
});

const mount = async (bookingOverride) => {
  await act(async () => {
    root = createRoot(container);
    root.render(<CheckoutModal booking={bookingOverride || BOOKING} services={SERVICES} onClose={() => {}} />);
  });
  await settle();
};
const settle = async () => { await act(async () => { jest.advanceTimersByTime(50); }); };
const pollTick = async () => { await act(async () => { jest.advanceTimersByTime(1600); }); await settle(); };
const q = (id) => container.querySelector(`[data-testid="${id}"]`);
const click = async (id) => {
  const el = q(id);
  if (!el) throw new Error(`no [data-testid="${id}"]`);
  await act(async () => { el.click(); });
  await settle();
};
const setSelect = async (id, value) => {
  const el = q(id);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
};
const checkoutBody = () => (posted.find((p) => String(p.path).includes("/check-out")) || {}).body;

test("the reader is offered, charges the full amount, and gates Complete until it succeeds", async () => {
  mockTerminal();
  await mount();
  await setSelect("checkout-pay-method", "stripe_terminal");

  expect(q("checkout-terminal-charge-stay")).toBeTruthy();
  expect(q("checkout-terminal-charge-stay").textContent).toContain("40.00");
  expect(q("confirm-checkout").disabled).toBe(true);

  await click("checkout-terminal-charge-stay");
  expect(posted.some((p) => p.path === "/pos/terminal/charges" && p.body.amount === 40)).toBe(true);
  expect(q("checkout-terminal-status-stay")).toBeTruthy();
  expect(q("confirm-checkout").disabled).toBe(true); // still waiting on the reader

  await pollTick(); // the mocked /pos/terminal/charges/:id GET below resolves "succeeded"
  api.get.mockImplementation((url) =>
    String(url) === "/pos/terminal/charges/pi_test123"
      ? Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "succeeded" } })
      : GET()(url));
  await pollTick();

  expect(q("checkout-terminal-status-stay").textContent).toContain("40.00");
  expect(q("confirm-checkout").disabled).toBe(false);

  // (no second press: the checkout finishes by itself once the card goes through)
  expect(checkoutBody().payment_method).toBe("stripe_terminal");
  expect(checkoutBody().payment_provider_ref).toBe("pi_test123");
});

test("canceling a waiting reader charge tells the backend and leaves Complete disabled", async () => {
  mockTerminal();
  await mount();
  await setSelect("checkout-pay-method", "stripe_terminal");
  await click("checkout-terminal-charge-stay");
  expect(q("checkout-terminal-status-stay")).toBeTruthy();

  await click("checkout-terminal-cancel-stay");
  expect(posted.some((p) => p.path === "/pos/terminal/charges/pi_test123/cancel")).toBe(true);
  expect(q("checkout-terminal-charge-stay")).toBeTruthy(); // back to the idle "Charge" button
  expect(q("confirm-checkout").disabled).toBe(true);
});

test("a declined card shows why and offers Try again", async () => {
  mockTerminal();
  await mount();
  api.get.mockImplementation((url) =>
    String(url) === "/pos/terminal/charges/pi_test123"
      ? Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "requires_payment_method", last_payment_error: "Your card was declined." } })
      : GET()(url));
  await setSelect("checkout-pay-method", "stripe_terminal");
  await click("checkout-terminal-charge-stay");
  await pollTick();

  expect(q("checkout-terminal-status-stay").textContent).toContain("declined");
  expect(q("checkout-terminal-retry-stay")).toBeTruthy();
  expect(q("confirm-checkout").disabled).toBe(true);
});

test("stay AND merchandise together need two separate reader charges, each with its own PaymentIntent", async () => {
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path) === "/pos/terminal/charges") {
      // A fresh PaymentIntent id per call — amount tells the two charges apart.
      const piId = body.amount === 40 ? "pi_stay" : "pi_goods";
      return Promise.resolve({ data: { payment_intent_id: piId, status: "processing" } });
    }
    if (String(path).includes("/check-out")) return Promise.resolve({ data: { ok: true } });
    return Promise.resolve({ data: {} });
  });
  await mount();
  await click("checkout-shop-toggle");
  await click("checkout-product-add-p-leash");
  await setSelect("checkout-pay-method", "stripe_terminal");

  expect(q("checkout-terminal-charge-stay").textContent).toContain("40.00");
  expect(q("checkout-terminal-charge-goods").textContent).toContain("20.00");

  await click("checkout-terminal-charge-stay");
  await click("checkout-terminal-charge-goods");
  expect(q("confirm-checkout").disabled).toBe(true); // neither has actually succeeded yet

  api.get.mockImplementation((url) => {
    const u = String(url);
    if (u === "/pos/terminal/charges/pi_stay") return Promise.resolve({ data: { payment_intent_id: "pi_stay", status: "succeeded" } });
    if (u === "/pos/terminal/charges/pi_goods") return Promise.resolve({ data: { payment_intent_id: "pi_goods", status: "succeeded" } });
    return GET()(u);
  });
  await pollTick();

  expect(q("confirm-checkout").disabled).toBe(false);
  // (no second press: the checkout finishes by itself once the card goes through)
  // Two distinct real charges, kept on two distinct fields — the stay never
  // claims the goods' PaymentIntent, or vice versa.
  expect(checkoutBody().payment_method).toBe("stripe_terminal");
  expect(checkoutBody().payment_provider_ref).toBe("pi_stay");
  expect(checkoutBody().retail_payment_method).toBe("stripe_terminal");
  expect(checkoutBody().retail_payment_provider_ref).toBe("pi_goods");
});

test("while the reader is waiting, paying partial/on a tab is refused until that charge is cancelled", async () => {
  mockTerminal();
  await mount();
  await setSelect("checkout-pay-method", "stripe_terminal");
  await click("checkout-terminal-charge-stay");
  expect(q("checkout-terminal-status-stay")).toBeTruthy();

  // The reader is live: it is never just forgotten (sweep finding 11).
  await click("checkout-pay-mode-partial");
  expect(q("checkout-pay-method").value).toBe("stripe_terminal");
  await setSelect("checkout-pay-method", "cash");
  expect(q("checkout-pay-method").value).toBe("stripe_terminal");

  await click("checkout-terminal-cancel-stay");
  await click("checkout-pay-mode-partial");
  // The reader can't be split against a tab, so partial falls back to cash.
  expect(q("checkout-terminal-tender")).toBeFalsy();
  expect(q("checkout-pay-method").value).toBe("cash");
});

// Sweep finding 11 (2026-11-29): leaving the checkout never walks away from the reader.
const mountWithClose = async () => {
  const onClose = jest.fn();
  await act(async () => {
    root = createRoot(container);
    root.render(<CheckoutModal booking={BOOKING} services={SERVICES} onClose={onClose} />);
  });
  await settle();
  return onClose;
};

test("closing while the reader is waiting cancels the charge on the reader, then closes", async () => {
  mockTerminal();
  const onClose = await mountWithClose();
  await setSelect("checkout-pay-method", "stripe_terminal");
  await click("checkout-terminal-charge-stay");
  await click("checkout-close");
  expect(posted.some((p) => p.path === "/pos/terminal/charges/pi_test123/cancel")).toBe(true);
  expect(onClose).toHaveBeenCalledTimes(1);
});

test("the checkout can't be closed with a card charged, until that card is refunded", async () => {
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path) === "/pos/terminal/charges") return Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "processing" } });
    if (String(path).includes("/check-out")) return Promise.reject({ response: { status: 400, data: { detail: "Open the register first." } } });
    return Promise.resolve({ data: {} });
  });
  const onClose = await mountWithClose();
  await payOnReader();                                 // charged; the checkout itself is refused
  await click("checkout-close");
  expect(onClose).not.toHaveBeenCalled();

  await click("checkout-terminal-refund-stay");
  expect(posted.some((p) => p.path === "/pos/terminal/charges/pi_test123/refund-unused")).toBe(true);
  expect(q("checkout-terminal-charge-stay")).toBeTruthy();   // back to nothing charged
  await click("checkout-close");
  expect(onClose).toHaveBeenCalledTimes(1);
});

// Owner, 2026-11-29: "the reader worked took the payment but didnt check the
// dogs out". The card was really charged, then the screen lost it — charging
// again would bill the customer twice. The payment can be found and used.
test("a card payment already taken can be found and used instead of charging again", async () => {
  mockTerminal();
  api.get.mockImplementation((url, opts) =>
    String(url) === "/pos/terminal/unapplied-charges"
      ? Promise.resolve({ data: { charges: opts?.params?.amount === 40
          ? [{ payment_intent_id: "pi_paid_earlier", amount: 40, created_at: "2026-11-29T15:00:00+00:00", card: "Visa ending 4242" }] : [] } })
      : GET()(url));
  await mount();
  await setSelect("checkout-pay-method", "stripe_terminal");
  expect(q("confirm-checkout").disabled).toBe(true);

  await click("checkout-terminal-find-stay");
  expect(q("checkout-terminal-use-pi_paid_earlier")).toBeTruthy();
  await click("checkout-terminal-use-pi_paid_earlier");

  expect(q("checkout-terminal-status-stay").textContent).toContain("40.00");
  expect(posted.some((p) => p.path === "/pos/terminal/charges")).toBe(false); // the card is never charged a second time
  expect(q("confirm-checkout").disabled).toBe(false);
  // (no second press: the checkout finishes by itself once the card goes through)
  expect(checkoutBody().payment_method).toBe("stripe_terminal");
  expect(checkoutBody().payment_provider_ref).toBe("pi_paid_earlier");
});

test("looking for a payment that isn't there says so and leaves the charge button", async () => {
  mockTerminal();
  await mount();
  await setSelect("checkout-pay-method", "stripe_terminal");
  await click("checkout-terminal-find-stay");
  expect(q("checkout-terminal-find-none-stay")).toBeTruthy();
  expect(q("checkout-terminal-charge-stay")).toBeTruthy();
  expect(q("confirm-checkout").disabled).toBe(true);
});

test("Cancel pressed just after the card went through keeps the payment", async () => {
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path) === "/pos/terminal/charges") return Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "processing" } });
    if (String(path) === "/pos/terminal/charges/pi_test123/cancel") return Promise.resolve({ data: { ok: true, already_succeeded: true } });
    if (String(path).includes("/check-out")) return Promise.resolve({ data: { ok: true, id: BOOKING.id } });
    return Promise.resolve({ data: {} });
  });
  await mount();
  await setSelect("checkout-pay-method", "stripe_terminal");
  await click("checkout-terminal-charge-stay");
  await click("checkout-terminal-cancel-stay");

  expect(q("checkout-terminal-status-stay").textContent).toContain("charged");
  expect(q("confirm-checkout").disabled).toBe(false);
});

// Owner, 2026-11-29: "make it finish on its own after the card goes through".
const checkoutPosts = () => posted.filter((p) => String(p.path).includes("/check-out"));
const payOnReader = async () => {
  api.get.mockImplementation((url) =>
    String(url) === "/pos/terminal/charges/pi_test123"
      ? Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "succeeded" } })
      : GET()(url));
  await setSelect("checkout-pay-method", "stripe_terminal");
  await click("checkout-terminal-charge-stay");
  await pollTick();
  await settle();
};

test("the checkout finishes by itself, once, when the card goes through", async () => {
  mockTerminal();
  await mount();
  expect(checkoutPosts().length).toBe(0);
  await payOnReader();
  await pollTick();   // more time passing never sends it again
  expect(checkoutPosts().length).toBe(1);
  expect(checkoutPosts()[0].body.payment_provider_ref).toBe("pi_test123");
});

test("a refused checkout after the card went through is not retried in a loop: the button is there to press", async () => {
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path) === "/pos/terminal/charges") return Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "processing" } });
    if (String(path).includes("/check-out")) return Promise.reject({ response: { status: 400, data: { detail: "Open the register first." } } });
    return Promise.resolve({ data: {} });
  });
  await mount();
  await payOnReader();
  await pollTick();
  expect(checkoutPosts().length).toBe(1);
  expect(container.textContent).toContain("Open the register first.");
  expect(q("checkout-terminal-status-stay").textContent).toContain("charged");   // the payment is kept
  expect(q("confirm-checkout").disabled).toBe(false);
  await click("confirm-checkout");
  expect(checkoutPosts().length).toBe(2);
});

// Sweep finding 1 (2026-11-29): on a holiday the server adds the holiday rate
// to EVERY dog. The screen used to add it for the pressed dog only, so the
// reader was asked for too little and the checkout was refused afterwards.
test("a household on a holiday charges the reader every dog's holiday rate", async () => {
  mockTerminal();
  const SIS = { ...BOOKING, id: "bk-2", dog_id: "d-2", dog_name: "Nova", estimated_price: 40, checked_in_at: "2026-09-19T12:00:00Z",
                checkout_preview_total: 20, checkout_preview_discount: 20, checkout_preview_modifier: 5 };
  const ME = { ...BOOKING, checked_in_at: "2026-09-19T12:00:00Z", checkout_preview_total: 40, checkout_preview_discount: 0, checkout_preview_modifier: 10 };
  api.get.mockImplementation((url) => {
    const u = String(url);
    if (u.includes("checkout-group-preview")) return Promise.resolve({ data: { bookings: [ME, SIS] } });
    if (u.includes("money-modifier-preview")) return Promise.resolve({ data: {
      base_before: 40, seasonal_multiplier: 1.25, seasonal_label: "Thanksgiving", late_pickup_fee: 0, round_to_dollar: false,
      sales_tax: { enabled: false, rate_pct: 0, applies: false } } });
    return GET()(u);
  });
  await mount();
  await setSelect("checkout-pay-method", "stripe_terminal");
  // $40 + $20 for the dogs, $10 + $5 holiday rate.
  expect(q("checkout-terminal-charge-stay").textContent).toContain("75.00");
  expect(q("checkout-money-modifiers").textContent).toContain("15.00");
});

// Sweep finding 4 (2026-11-29): the total changing after the card was charged
// used to throw the charge away and ask for the card again (a double charge).
const setInput = async (id, value) => {
  const el = q(id);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
  await settle();
};
const refusingCheckout = () => {
  let n = 0;
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path) === "/pos/terminal/charges") { n += 1; return Promise.resolve({ data: { payment_intent_id: n === 1 ? "pi_test123" : "pi_second", status: "processing" } }); }
    if (String(path).includes("/check-out")) return Promise.reject({ response: { status: 400, data: { detail: "Open the register first." } } });
    return Promise.resolve({ data: {} });
  });
};

test("a total that changes after the card was charged keeps the charge and offers refund-then-recharge", async () => {
  refusingCheckout();
  await mount();
  await payOnReader();                               // $40 charged; the checkout itself is refused
  expect(q("checkout-terminal-status-stay").textContent).toContain("charged");

  await setInput("checkout-base-price", "45");       // the amount due is now $45
  expect(q("checkout-terminal-mismatch-stay").textContent).toContain("40.00");
  expect(q("checkout-terminal-mismatch-stay").textContent).toContain("45.00");
  expect(q("checkout-terminal-charge-stay")).toBeFalsy();   // never a plain "charge again" over a card already charged
  expect(q("confirm-checkout").disabled).toBe(true);
  expect(q("confirm-checkout").textContent).toContain("Sort out the card payment");

  await setInput("checkout-base-price", "40");       // put back: the same charge is good again
  expect(q("checkout-terminal-status-stay").textContent).toContain("charged");
  expect(q("confirm-checkout").disabled).toBe(false);

  await setInput("checkout-base-price", "45");
  await click("checkout-terminal-swap-stay");
  expect(posted.some((p) => p.path === "/pos/terminal/charges/pi_test123/refund-unused")).toBe(true);
  const charges = posted.filter((p) => p.path === "/pos/terminal/charges");
  expect(charges.map((p) => p.body.amount)).toEqual([40, 45]);   // the old one refunded first, then the right amount
});

test("with a card already charged, the payment method can't be switched away from the reader", async () => {
  refusingCheckout();
  await mount();
  await payOnReader();
  await setSelect("checkout-pay-method", "cash");
  expect(q("checkout-pay-method").value).toBe("stripe_terminal");
  expect(q("checkout-terminal-status-stay").textContent).toContain("charged");
});

// Sweep finding 9 (2026-11-29): a short daycare visit is charged the half-day
// rate by the server; the screen showed (and charged the reader) the full day.
test("a short daycare visit shows and charges the half-day price", async () => {
  mockTerminal();
  api.get.mockImplementation((url) => (String(url).includes("checkout-group-preview")
    ? Promise.resolve({ data: { bookings: [{ ...BOOKING, checked_in_at: "2026-09-19T12:00:00Z",
        checkout_preview_total: 20, checkout_preview_discount: 0, checkout_preview_modifier: 0, daycare_half_day: true }] } })
    : GET()(url)));
  await mount();
  expect(q("checkout-half-day")).toBeTruthy();
  await setSelect("checkout-pay-method", "stripe_terminal");
  expect(q("checkout-terminal-charge-stay").textContent).toContain("20.00");
});

// Owner follow-up (2026-11-29): a checkout left open across the half-day limit
// showed half while the server charged the full day. Complete asks again.
test("a checkout left open past the half-day limit is re-priced before anything is charged", async () => {
  mockTerminal();
  let asks = 0;
  const row = (half) => ({ ...BOOKING, checked_in_at: "2026-09-19T12:00:00Z", checkout_preview_discount: 0,
                           checkout_preview_modifier: 0, checkout_preview_total: half ? 20 : 40, daycare_half_day: half });
  api.get.mockImplementation((url) => {
    if (String(url).includes("checkout-group-preview")) { asks += 1; return Promise.resolve({ data: { bookings: [row(asks === 1)] } }); }
    return GET()(url);
  });
  await mount();
  expect(q("checkout-half-day")).toBeTruthy();            // opened inside the half-day limit: $20

  await click("confirm-checkout");                        // ...and pressed after it has passed
  expect(posted.some((p) => String(p.path).includes("/check-out"))).toBe(false);   // nothing charged at the old price
  expect(container.textContent).toContain("longer than a half day");
  expect(container.textContent).toContain("40.00");
  expect(q("checkout-half-day")).toBeFalsy();             // the screen now shows the full day

  await click("confirm-checkout");                        // the total has been seen: this one goes through
  expect(posted.filter((p) => String(p.path).includes("/check-out"))).toHaveLength(1);
});

// Sweep finding 21 (2026-11-29): a typed boarding price on a holiday. The server
// adds the surcharge worked out from the BOOKED price; the screen used to work
// it out from the typed price.
test("a typed boarding price on a holiday adds the surcharge on the booked price", async () => {
  mockTerminal();
  const STAY = { ...BOOKING, service_type: "boarding", date: "2026-09-17", end_date: "2026-09-19",
                 checked_in_at: "2026-09-17T12:00:00Z", estimated_price: 100, unit_price: 50 };
  api.get.mockImplementation((url) => {
    const u = String(url);
    if (u.includes("checkout-group-preview")) return Promise.resolve({ data: { bookings: [{ ...STAY, checkout_preview_total: 100, checkout_preview_modifier: 50 }] } });
    if (u.includes("money-modifier-preview")) return Promise.resolve({ data: {
      base_before: 100, seasonal_multiplier: 1.5, seasonal_label: "Holiday", late_pickup_fee: 0, round_to_dollar: false, modifier_total: 50,
      sales_tax: { enabled: false, rate_pct: 0, applies: false } } });
    if (u.includes("discount-preview")) return Promise.resolve({ data: { eligible: false, preview_base_price: 100, discount: null } });
    return GET()(u);
  });
  await mount(STAY);
  await setSelect("checkout-pay-method", "stripe_terminal");
  expect(q("checkout-terminal-charge-stay").textContent).toContain("150.00");   // $100 booked + $50 holiday
  await setInput("checkout-base-price", "80");
  expect(q("checkout-terminal-charge-stay").textContent).toContain("130.00");   // $80 typed + the same $50, not $80 × 1.5
});

// Sweep findings 7 and 8 (2026-11-29): a household's other dogs.
test("a household leaving early tells the server to charge the other dogs their early prices", async () => {
  mockTerminal();
  const STAY = { ...BOOKING, service_type: "boarding", date: "2026-09-17", end_date: "2026-09-22",
                 checked_in_at: "2026-09-17T12:00:00Z", estimated_price: 250, unit_price: 50 };
  const ME = { ...STAY, checkout_preview_total: 250, early_checkout_total: 100 };
  const SIS = { ...STAY, id: "bk-2", dog_id: "d-2", dog_name: "Nova", checkout_preview_total: 125, early_checkout_total: 50 };
  api.get.mockImplementation((url) => {
    const u = String(url);
    if (u.includes("checkout-group-preview")) return Promise.resolve({ data: { bookings: [ME, SIS] } });
    if (u.includes("early-checkout-quote")) return Promise.resolve({ data: { applicable: true, base_price: 100, units: 2, unit_price: 50, actual_end_date: "2026-09-19", original_end_date: "2026-09-22" } });
    if (u.includes("discount-preview")) return Promise.resolve({ data: { eligible: false, preview_base_price: 250, discount: null } });
    return GET()(u);
  });
  await mount(STAY);
  await setInput("checkout-base-price", "77");   // a price typed for the pressed dog
  await click("confirm-checkout");
  expect(checkoutBody().household_early_prices).toBe(true);
  expect(checkoutBody().base_price).toBe(77);
});

// Sweep finding 5 (2026-11-29): the server is told which checkout a charge and
// a "find that payment" are for, and the screen says where a payment came from.
test("charges and the payment search carry the checkout, and a found payment says where it was taken", async () => {
  mockTerminal();
  let asked = null;
  api.get.mockImplementation((url, opts) => {
    if (String(url) === "/pos/terminal/unapplied-charges") {
      asked = opts?.params;
      return Promise.resolve({ data: { charges: [
        { payment_intent_id: "pi_reg", amount: 40, created_at: "2026-11-29T15:00:00+00:00", card: "", started_from: "register" },
      ] } });
    }
    return GET()(url);
  });
  await mount();
  await setSelect("checkout-pay-method", "stripe_terminal");
  await click("checkout-terminal-find-stay");
  expect(asked).toEqual({ amount: 40, booking_id: "bk-1" });
  expect(q("checkout-terminal-from-pi_reg").textContent).toContain("Taken at the Register");

  await click("checkout-terminal-charge-stay");
  expect(posted.find((p) => p.path === "/pos/terminal/charges").body.booking_id).toBe("bk-1");
});

// Sweep finding 12 (2026-11-29): two minutes with no answer used to say the
// charge failed without cancelling the reader or asking whether the card went through.
const waitOutTheReader = async () => {
  await act(async () => { jest.advanceTimersByTime(125000); });
  await settle();
};
const neverAnswers = () => api.get.mockImplementation((url) =>
  String(url) === "/pos/terminal/charges/pi_test123"
    ? Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "processing" } })
    : GET()(url));

test("a reader that times out is cancelled, and a card that had gone through is kept", async () => {
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path) === "/pos/terminal/charges") return Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "processing" } });
    if (String(path) === "/pos/terminal/charges/pi_test123/cancel") return Promise.resolve({ data: { ok: true, already_succeeded: true } });
    if (String(path).includes("/check-out")) return Promise.reject({ response: { status: 400, data: { detail: "Open the register first." } } });
    return Promise.resolve({ data: {} });
  });
  neverAnswers();
  await mount();
  await setSelect("checkout-pay-method", "stripe_terminal");
  await click("checkout-terminal-charge-stay");
  await waitOutTheReader();
  expect(posted.some((p) => p.path === "/pos/terminal/charges/pi_test123/cancel")).toBe(true);
  expect(q("checkout-terminal-status-stay").textContent).toContain("charged");
});

test("a reader that times out with nothing charged is cancelled and says so", async () => {
  mockTerminal();   // the cancel answers plain ok
  neverAnswers();
  await mount();
  await setSelect("checkout-pay-method", "stripe_terminal");
  await click("checkout-terminal-charge-stay");
  await waitOutTheReader();
  expect(posted.some((p) => p.path === "/pos/terminal/charges/pi_test123/cancel")).toBe(true);
  expect(q("checkout-terminal-status-stay").textContent).toContain("didn't respond in time");
  expect(q("checkout-terminal-check-stay")).toBeFalsy();
});

test("if the reader can't be reached at all, it says to check for the payment before charging again", async () => {
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path) === "/pos/terminal/charges") return Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "processing" } });
    if (String(path) === "/pos/terminal/charges/pi_test123/cancel") return Promise.reject(new Error("Network Error"));
    return Promise.resolve({ data: {} });
  });
  api.get.mockImplementation((url) =>
    String(url) === "/pos/terminal/charges/pi_test123" ? Promise.reject(new Error("Network Error")) : GET()(url));
  await mount();
  await setSelect("checkout-pay-method", "stripe_terminal");
  await click("checkout-terminal-charge-stay");
  await waitOutTheReader();
  expect(q("checkout-terminal-status-stay").textContent).toContain("Couldn't reach the card reader");
  expect(q("checkout-terminal-check-stay")).toBeTruthy();
});
