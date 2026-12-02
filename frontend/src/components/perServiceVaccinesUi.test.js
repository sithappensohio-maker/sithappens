/**
 * Settings → Compliance Rules: the vaccines required per service are picked
 * from buttons, not typed. A typed name no dog could match ("rabbies") used to
 * block every dog from that service; an old one still saved is shown in red
 * and can be removed.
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

test("each service picks its vaccines from buttons and there is nothing to type", () => {
  mount(<DayToDayControls section="compliance" setD2d={() => {}}
                          d2d={{ compliance: { vaccines_per_service: { boarding: ["rabies", "bordetella"] } } }} />);
  expect(byTestId("d2d-vax-boarding").querySelector("input")).toBeNull();
  expect(byTestId("d2d-vax-boarding-rabies").getAttribute("aria-pressed")).toBe("true");
  expect(byTestId("d2d-vax-boarding-bordetella").getAttribute("aria-pressed")).toBe("true");
  expect(byTestId("d2d-vax-boarding-dhpp").getAttribute("aria-pressed")).toBe("false");
  expect(byTestId("d2d-vax-daycare-rabies").getAttribute("aria-pressed")).toBe("false");
});

test("clicking a button adds or removes that vaccine for that service only", () => {
  const setD2d = jest.fn();
  mount(<DayToDayControls section="compliance" setD2d={setD2d}
                          d2d={{ compliance: { vaccines_per_service: { boarding: ["rabies"], daycare: ["dhpp"] } } }} />);
  act(() => { byTestId("d2d-vax-boarding-bordetella").click(); });
  expect(setD2d).toHaveBeenLastCalledWith({ compliance: { vaccines_per_service: { boarding: ["rabies", "bordetella"], daycare: ["dhpp"] } } });
  act(() => { byTestId("d2d-vax-boarding-rabies").click(); });
  expect(setD2d).toHaveBeenLastCalledWith({ compliance: { vaccines_per_service: { boarding: [], daycare: ["dhpp"] } } });
});

test("an old typed name the app doesn't know is flagged and can be removed", () => {
  const setD2d = jest.fn();
  mount(<DayToDayControls section="compliance" setD2d={setD2d}
                          d2d={{ compliance: { vaccines_per_service: { grooming: ["rabies", "rabbies"] } } }} />);
  const bad = byTestId("d2d-vax-grooming-unknown-rabbies");
  expect(bad.textContent).toContain("isn't a known vaccine");
  act(() => { bad.click(); });
  expect(setD2d).toHaveBeenLastCalledWith({ compliance: { vaccines_per_service: { grooming: ["rabies"] } } });
});
