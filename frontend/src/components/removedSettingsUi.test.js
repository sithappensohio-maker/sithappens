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

test("the Portal & UI Polish section has no settings left", () => {
  mount(<DayToDayControls section="ui" setD2d={() => {}} d2d={{ ui: { time_format: "24h", splatter_intensity: "high" } }} />);
  expect(container.querySelectorAll("input, select").length).toBe(0);
  for (const id of ["d2d-splatter", "d2d-cta", "d2d-pwa-name", "d2d-pwa-tag", "d2d-case", "d2d-tfmt", "d2d-dfmt",
                    "d2d-wkstart", "d2d-avatar", "d2d-portal-prices", "d2d-waitlist"]) {
    expect(byTestId(id)).toBeNull();
  }
});
