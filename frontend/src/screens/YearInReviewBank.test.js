/**
 * Year in Review shows owner's draw, owner contributions and other income from
 * Finance → Bank beside the profit, never in it, and says when bank rows are
 * still unsorted. Mounted, not source-pinned.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import YearInReview from "./YearInReview";
import { api } from "../lib/api";

jest.mock("../lib/api", () => ({ api: { get: jest.fn() } }));
jest.mock("./Income", () => ({ MonthlyBarChart: () => null }));
jest.mock("../components/PageHero", () => () => null);
jest.mock("./analytics/shared", () => ({
  ...jest.requireActual("./analytics/shared"),
  ServiceMixBars: () => null, OtherBreakdown: () => null, RankedBars: () => null,
}));
global.IS_REACT_ACT_ENVIRONMENT = true;

const YEAR = { net_total: 1000, gross_total: 5000, expenses_total: 4000, by_month: [], prior_year: null };
const OVERVIEW = { total_visits: 10, new_clients_total: 2, service_mix: [], top_sellers: [], fun_stats: { dogs_served_all_time: 40 } };
const pl = (bank) => ({ income: { sales_tax_collected: 0 }, top_clients: [], top_dogs: [], ...(bank ? { bank } : {}) });

let container, root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); api.get.mockReset(); });
afterEach(() => { act(() => root?.unmount()); container.remove(); root = null; });
const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));

function serve(plData) {
  api.get.mockImplementation((url) => Promise.resolve({
    data: url === "/transactions/year-overview" ? YEAR : url === "/analytics/overview" ? OVERVIEW : plData,
  }));
}

test("owner money and other income show beside the profit, with unsorted rows called out", async () => {
  serve(pl({ owner_draw: 55, owner_contributions: 500, other_income: 2.02, unsorted_count: 1, unsorted_total: 9 }));
  await act(async () => { root = createRoot(container); root.render(<YearInReview />); });
  await flush();
  const card = container.querySelector('[data-testid="yir-bank"]');
  expect(card.textContent).toContain("not in the profit above");
  expect(card.textContent).toContain("$55");
  expect(card.textContent).toContain("$500");
  expect(container.querySelector('[data-testid="yir-bank-unsorted"]').textContent).toContain("1 bank transaction not sorted yet");
  expect(container.querySelector('[data-testid="yir-net-hero"]').textContent).toContain("$1000.00");   // profit untouched
});

test("no bank money, no card", async () => {
  serve(pl({ owner_draw: 0, owner_contributions: 0, other_income: 0, unsorted_count: 0, unsorted_total: 0 }));
  await act(async () => { root = createRoot(container); root.render(<YearInReview />); });
  await flush();
  expect(container.querySelector('[data-testid="yir-net-hero"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="yir-bank"]')).toBeNull();
});
