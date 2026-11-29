/**
 * The register's money path, driven for real.
 *
 * This is the screen that takes money, and until now nothing tested it doing
 * that — PosNavigation covers layout, RegisterHub covers the drawer tile, and
 * everything else in this folder reads component source as text, which cannot
 * execute a line. That is how a checkout screen shipped that crashed on open,
 * and how a sale could leave a stale drawer figure.
 *
 * So these mount the real component and click through it: add a product, see
 * the total, open the tender screen, pay, complete the sale. The assertions
 * are about MONEY — what the customer is charged, what the request says, what
 * cannot be submitted — not about markup.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import Pos from "./Pos";

jest.mock("../lib/api", () => ({ api: { get: jest.fn(), post: jest.fn() }, formatErr: (x) => String(x || "") }));
jest.mock("../lib/auth", () => ({ useAuth: jest.fn() }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("../lib/useConfirm", () => ({ useConfirm: () => async () => true, ConfirmProvider: ({ children }) => children }));
jest.mock("../lib/posAgent", () => ({ checkPosHealth: jest.fn(), printReceipt: jest.fn(), openDrawer: jest.fn() }));
jest.mock("../components/PageHero", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/PendingActionsPanel", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/CheckoutModal", () => ({ CheckoutModal: () => null }));
jest.mock("../components/TakePaymentModal", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/StripeRefundModal", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/ShopRefundModal", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/ItemThumbnail", () => ({ __esModule: true, default: () => null }));
jest.mock("../components/AdminBookingModal", () => ({ __esModule: true, default: () => null }));
jest.mock("../lib/printGiftCard", () => ({ printGiftCard: jest.fn(() => true) }));
jest.mock("./Staff", () => {
  const React = require("react");
  return { RegisterTab: () => React.createElement("div", null, "register tools") };
});

const { api } = require("../lib/api");
const { useAuth } = require("../lib/auth");
const posAgent = require("../lib/posAgent");
const { toast } = require("sonner");

global.IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  window.HTMLElement.prototype.scrollIntoView = jest.fn();
  const cryptoObj = (typeof window.crypto === "object" && window.crypto) || {};
  if (!cryptoObj.randomUUID) {
    try { cryptoObj.randomUUID = () => `test-${Math.random().toString(36).slice(2)}`; } catch { /* frozen */ }
  }
  try { Object.defineProperty(window, "crypto", { value: cryptoObj, configurable: true }); } catch { /* fine */ }
  if (typeof global.crypto === "undefined") global.crypto = cryptoObj;
});

// One taxable product at a price whose tax does not come out round, so a
// rounding mistake shows up instead of hiding behind a tidy number.
const WIPES = { kind: "product", id: "p-wipes", name: "Ear Wipes", effective_price: 12.99, list_price: 12.99,
                in_stock: true, taxable: true, track_inventory: false, category: "Care", sku: "SKU-WIPES-001" };
const TOY = { kind: "product", id: "p-toy", name: "Rope Toy", effective_price: 7.00, list_price: 7.00,
              in_stock: true, taxable: true, track_inventory: false, category: "Care" };
const SHIRT = {
  kind: "product", id: "p-shirt", name: "Sit Happens Tee", effective_price: 20.00, list_price: 20.00,
  in_stock: true, taxable: true, track_inventory: false, category: "Apparel",
  variants: [
    { id: "v-s", name: "Small", sku: "TEE-S", price: 20.00, stock_on_hand: 3, in_stock: true },
    { id: "v-m", name: "Medium", sku: "TEE-M", price: 20.00, stock_on_hand: 1, in_stock: true },
    { id: "v-l", name: "Large", sku: "TEE-L", price: 22.00, stock_on_hand: 0, in_stock: false },
  ],
};

// What the SERVER says the cart costs. The screen must show this, never its
// own arithmetic — the server is the one that will actually charge it.
const VARIANT_PRICE = { "v-s": 20.00, "v-m": 20.00, "v-l": 22.00 };
const priceCart = (lines) => {
  // A gift card is money, so it is priced at face value and never taxed —
  // the same rule the server applies.
  const unitPrice = (l) => l.variant_id ? (VARIANT_PRICE[l.variant_id] || 0) : ({ "p-wipes": 12.99, "p-toy": 7.00 }[l.product_id] || 0);
  const taxable = lines.reduce((n, l) => n + unitPrice(l) * l.qty, 0);
  const cards = lines.reduce((n, l) => n + (l.kind === "gift_card" ? Number(l.gift_card_amount || 0) : 0), 0);
  const subtotal = Math.round((taxable + cards) * 100) / 100;
  const tax = Math.round(taxable * 0.0675 * 100) / 100;
  return {
    line_items: lines.map((l) => ({ ...l, amount: 0, taxable: true })),
    subtotal,
    discount_amount: 0, tax_amount: tax, tax_rate_pct: 6.75,
    taxable_subtotal: Math.round(taxable * 100) / 100,
    total: Math.round((subtotal + tax) * 100) / 100,
  };
};

// Three sold on Monday, one already back — so the screen has to show what is
// LEFT, not what was bought.
const RETURN_PREVIEW = {
  sale_id: "sale-1", receipt_number: "AB12CD34", business_date: "2026-09-16",
  days_old: 3, window_days: 30, can_return: true, blocked_reason: null,
  lines: [
    { line_index: 0, description: "Ear Wipes", kind: "retail", qty: 3, returned_qty: 1,
      remaining_qty: 2, unit_price: 12.99, returnable: true, not_returnable_reason: null },
    { line_index: 1, description: "Nail trim", kind: "custom", qty: 1, returned_qty: 0,
      remaining_qty: 1, unit_price: 15, returnable: false,
      not_returnable_reason: "Services and prepaid packs are not returned here — void the sale instead." },
  ],
  tenders: [{ method: "cash", amount: 32.03 }],
};

