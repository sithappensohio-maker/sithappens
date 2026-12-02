/**
 * Settings that did nothing were removed from the Settings screen (settings
 * audit 2026-12-02, section B). These pin that they stay gone: a setting that
 * looks live but changes nothing is worse than no setting.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import DayToDayControls from "./DayToDayControls";

global.IS_REACT_ACT_ENVIRONMENT = true;

let container, root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); });
afterEach(() => { act(() => root?.unmount()); container.remove(); root = null; });
const mount = (el) => act(() => { root = createRoot(container); root.render(el); });
const byTestId = (id) => document.querySelector(`[data-testid="${id}"]`);

test("Money Rules has no cancellation-fee tiers: the business charges no cancellation fees", () => {
  mount(<DayToDayControls section="money" setD2d={() => {}} d2d={{ money: { cancellation_tier1_hours: 48, tipping_enabled: true } }} />);
  for (const id of ["d2d-cancel-t1h", "d2d-cancel-t2h", "d2d-cancel-t3p", "d2d-cancel-t1p", "d2d-cancel-t2p"]) {
    expect(byTestId(id)).toBeNull();
  }
  expect(container.textContent).not.toMatch(/tier|cancel/i);
  // The working money settings are still there.
  for (const id of ["d2d-tipping-enabled", "d2d-late-fee", "d2d-late-grace", "d2d-auto-decline", "d2d-round"]) {
    expect(byTestId(id)).not.toBeNull();
  }
});

test("the Portal & UI Polish section has no settings left", () => {
  mount(<DayToDayControls section="ui" setD2d={() => {}} d2d={{ ui: { time_format: "24h", splatter_intensity: "high" } }} />);
  expect(container.querySelectorAll("input, select").length).toBe(0);
  for (const id of ["d2d-splatter", "d2d-cta", "d2d-pwa-name", "d2d-pwa-tag", "d2d-case", "d2d-tfmt", "d2d-dfmt",
                    "d2d-wkstart", "d2d-avatar", "d2d-portal-prices", "d2d-waitlist"]) {
    expect(byTestId(id)).toBeNull();
  }
});
