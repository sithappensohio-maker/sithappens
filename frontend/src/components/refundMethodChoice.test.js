/**
 * The refund method on a visit paid with the card reader (sweep finding 2,
 * 2026-11-29). Mounted, not source-pinned.
 *
 * The list had no card-reader choice, but the box still started on the visit's
 * own method. The dropdown then SHOWED "cash" while the refund went back to
 * the card — hand over cash too and the customer was refunded twice.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import FinancialCorrectionModal from "./FinancialCorrectionModal";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), defaults: { baseURL: "/api" } },
}));

const { api } = require("../lib/api");

global.IS_REACT_ACT_ENVIRONMENT = true;

let container, root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  api.get.mockReset();
  api.get.mockResolvedValue({ data: {} });
  api.post.mockReset();
  api.post.mockResolvedValue({ data: {} });
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const q = (id) => container.querySelector(`[data-testid="${id}"]`);
const flush = () => act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); });
const button = (text) => [...container.querySelectorAll("button")].find((b) => b.textContent.includes(text));
const type = async (el, proto, value) => {
  const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
  await act(async () => { setter.call(el, value); el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true })); });
};

const VISIT = {
  id: "bk-1", dog_name: "Luna", service_type: "daycare", actual_price: 40, amount_paid: 40,
  payment_status: "paid", checked_out_at: "2026-09-27T13:00:00Z",
};

async function openRefund(visit) {
  await act(async () => { root.render(<FinancialCorrectionModal booking={visit} onClose={() => {}} onSaved={() => {}} />); });
  await flush();
  await act(async () => { button("Refund").click(); });
  return q("correction-refund-method");
}
const shown = (select) => select.options[select.selectedIndex]?.textContent;
async function record() {
  await type(container.querySelector('input[type="number"]') || container.querySelector("input"), window.HTMLInputElement.prototype, "15");
  await type(container.querySelector("textarea"), window.HTMLTextAreaElement.prototype, "courtesy refund");
  await act(async () => { button("Record refund").click(); });
  await flush();
  return api.post.mock.calls.find(([path]) => String(path).includes("/refund"))?.[1];
}

test("a reader-paid visit shows that the refund goes back to the card, and sends exactly that", async () => {
  const select = await openRefund({ ...VISIT, payment_method: "stripe_terminal" });
  expect(select.value).toBe("stripe_terminal");
  expect(shown(select)).toContain("Back to the card");          // what is shown is what is sent
  expect(q("correction-refund-method-note").textContent).toContain("back to the customer's card");
  expect((await record()).payment_method).toBe("stripe_terminal");
});

test("choosing cash on a reader-paid visit says the card is not refunded, and sends cash", async () => {
  const select = await openRefund({ ...VISIT, payment_method: "stripe_terminal" });
  await type(select, window.HTMLSelectElement.prototype, "cash");
  expect(shown(select)).toBe("Cash");
  expect(q("correction-refund-method-note").textContent).toContain("only records");
  expect((await record()).payment_method).toBe("cash");
});

test("credits plus the reader: the money part was the reader, so the card is the starting choice", async () => {
  const select = await openRefund({ ...VISIT, payment_method: "credits", cash_payment_method: "stripe_terminal" });
  expect(select.value).toBe("stripe_terminal");
});

test("a cash visit is never offered the card reader", async () => {
  const select = await openRefund({ ...VISIT, payment_method: "cash" });
  expect(select.value).toBe("cash");
  expect([...select.options].map((o) => o.value)).not.toContain("stripe_terminal");
  expect(q("correction-refund-method-note")).toBeFalsy();
});

test("a method the list doesn't have never hides behind another one", async () => {
  const select = await openRefund({ ...VISIT, payment_method: "gift_card" });
  expect(select.value).toBe("card");
  expect(shown(select)).toContain("Card");
});