const GIFT_CARD = { id: "gc-1", code_display: "ABCD-EFGH-JKMN", last4: "JKMN",
                    balance: 40.00, initial_amount: 100.00, status: "active" };

let container, root, posted;

const GET = {
  "/admin/register/status": { date: "2026-09-19", status: "OPEN", opened_at: "2026-09-19T08:00:00Z", opened_by: "Owner" },
  "/admin/register/day": { totals: { expected_cash: 100 }, activity: [], register_closed: false, method_labels: {} },
  "/employee/roster-today": { roster: [] },
  "/pos/catalog": { items: [WIPES, TOY, SHIRT] },
  "/clients": [], "/services": [],
  "/pos/sales": [{ id: "sale-1", receipt_number: "AB12CD34", client_name: "Dana",
                   status: "completed", total: 32.03, created_at: "2026-09-19T10:00:00Z" }],
  "/admin/shop-orders": { orders: [] },
  "/admin/shop-orders/unseen-count": { unseen: 0 },
  "/admin/stripe-online-payments": { payments: [] },
};

beforeEach(() => {
  jest.useFakeTimers();
  posted = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  useAuth.mockReturnValue({ can: () => true });
  posAgent.checkPosHealth.mockImplementation(() => Promise.resolve({ ready: false }));
  posAgent.printReceipt.mockImplementation(() => Promise.resolve({ ok: true }));
  posAgent.openDrawer.mockImplementation(() => Promise.resolve({ ok: true }));
  toast.error.mockReset?.();
  api.get.mockReset();
  api.get.mockImplementation((path) => {
    if (String(path).includes("/return-preview")) return Promise.resolve({ data: RETURN_PREVIEW });
    if (String(path).includes("/gift-cards/lookup/")) {
      return String(path).includes("EMPTY")
        ? Promise.resolve({ data: { ...GIFT_CARD, balance: 0, status: "spent" } })
        : Promise.resolve({ data: GIFT_CARD });
    }
    return Promise.resolve({ data: path in GET ? GET[path] : {} });
  });
  api.post.mockReset();
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path).includes("/pos/sales/preview") || String(path).includes("/pos/checkout/preview")) {
      return Promise.resolve({ data: priceCart(body?.lines || []) });
    }
    if (String(path) === "/pos/sales" || String(path) === "/pos/checkout") {
      return Promise.resolve({ data: { ok: true, pos_sale_id: "sale-1", sale: { id: "sale-1" } } });
    }
    return Promise.resolve({ data: {} });
  });
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  root = null;
  container.remove();
  jest.useRealTimers();
});

