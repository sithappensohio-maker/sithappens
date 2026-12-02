/**
 * Settings → Holiday & peak-season pricing: "+ Range" adds a row with blank
 * dates. A row without both dates is ignored at checkout, and the row says so
 * until both are filled in.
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

test("a peak range missing a date says it is ignored; a complete one doesn't", () => {
  mount(<DayToDayControls section="seasonal" setD2d={() => {}} d2d={{ seasonal: { peak_season_ranges: [
    { start: "", end: "", multiplier: 1.25, label: "" },
    { start: "2030-06-01", end: "", multiplier: 1.25, label: "No end" },
    { start: "2030-06-01", end: "2030-06-30", multiplier: 1.25, label: "Summer" },
  ] } }} />);
  expect(byTestId("d2d-peak-incomplete-0").textContent).toContain("this range is ignored");
  expect(byTestId("d2d-peak-incomplete-1")).not.toBeNull();
  expect(byTestId("d2d-peak-incomplete-2")).toBeNull();
});
