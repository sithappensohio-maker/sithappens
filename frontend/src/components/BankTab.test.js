/**
 * Finance → Bank: uploaded bank and card rows are sorted Business, Split,
 * Personal, Transfer, Already counted or Other income. Money out offers
 * Business and Split; money in never does. Mounted, not source-pinned.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import BankTab, { decisionText, matchTextFor } from "./BankTab";
import { api } from "../lib/api";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(), post: jest.fn(), delete: jest.fn() },
  formatErr: (e) => String(e || ""),
}));
jest.mock("../lib/auth", () => ({ useAuth: () => ({ can: () => true }) }));
jest.mock("../lib/useConfirm", () => ({ useConfirm: () => () => Promise.resolve(true) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
global.IS_REACT_ACT_ENVIRONMENT = true;

const OUT = { id: "t-out", date: "2027-01-05", amount: -54.59, payee: "Walmart", account: "Relay", status: "unreviewed" };
const IN = { id: "t-in", date: "2027-01-06", amount: 400, payee: "Check deposit", account: "Relay", status: "unreviewed" };

let container, root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  api.get.mockReset(); api.post.mockReset();
  api.get.mockImplementation((url) => url === "/expenses/categories"
    ? Promise.resolve({ data: { categories: ["Daycare supplies", "Other"] } })
    : Promise.resolve({ data: { transactions: [OUT, IN], accounts: ["Relay"], unreviewed: 2, imports: [], start_date: "2027-01-01" } }));
  api.post.mockResolvedValue({ data: {} });
});
afterEach(() => { act(() => root?.unmount()); container.remove(); root = null; });
const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));
const $ = (id) => container.querySelector(`[data-testid="${id}"]`);

function choose(select, value) {
  const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
  set.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

test("money out can be Business or Split; money in cannot", async () => {
  await act(async () => { root = createRoot(container); root.render(<BankTab />); });
  await flush();
  expect($("bank-summary").textContent).toContain("2 to sort");
  expect($("bank-business-t-out")).not.toBeNull();
  expect($("bank-split-t-out")).not.toBeNull();
  expect($("bank-business-t-in")).toBeNull();
  expect($("bank-split-t-in")).toBeNull();
  expect($("bank-other-income-t-in")).not.toBeNull();
});

test("Business asks for a category, then sorts the row", async () => {
  await act(async () => { root = createRoot(container); root.render(<BankTab />); });
  await flush();
  await act(async () => { $("bank-business-t-out").click(); });
  expect($("bank-sort-save-t-out").disabled).toBe(true);   // no category yet
  await act(async () => { choose($("bank-category-t-out"), "Daycare supplies"); });
  await act(async () => { $("bank-sort-save-t-out").click(); });
  await flush();
  expect(api.post).toHaveBeenCalledWith("/admin/bank/transactions/t-out/decide",
    { decision: "business", category: "Daycare supplies", note: "" });
});

test("a sorted row says what it was sorted as", () => {
  expect(decisionText({ status: "business", category: "Utilities" })).toBe("Business · Utilities");
  expect(decisionText({ status: "split", business_amount: 40, personal_amount: 14.59, category: "Other" }))
    .toBe("Split · $40.00 business (Other), $14.59 personal");
  expect(decisionText({ status: "already_counted" })).toBe("Already counted");
});

test("a suggested match is shown and one click accepts it", async () => {
  const hinted = { ...OUT, suggestion: { decision: "already_counted", match_key: "expense:e1", label: "Bill paid: Electric (Utilities)" } };
  api.get.mockImplementation((url) => url === "/expenses/categories"
    ? Promise.resolve({ data: { categories: [] } })
    : Promise.resolve({ data: { transactions: [hinted, IN], accounts: ["Relay"], unreviewed: 2, imports: [], start_date: "2027-01-01" } }));
  await act(async () => { root = createRoot(container); root.render(<BankTab />); });
  await flush();
  expect($("bank-suggestion-t-out").textContent).toContain("Looks like: Bill paid: Electric (Utilities)");
  expect($("bank-suggestion-t-in")).toBeNull();
  await act(async () => { $("bank-accept-t-out").click(); });
  await flush();
  expect(api.post).toHaveBeenCalledWith("/admin/bank/transactions/t-out/decide",
    { decision: "already_counted", match_key: "expense:e1" });
});

test("the text a rule looks for drops store numbers and city tails", () => {
  expect(matchTextFor("WALMART #1234")).toBe("walmart");
  expect(matchTextFor("AMAZON MARKETPLACE/SEATTLE/USA")).toBe("amazon marketplace");
  expect(matchTextFor("Pet Care Insurance")).toBe("pet care insurance");
});

test("ticking Remember sends the rule text with the sort", async () => {
  api.post.mockResolvedValue({ data: { rule_applied: 3 } });
  await act(async () => { root = createRoot(container); root.render(<BankTab />); });
  await flush();
  await act(async () => { $("bank-remember-tick-t-out").click(); });
  expect($("bank-remember-text-t-out").value).toBe("walmart");
  await act(async () => { $("bank-personal-t-out").click(); });
  await flush();
  expect(api.post).toHaveBeenCalledWith("/admin/bank/transactions/t-out/decide", { decision: "personal", remember: "walmart" });
});

test("accepting a suggested match never saves a rule", async () => {
  const hinted = { ...OUT, suggestion: { decision: "already_counted", match_key: "expense:e1", label: "Bill paid" } };
  api.get.mockImplementation((url) => url === "/admin/bank/transactions"
    ? Promise.resolve({ data: { transactions: [hinted], accounts: ["Relay"], unreviewed: 1, imports: [], start_date: "2027-01-01" } })
    : Promise.resolve({ data: { categories: [], rules: [] } }));
  await act(async () => { root = createRoot(container); root.render(<BankTab />); });
  await flush();
  await act(async () => { $("bank-remember-tick-t-out").click(); });
  await act(async () => { $("bank-accept-t-out").click(); });
  await flush();
  expect(api.post).toHaveBeenCalledWith("/admin/bank/transactions/t-out/decide", { decision: "already_counted", match_key: "expense:e1" });
});