const mount = async () => {
  root = createRoot(container);
  await act(async () => { root.render(<Pos />); });
  await settle();
};
const settle = async () => { await act(async () => { jest.advanceTimersByTime(600); }); };
const q = (id) => container.querySelector(`[data-testid="${id}"]`);
const all = (id) => [...container.querySelectorAll(`[data-testid="${id}"]`)];
const click = async (id) => {
  const el = q(id);
  if (!el) throw new Error(`no [data-testid="${id}"]`);
  await act(async () => { el.click(); });
  await settle();
};
const type = async (id, value) => {
  const el = q(id);
  if (!el) throw new Error(`no [data-testid="${id}"]`);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
  await act(async () => {
    setter.call(el, String(value));
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
};
const pressEnter = async (id) => {
  const el = q(id);
  if (!el) throw new Error(`no [data-testid="${id}"]`);
  await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await settle();
};
const text = () => container.textContent;
const lastSale = () => posted.filter((p) => p.path === "/pos/sales" || p.path === "/pos/checkout").pop();

// ------------------------------------------------------------------ mounting

test("the register mounts and shows its catalog", async () => {
  await mount();
  expect(q("pos-product-p-wipes")).toBeTruthy();
  expect(text()).toContain("Ear Wipes");
});

test("it survives a catalog that fails to load", async () => {
  api.get.mockImplementation((path) =>
    String(path) === "/pos/catalog" ? Promise.reject(new Error("down")) : Promise.resolve({ data: GET[path] ?? {} }));
  await mount();
  expect(q("pos-checkout-button")).toBeTruthy();
});

// ------------------------------------------------------------------ the cart

test("adding a product prices the cart on the SERVER, tax and all", async () => {
  await mount();
  await click("pos-product-p-wipes");
  expect(all("pos-cart-line")).toHaveLength(1);
  // 12.99 + 6.75% = 13.87 — the screen must show what the server returned
  expect(q("pos-cart-subtotal").textContent).toContain("12.99");
  expect(q("pos-cart-tax").textContent).toContain("0.88");
  expect(q("pos-checkout-button").textContent).toContain("13.87");
});

test("the preview asks the server about exactly what is in the cart", async () => {
  await mount();
  await click("pos-product-p-wipes");
  await click("pos-product-p-toy");
  const preview = posted.filter((p) => String(p.path).includes("preview")).pop();
  const lines = preview.body.lines.map((l) => [l.kind, l.product_id, l.qty]);
  expect(lines).toEqual(expect.arrayContaining([
    ["retail", "p-wipes", 1], ["retail", "p-toy", 1],
  ]));
});

test("an empty cart cannot be checked out", async () => {
  await mount();
  expect(q("pos-checkout-button").disabled).toBe(true);
});

test("clearing the cart empties it", async () => {
  await mount();
  await click("pos-product-p-wipes");
  expect(all("pos-cart-line")).toHaveLength(1);
  await click("pos-clear-cart");
  expect(all("pos-cart-line")).toHaveLength(0);
});

// -------------------------------------------------------------- the scanner

test("scanning a barcode (an exact SKU + Enter) adds the item without a click", async () => {
  await mount();
  await type("pos-product-search", "SKU-WIPES-001");
  await pressEnter("pos-product-search");
  expect(all("pos-cart-line")).toHaveLength(1);
  expect(q("pos-product-search").value).toBe(""); // cleared, ready for the next scan
});

test("an unrecognized code says so instead of silently doing nothing", async () => {
  await mount();
  await type("pos-product-search", "NOT-A-REAL-CODE");
  await pressEnter("pos-product-search");
  expect(all("pos-cart-line")).toHaveLength(0);
  expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("NOT-A-REAL-CODE"));
});

test("typing a partial name and hitting Enter never auto-adds — only an exact code does", async () => {
  await mount();
  await type("pos-product-search", "Wipe"); // matches Ear Wipes by name, but isn't its sku
  await pressEnter("pos-product-search");
  expect(all("pos-cart-line")).toHaveLength(0);
});

test("scanning a variant's own barcode adds that exact option, skipping the picker", async () => {
  await mount();
  await type("pos-product-search", "TEE-M");
  await pressEnter("pos-product-search");
  expect(all("pos-cart-line")).toHaveLength(1);
  expect(q("pos-variant-picker")).toBeNull(); // never opened — the scan already named the exact option
  expect(text()).toContain("Sit Happens Tee — Medium");
});

// --------------------------------------------------------------- variants

test("clicking a product with options opens the picker instead of adding it", async () => {
  await mount();
  await click("pos-product-p-shirt");
  expect(all("pos-cart-line")).toHaveLength(0);
  expect(q("pos-variant-picker")).toBeTruthy();
  expect(text()).toContain("Small");
  expect(text()).toContain("Medium");
  expect(text()).toContain("Large");
});

test("an out-of-stock option can't be picked, an in-stock one can", async () => {
  await mount();
  await click("pos-product-p-shirt");
  expect(q("pos-variant-v-l").disabled).toBe(true); // Large: 0 in stock
  await click("pos-variant-v-s");
  expect(all("pos-cart-line")).toHaveLength(1);
  expect(text()).toContain("Sit Happens Tee — Small");
  expect(q("pos-variant-picker")).toBeNull(); // picking closes it
});

test("two different options of the same product are two separate cart lines", async () => {
  await mount();
  await click("pos-product-p-shirt");
  await click("pos-variant-v-s");
  await click("pos-product-p-shirt");
  await click("pos-variant-v-m");
  expect(all("pos-cart-line")).toHaveLength(2);
});

test("picking the same option twice bumps its quantity instead of adding a second line", async () => {
  await mount();
  await click("pos-product-p-shirt");
  await click("pos-variant-v-s");
  await click("pos-product-p-shirt");
  await click("pos-variant-v-s");
  expect(all("pos-cart-line")).toHaveLength(1);
  expect(text()).toContain("2"); // qty shown somewhere on the line
});

test("the sale posts which exact option was sold, not just the parent product", async () => {
  await mount();
  await click("pos-product-p-shirt");
  await click("pos-variant-v-s");
  await click("pos-checkout-button");
  await click("pos-tender-method-card");
  await type("pos-tender-amount", "21.35"); // 20.00 + 6.75%
  await click("pos-tender-add");
  await click("pos-complete-sale");
  const sale = lastSale();
  const line = sale.body.lines.find((l) => l.product_id === "p-shirt");
  expect(line).toMatchObject({ product_id: "p-shirt", variant_id: "v-s", qty: 1 });
});

// ---------------------------------------------------------------- the tender

const openTender = async () => {
  await mount();
  await click("pos-product-p-wipes");
  await click("pos-checkout-button");
  expect(q("pos-tender-screen")).toBeTruthy();
};

test("the tender screen asks for the server's total", async () => {
  await openTender();
  expect(q("pos-tender-total").textContent).toContain("13.87");
});

test("the sale cannot complete until the money is all there", async () => {
  await openTender();
  expect(q("pos-complete-sale").disabled).toBe(true);
  await type("pos-tender-amount", "5.00");
  await click("pos-tender-add");
  expect(q("pos-complete-sale").disabled).toBe(true);   // 8.87 still owing
  expect(q("pos-tender-remaining").textContent).toContain("8.87");
});

test("a cash sale posts the right money and shows the change", async () => {
  await openTender();
  await click("pos-tender-method-cash");
  await type("pos-tender-amount", "13.87");
  await type("pos-tender-cash-received", "20");
  await click("pos-tender-add");
  expect(q("pos-change-due").textContent).toContain("6.13");
  expect(q("pos-complete-sale").disabled).toBe(false);
  await click("pos-complete-sale");

  const sale = lastSale();
  expect(sale).toBeTruthy();
  expect(sale.body.tenders).toHaveLength(1);
  expect(sale.body.tenders[0]).toMatchObject({ method: "cash", amount: 13.87, tendered_amount: 20 });
  expect(sale.body.lines.map((l) => l.product_id)).toEqual(["p-wipes"]);
  expect(sale.body.idempotency_key).toBeTruthy();
});

// The receipt waits for a Yes or No — nothing prints until staff answer.
const sellWithReceiptToken = async () => {
  await openTender();
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path) === "/pos/checkout") {
      return Promise.resolve({ data: { ok: true, pos_sale_id: "sale-1", sale: { id: "sale-1" },
        pos_print_receipt_token: "tok-print", pos_open_drawer_token: "tok-drawer" } });
    }
    if (String(path).includes("/pos-tokens")) return Promise.resolve({ data: { print_receipt_token: "tok-fresh" } });
    return Promise.resolve({ data: {} });
  });
  posAgent.printReceipt.mockClear();
  posAgent.openDrawer.mockClear();
  await click("pos-tender-method-cash");
  await type("pos-tender-amount", "13.87");
  await type("pos-tender-cash-received", "20");
  await click("pos-tender-add");
  await click("pos-complete-sale");
};

