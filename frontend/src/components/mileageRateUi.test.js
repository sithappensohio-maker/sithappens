/**
 * Item 56 — the business mileage rate is a per-tax-year IRS table on the
 * server, not an owner setting. Since the settings audit of 2026-12-02 the
 * whole "Finance Defaults" group is gone too: its three fields (fiscal year,
 * export format, 1099 threshold) were never read by anything. A value left
 * in an older install's settings must not bring any of it back.
 * Mounted, not source-pinned.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import DayToDayControls from "./DayToDayControls";

jest.mock("../lib/api", () => ({
  api: { get: jest.fn(() => Promise.resolve({ data: [] })), post: jest.fn(), put: jest.fn(), delete: jest.fn(),
         defaults: { baseURL: "/api" } },
  formatErr: (e) => String(e || ""),
}));
jest.mock("../lib/auth", () => ({ useAuth: () => ({ can: () => true, user: { role: "admin" } }) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
global.IS_REACT_ACT_ENVIRONMENT = true;

let container, root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); });
afterEach(() => { act(() => root?.unmount()); container.remove(); root = null; });
const mount = (el) => act(() => { root = createRoot(container); root.render(el); });
const byTestId = (id) => document.querySelector(`[data-testid="${id}"]`);

const stored = { finance: { fiscal_year_start_month: 1, mileage_rate_per_mile: 0.99, bookkeeping_export_format: "quickbooks" } };

test("there is no Finance section: no mileage rate, fiscal year or export format to set", () => {
  mount(<DayToDayControls section="finance" setD2d={jest.fn()} d2d={stored} />);
  expect(container.querySelectorAll("input, select").length).toBe(0);
  expect(byTestId("d2d-fy")).toBeNull();
  expect(byTestId("d2d-mileage")).toBeNull();
  expect(container.textContent).not.toContain("Business mileage rate");
});

test("the Quick Controls hub shows no Finance card and no mileage rate", () => {
  mount(<DayToDayControls d2d={stored} setD2d={jest.fn()} />);
  expect(byTestId("operator-quick-controls")).not.toBeNull();
  expect(container.textContent).not.toContain("Finance Defaults");
  expect(container.textContent).not.toContain("Fiscal year");
  expect(container.textContent).not.toContain("Mileage rate");
  expect(container.textContent).not.toContain("$0.99/mi");
});