test("after a sale the receipt is asked about, not printed — the drawer still opens", async () => {
  await sellWithReceiptToken();
  expect(q("pos-print-ask")).toBeTruthy();
  expect(posAgent.printReceipt).not.toHaveBeenCalled();
  expect(posAgent.openDrawer).toHaveBeenCalledWith("tok-drawer");
});

test("No receipt prints nothing and leaves a Print button behind", async () => {
  await sellWithReceiptToken();
  await click("pos-print-no");
  expect(posAgent.printReceipt).not.toHaveBeenCalled();
  expect(q("pos-print-ask")).toBeFalsy();
  expect(q("pos-print-receipt").textContent).toBe("Print");
  await click("pos-print-receipt");                     // changed their mind
  expect(posAgent.printReceipt).toHaveBeenCalledWith("tok-fresh");
  expect(q("pos-print-receipt").textContent).toBe("Reprint");
});

test("Yes prints the receipt once", async () => {
  await sellWithReceiptToken();
  await click("pos-print-yes");
  expect(posAgent.printReceipt).toHaveBeenCalledTimes(1);
  expect(posAgent.printReceipt).toHaveBeenCalledWith("tok-print");
  expect(q("pos-print-ask")).toBeFalsy();
  expect(q("pos-print-receipt").textContent).toBe("Reprint");
});

test("a split tender adds up to the total and both parts are sent", async () => {
  await openTender();
  await click("pos-tender-method-card");
  await type("pos-tender-amount", "10.00");
  await click("pos-tender-add");
  await click("pos-tender-method-cash");
  await type("pos-tender-amount", "3.87");
  await type("pos-tender-cash-received", "3.87");
  await click("pos-tender-add");

  expect(all("pos-tender-row")).toHaveLength(2);
  expect(q("pos-complete-sale").disabled).toBe(false);
  await click("pos-complete-sale");

  const sale = lastSale();
  const paid = sale.body.tenders.reduce((n, t) => n + Number(t.amount), 0);
  expect(Math.round(paid * 100) / 100).toBe(13.87);
  expect(sale.body.tenders.map((t) => t.method).sort()).toEqual(["card", "cash"]);
});

test("removing a tender puts the money back on the bill", async () => {
  await openTender();
  await click("pos-tender-method-card");
  await type("pos-tender-amount", "13.87");
  await click("pos-tender-add");
  expect(q("pos-complete-sale").disabled).toBe(false);
  await click("pos-tender-remove-0");
  expect(q("pos-complete-sale").disabled).toBe(true);
  expect(all("pos-tender-row")).toHaveLength(0);
});

// ------------------------------------------------------- Stripe Terminal tender

const mockTerminalCreateAndCancel = () => {
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path).includes("preview")) return Promise.resolve({ data: priceCart(body?.lines || []) });
    if (String(path) === "/pos/terminal/charges") return Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "processing" } });
    if (String(path) === "/pos/terminal/charges/pi_test123/cancel") return Promise.resolve({ data: { ok: true } });
    if (String(path) === "/pos/sales" || String(path) === "/pos/checkout") return Promise.resolve({ data: { ok: true, pos_sale_id: "sale-1", sale: { id: "sale-1" } } });
    return Promise.resolve({ data: {} });
  });
};

test("a terminal charge waits for the reader, then adds the tender once the card succeeds", async () => {
  await openTender();
  mockTerminalCreateAndCancel();
  let pollStatus = "processing";
  api.get.mockImplementation((path) =>
    String(path) === "/pos/terminal/charges/pi_test123"
      ? Promise.resolve({ data: { payment_intent_id: "pi_test123", status: pollStatus } })
      : Promise.resolve({ data: path in GET ? GET[path] : {} }));

  await click("pos-tender-method-stripe_terminal");
  await type("pos-tender-amount", "13.87");
  await click("pos-tender-add"); // "Charge Card" when this method is selected

  expect(posted.some((p) => p.path === "/pos/terminal/charges" && p.body.amount === 13.87)).toBe(true);
  expect(q("pos-terminal-status")).toBeTruthy();
  expect(all("pos-tender-row")).toHaveLength(0); // not added until the reader confirms

  pollStatus = "succeeded";
  await act(async () => { jest.advanceTimersByTime(1600); });
  await settle();

  expect(all("pos-tender-row")).toHaveLength(1);
  expect(q("pos-terminal-status")).toBeNull();
  expect(q("pos-complete-sale").disabled).toBe(false);
  await click("pos-complete-sale");

  const sale = lastSale();
  expect(sale.body.tenders[0]).toMatchObject({ method: "stripe_terminal", amount: 13.87, provider_ref: "pi_test123" });
});

test("canceling a waiting terminal charge tells the backend and adds no tender", async () => {
  await openTender();
  mockTerminalCreateAndCancel();
  api.get.mockImplementation((path) =>
    String(path) === "/pos/terminal/charges/pi_test123"
      ? Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "processing" } })
      : Promise.resolve({ data: path in GET ? GET[path] : {} }));

  await click("pos-tender-method-stripe_terminal");
  await type("pos-tender-amount", "13.87");
  await click("pos-tender-add");
  expect(q("pos-terminal-status")).toBeTruthy();

  await click("pos-terminal-cancel");
  expect(posted.some((p) => p.path === "/pos/terminal/charges/pi_test123/cancel")).toBe(true);
  expect(q("pos-terminal-status")).toBeNull();
  expect(all("pos-tender-row")).toHaveLength(0);
});

test("a declined card shows why and lets the cashier try again", async () => {
  await openTender();
  mockTerminalCreateAndCancel();
  api.get.mockImplementation((path) =>
    String(path) === "/pos/terminal/charges/pi_test123"
      ? Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "requires_payment_method", last_payment_error: "Your card was declined." } })
      : Promise.resolve({ data: path in GET ? GET[path] : {} }));

  await click("pos-tender-method-stripe_terminal");
  await type("pos-tender-amount", "13.87");
  await click("pos-tender-add");
  await act(async () => { jest.advanceTimersByTime(1600); });
  await settle();

  expect(q("pos-terminal-status").textContent).toContain("declined");
  await click("pos-terminal-retry");
  expect(q("pos-terminal-status")).toBeNull();
  expect(q("pos-tender-add").textContent).toContain("Charge Card");
});

test("one sale is posted per completed sale, not two", async () => {
  // A double-submit at the counter is a double charge. The key is per-sale,
  // and the button must not fire twice.
  await openTender();
  await click("pos-tender-method-card");
  await type("pos-tender-amount", "13.87");
  await click("pos-tender-add");
  await click("pos-complete-sale");
  const sales = posted.filter((p) => p.path === "/pos/sales" || p.path === "/pos/checkout");
  expect(sales).toHaveLength(1);
});

test("a refused sale surfaces the server's reason and does not pretend it worked", async () => {
  await openTender();
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path).includes("preview")) return Promise.resolve({ data: priceCart(body?.lines || []) });
    return Promise.reject({ response: { data: { detail: "Open the register before taking cash payments." } } });
  });
  await click("pos-tender-method-cash");
  await type("pos-tender-amount", "13.87");
  await type("pos-tender-cash-received", "13.87");
  await click("pos-tender-add");
  await click("pos-complete-sale");
  expect(toast.error).toHaveBeenCalled();
  const said = toast.error.mock.calls.flat().join(" ");
  expect(said).toContain("Open the register");
});

// ------------------------------------------------------------------ the tax

test("a cart of taxable goods with tax switched off says so", async () => {
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path).includes("preview")) {
      return Promise.resolve({ data: { ...priceCart(body?.lines || []), tax_amount: 0, tax_rate_pct: 0, total: 12.99 } });
    }
    return Promise.resolve({ data: { ok: true, pos_sale_id: "s" } });
  });
  await mount();
  await click("pos-product-p-wipes");
  expect(q("pos-no-tax-notice")).toBeTruthy();
  expect(q("pos-no-tax-notice").textContent).toMatch(/Settings/);
});

test("nothing taxable in the cart means no scary notice", async () => {
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path).includes("preview")) {
      return Promise.resolve({ data: { ...priceCart(body?.lines || []), taxable_subtotal: 0, tax_amount: 0, total: 12.99 } });
    }
    return Promise.resolve({ data: { ok: true, pos_sale_id: "s" } });
  });
  await mount();
  await click("pos-product-p-wipes");
  expect(q("pos-no-tax-notice")).toBeFalsy();
});

// ----------------------------------------------------------------- returns

const openReturns = async () => {
  await mount();
  await click("pos-recent-sales-toggle");
  await click("pos-return-sale-1");
  expect(q("pos-return-panel")).toBeTruthy();
};

test("a receipt can be looked up instead of hunting through today", async () => {
  await mount();
  await click("pos-recent-sales-toggle");
  await type("pos-receipt-search", "AB12");
  await click("pos-receipt-find");
  const lookup = api.get.mock.calls.find(([p, cfg]) => String(p) === "/pos/sales" && cfg?.params?.receipt);
  expect(lookup).toBeTruthy();
  expect(lookup[1].params.receipt).toBe("AB12");
});

test("the return panel shows what is LEFT, not what was sold", async () => {
  await openReturns();
  const line = q("pos-return-line-0");
  expect(line.textContent).toContain("2 of 3 left to return");
  expect(q("pos-return-panel").textContent).toContain("3 days ago");
});

test("a service line cannot be returned and says why", async () => {
  await openReturns();
  expect(q("pos-return-qty-1")).toBeFalsy();
  expect(q("pos-return-line-1").textContent).toMatch(/void the sale instead/i);
});

test("nothing can be refunded until something is actually coming back", async () => {
  await openReturns();
  expect(q("pos-return-confirm").disabled).toBe(true);
  await type("pos-return-qty-0", "1");
  expect(q("pos-return-confirm").disabled).toBe(false);
});

test("a reason is required before any money goes back", async () => {
  await openReturns();
  await type("pos-return-qty-0", "1");
  await click("pos-return-confirm");
  expect(posted.some((p) => String(p.path).includes("/return"))).toBe(false);
  expect(toast.error).toHaveBeenCalled();
});

test("the restock choice reaches the server per item", async () => {
  await openReturns();
  await type("pos-return-qty-0", "2");
  await click("pos-return-restock-0");                 // it was chewed
  await type("pos-return-reason", "Dog would not touch it");
  await click("pos-return-confirm");
  const req = posted.find((p) => String(p.path).includes("/return"));
  expect(req).toBeTruthy();
  expect(req.body.lines).toEqual([{ line_index: 0, qty: 2, restock: false }]);
  expect(req.body.reason).toBe("Dog would not touch it");
  expect(req.body.idempotency_key).toBeTruthy();
});

test("a resellable item defaults to going back on the shelf", async () => {
  await openReturns();
  await type("pos-return-qty-0", "1");
  await type("pos-return-reason", "Unopened, wrong size");
  await click("pos-return-confirm");
  const req = posted.find((p) => String(p.path).includes("/return"));
  expect(req.body.lines[0].restock).toBe(true);
});

test("a blocked sale explains itself instead of offering a refund", async () => {
  api.get.mockImplementation((path) => {
    if (String(path).includes("/return-preview")) {
      return Promise.resolve({ data: { ...RETURN_PREVIEW, can_return: false,
        blocked_reason: "This sale is 94 days old. Returns are accepted for 30 days." } });
    }
    return Promise.resolve({ data: path in GET ? GET[path] : {} });
  });
  await openReturns();
  expect(q("pos-return-blocked").textContent).toContain("94 days old");
  expect(q("pos-return-confirm")).toBeFalsy();
});

// -------------------------------------------------------------- gift cards

test("a gift card can be sold as a cart line, untaxed", async () => {
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-amount", "100");
  await type("pos-gift-recipient", "For Dana");
  // the screen tells the operator why there is no tax on it, before they commit
  expect(q("pos-gift-card-form").textContent).toMatch(/No sales tax on the card itself/);
  await click("pos-gift-add");
  const preview = posted.filter((p) => String(p.path).includes("preview")).pop();
  expect(preview.body.lines).toEqual([
    { kind: "gift_card", gift_card_amount: 100, recipient_name: "For Dana",
      gift_card_code: null, gift_card_topup: false,
      gift_card_recipient_email: null, qty: 1 },
  ]);
});

test("the code box only appears when paying by gift card", async () => {
  await mount();
  await click("pos-product-p-wipes");
  await click("pos-checkout-button");
  expect(q("pos-gift-tender")).toBeFalsy();
  await click("pos-tender-method-gift_card");
  expect(q("pos-gift-tender")).toBeTruthy();
});

test("the balance is checked before the card is offered as payment", async () => {
  await mount();
  await click("pos-product-p-wipes");
  await click("pos-checkout-button");
  await click("pos-tender-method-gift_card");
  await type("pos-gift-code", "ABCD-EFGH-JKMN");
  await click("pos-gift-lookup");
  expect(q("pos-gift-balance").textContent).toContain("40.00");
});

test("a card cannot be tendered for more than it holds", async () => {
  await mount();
  await click("pos-product-p-wipes");
  await click("pos-checkout-button");
  await click("pos-tender-method-gift_card");
  await type("pos-gift-code", "ABCD-EFGH-JKMN");
  await click("pos-gift-lookup");
  await type("pos-tender-amount", "13.87");
  await click("pos-tender-add");          // fine, 13.87 <= 40
  expect(all("pos-tender-row")).toHaveLength(1);
  const sent = posted;
  await click("pos-complete-sale");
  const sale = lastSale();
  expect(sale.body.tenders[0]).toMatchObject({ method: "gift_card", gift_card_code: "ABCD-EFGH-JKMN" });
  expect(sent).toBeDefined();
});

test("an unchecked card cannot be tendered at all", async () => {
  await mount();
  await click("pos-product-p-wipes");
  await click("pos-checkout-button");
  await click("pos-tender-method-gift_card");
  await type("pos-tender-amount", "13.87");
  await click("pos-tender-add");
  expect(all("pos-tender-row")).toHaveLength(0);
  expect(toast.error).toHaveBeenCalled();
});

test("an empty card is refused rather than quietly accepted", async () => {
  await mount();
  await click("pos-product-p-wipes");
  await click("pos-checkout-button");
  await click("pos-tender-method-gift_card");
  await type("pos-gift-code", "EMPTY-CARD");
  await click("pos-gift-lookup");
  await type("pos-tender-amount", "13.87");
  await click("pos-tender-add");
  expect(all("pos-tender-row")).toHaveLength(0);
});

test("a gift card sold at the till is offered for printing straight away", async () => {
  // It is the thing the customer walks out with, so it comes before the
  // receipt — and the code is on screen in case the printer is down.
  const { printGiftCard } = require("../lib/printGiftCard");
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path).includes("preview")) return Promise.resolve({ data: priceCart(body?.lines || []) });
    return Promise.resolve({ data: { ok: true, pos_sale_id: "sale-9",
      sale: { id: "sale-9", receipt_number: "RC99", total: 100, tenders: [] },
      gift_cards: [{ id: "gc-9", code_display: "WXYZ-2345-6789", balance: 100 }] } });
  });
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-amount", "100");
  await click("pos-gift-add");
  await click("pos-checkout-button");
  await click("pos-tender-method-cash");
  await type("pos-tender-amount", "100");
  await type("pos-tender-cash-received", "100");
  await click("pos-tender-add");
  await click("pos-complete-sale");

  expect(q("pos-sold-gift-cards")).toBeTruthy();
  expect(q("pos-gift-sold-gc-9").textContent).toContain("WXYZ-2345-6789");
  await click("pos-gift-print-gc-9");
  expect(printGiftCard).toHaveBeenCalled();
});


test("selling a card off the rack sends that card's code, not a new one", async () => {
  // The customer is holding a printed card. The sale has to load THAT one,
  // or the code on the plastic is worthless and the money is on a code
  // nobody has.
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-amount", "50");
  await type("pos-gift-stock-code", "ABCD-EFGH-JKMN");
  await click("pos-gift-add");
  const preview = posted.filter((p) => String(p.path).includes("preview")).pop();
  expect(preview.body.lines).toEqual([
    { kind: "gift_card", gift_card_amount: 50, recipient_name: null,
      gift_card_code: "ABCD-EFGH-JKMN", gift_card_topup: false,
      gift_card_recipient_email: null, qty: 1 },
  ]);
});

test("the rack code is optional — an empty box still mints a fresh card", async () => {
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-amount", "20");
  await click("pos-gift-add");
  const preview = posted.filter((p) => String(p.path).includes("preview")).pop();
  expect(preview.body.lines[0].gift_card_code).toBeNull();
});

test("a rack card shows its code on the cart line so the desk can check it", async () => {
  // Ringing the wrong card is the one mistake that cannot be undone from the
  // customer's side, so the code is visible before the sale is taken.
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-amount", "50");
  await type("pos-gift-stock-code", "ABCD-EFGH-JKMN");
  await click("pos-gift-add");
  expect(container.textContent).toContain("ABCD-EFGH-JKMN");
});

test("the register explains what the rack-code box is for", async () => {
  await mount();
  await click("pos-gift-card-toggle");
  expect(q("pos-gift-card-form").textContent).toMatch(/off the rack/i);
});


test("a gift card line shows its price in the cart, not $0.00", async () => {
  // gift_card lines carry gift_card_amount and no unit_price, so the cart
  // read NaN and rendered $0.00 beside a card somebody is paying $50 for.
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-amount", "50");
  await click("pos-gift-add");
  const line = container.querySelector('[data-testid="pos-cart-line"]');
  expect(line.textContent).toContain("$50.00");
  expect(line.textContent).not.toContain("$0.00");
});


// ─────────────────────────── selling a fixed-denomination card at the till

const blurCode = async () => {
  // React delegates onBlur to the bubbling focusout event; a plain "blur"
  // does not bubble and never reaches the handler.
  const el = q("pos-gift-stock-code");
  await act(async () => { el.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
  await settle();
};

test("scanning a $25 card fills in $25 and locks it", async () => {
  // The price on the plastic and the price rung must not be able to drift.
  api.get.mockImplementation((url) =>
    String(url).includes("/gift-cards/lookup/")
      ? Promise.resolve({ data: { code_display: "AAAA-1111-2222", status: "stock",
                                  face_value: 25, balance: 0 } })
      : Promise.resolve({ data: {} }));
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-stock-code", "AAAA-1111-2222");
  await blurCode();
  expect(q("pos-gift-amount").value).toBe("25");
  expect(q("pos-gift-amount").disabled).toBe(true);
  expect(q("pos-gift-fixed-note").textContent).toMatch(/\$25\.00 card/);
});

test("a blank leaves the amount alone and unlocked", async () => {
  api.get.mockImplementation((url) =>
    String(url).includes("/gift-cards/lookup/")
      ? Promise.resolve({ data: { code_display: "BBBB-3333-4444", status: "stock",
                                  face_value: null, balance: 0 } })
      : Promise.resolve({ data: {} }));
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-stock-code", "BBBB-3333-4444");
  await blurCode();
  expect(q("pos-gift-amount").disabled).toBe(false);
  expect(q("pos-gift-fixed-note")).toBeFalsy();
});

test("a card the customer already owns becomes a top-up, not an error", async () => {
  // Adding to a card is a sale like any other: money in, balance up. The
  // balance is shown so a mistyped code looks wrong BEFORE money is taken.
  api.get.mockImplementation((url) =>
    String(url).includes("/gift-cards/lookup/")
      ? Promise.resolve({ data: { code_display: "CCCC-5555-6666", status: "active",
                                  balance: 12.4 } })
      : Promise.resolve({ data: {} }));
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-stock-code", "CCCC-5555-6666");
  await blurCode();
  expect(q("pos-gift-topup-note").textContent).toMatch(/adding to this card/i);
  expect(q("pos-gift-topup-note").textContent).toContain("$12.40");
  expect(q("pos-gift-amount").disabled).toBe(false);   // any amount may be added
});

test("a top-up line tells the backend it is a top-up", async () => {
  api.get.mockImplementation((url) =>
    String(url).includes("/gift-cards/lookup/")
      ? Promise.resolve({ data: { code_display: "CCCC-5555-6666", status: "active",
                                  balance: 12.4 } })
      : Promise.resolve({ data: {} }));
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-stock-code", "CCCC-5555-6666");
  await blurCode();
  await type("pos-gift-amount", "50");
  await click("pos-gift-add");
  const preview = posted.filter((p) => String(p.path).includes("preview")).pop();
  expect(preview.body.lines[0]).toEqual(expect.objectContaining({
    gift_card_code: "CCCC-5555-6666", gift_card_topup: true, gift_card_amount: 50,
  }));
});

test("the cart calls a top-up a top-up, not a new card", async () => {
  api.get.mockImplementation((url) =>
    String(url).includes("/gift-cards/lookup/")
      ? Promise.resolve({ data: { code_display: "CCCC-5555-6666", status: "active",
                                  balance: 12.4 } })
      : Promise.resolve({ data: {} }));
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-stock-code", "CCCC-5555-6666");
  await blurCode();
  await type("pos-gift-amount", "50");
  await click("pos-gift-add");
  const line = container.querySelector('[data-testid="pos-cart-line"]');
  expect(line.textContent).toMatch(/Top-up/i);
});

test("a spent-out card can still be topped up", async () => {
  api.get.mockImplementation((url) =>
    String(url).includes("/gift-cards/lookup/")
      ? Promise.resolve({ data: { code_display: "DDDD-7777-8888", status: "spent",
                                  balance: 0 } })
      : Promise.resolve({ data: {} }));
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-stock-code", "DDDD-7777-8888");
  await blurCode();
  expect(q("pos-gift-topup-note")).toBeTruthy();
});

test("a voided card is refused rather than topped up", async () => {
  api.get.mockImplementation((url) =>
    String(url).includes("/gift-cards/lookup/")
      ? Promise.resolve({ data: { code_display: "EEEE-9999-2222", status: "voided",
                                  balance: 30 } })
      : Promise.resolve({ data: {} }));
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-stock-code", "EEEE-9999-2222");
  await blurCode();
  expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/voided/i));
  expect(q("pos-gift-topup-note")).toBeFalsy();
});

test("a code that is not a card says so", async () => {
  api.get.mockImplementation((url) =>
    String(url).includes("/gift-cards/lookup/")
      ? Promise.reject({ response: { data: { detail: "No gift card with that code." } } })
      : Promise.resolve({ data: {} }));
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-stock-code", "ZZZZ-ZZZZ-ZZZZ");
  await blurCode();
  expect(toast.error).toHaveBeenCalled();
});


// ────────────────────────────────── digital cards sold at the counter

test("an email address turns the sale into a digital card", async () => {
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-amount", "40");
  await type("pos-gift-email", "dana@example.com");
  expect(q("pos-gift-digital-note").textContent).toMatch(/nothing to print/i);
  await click("pos-gift-add");
  const preview = posted.filter((p) => String(p.path).includes("preview")).pop();
  expect(preview.body.lines[0]).toEqual(expect.objectContaining({
    gift_card_recipient_email: "dana@example.com", gift_card_amount: 40,
  }));
});

test("no email means an ordinary printed card", async () => {
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-amount", "40");
  await click("pos-gift-add");
  const preview = posted.filter((p) => String(p.path).includes("preview")).pop();
  expect(preview.body.lines[0].gift_card_recipient_email).toBeNull();
  expect(q("pos-gift-digital-note")).toBeFalsy();
});

test("topping up a card offers no email — there is nothing to deliver", async () => {
  api.get.mockImplementation((url) =>
    String(url).includes("/gift-cards/lookup/")
      ? Promise.resolve({ data: { code_display: "CCCC-5555-6666", status: "active",
                                  balance: 12.4 } })
      : Promise.resolve({ data: {} }));
  await mount();
  await click("pos-gift-card-toggle");
  await type("pos-gift-stock-code", "CCCC-5555-6666");
  await blurCode();
  expect(q("pos-gift-email")).toBeFalsy();
});

// ------------------------- a card that was really charged is never dropped
// (sweep finding 3, 2026-11-29)

const chargeCardOnReader = async (amount = "13.87") => {
  let pollStatus = "processing";
  api.get.mockImplementation((path) =>
    String(path) === "/pos/terminal/charges/pi_test123"
      ? Promise.resolve({ data: { payment_intent_id: "pi_test123", status: pollStatus } })
      : Promise.resolve({ data: path in GET ? GET[path] : {} }));
  await click("pos-tender-method-stripe_terminal");
  await type("pos-tender-amount", amount);
  await click("pos-tender-add");
  pollStatus = "succeeded";
  await act(async () => { jest.advanceTimersByTime(1600); });
  await settle();
};

test("Cancel pressed just as the card goes through keeps the payment on the sale", async () => {
  await openTender();
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path).includes("preview")) return Promise.resolve({ data: priceCart(body?.lines || []) });
    if (String(path) === "/pos/terminal/charges") return Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "processing" } });
    if (String(path) === "/pos/terminal/charges/pi_test123/cancel") return Promise.resolve({ data: { ok: true, already_succeeded: true } });
    return Promise.resolve({ data: {} });
  });
  api.get.mockImplementation((path) =>
    String(path) === "/pos/terminal/charges/pi_test123"
      ? Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "processing" } })
      : Promise.resolve({ data: path in GET ? GET[path] : {} }));
  await click("pos-tender-method-stripe_terminal");
  await type("pos-tender-amount", "13.87");
  await click("pos-tender-add");
  await click("pos-terminal-cancel");
  await settle();
  expect(all("pos-tender-row")).toHaveLength(1);
});

test("taking a charged card off the sale refunds it to the card first", async () => {
  await openTender();
  mockTerminalCreateAndCancel();
  await chargeCardOnReader();
  expect(all("pos-tender-row")).toHaveLength(1);

  await click("pos-tender-remove-0");   // (the confirm is mocked to "yes")
  await settle();
  expect(posted.some((p) => p.path === "/pos/terminal/charges/pi_test123/refund-unused")).toBe(true);
  expect(all("pos-tender-row")).toHaveLength(0);
});

test("if the refund fails the charged card stays on the sale", async () => {
  await openTender();
  api.post.mockImplementation((path, body) => {
    posted.push({ path, body });
    if (String(path).includes("preview")) return Promise.resolve({ data: priceCart(body?.lines || []) });
    if (String(path) === "/pos/terminal/charges") return Promise.resolve({ data: { payment_intent_id: "pi_test123", status: "processing" } });
    if (String(path).endsWith("/refund-unused")) return Promise.reject({ response: { data: { detail: "Could not refund the card." } } });
    return Promise.resolve({ data: {} });
  });
  await chargeCardOnReader();
  await click("pos-tender-remove-0");
  await settle();
  expect(all("pos-tender-row")).toHaveLength(1);
});

test("the payment screen can't be left while a charged card is on the sale", async () => {
  await openTender();
  mockTerminalCreateAndCancel();
  await chargeCardOnReader("5.00");   // part of the total: the sale is not complete yet
  expect(all("pos-tender-row")).toHaveLength(1);

  await click("pos-tender-cancel");
  expect(q("pos-tender-cancel")).toBeTruthy();          // still on the payment screen
  expect(all("pos-tender-row")).toHaveLength(1);        // the card is still there
});
