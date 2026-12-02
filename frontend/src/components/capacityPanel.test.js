/* Settings → Capacity: the two caps, and no second kennel list. Kennel names
 * live on the Kennel Board only; this panel shows them and links there.
 * Mounted, not source-pinned.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import CapacityPanel from "./CapacityPanel";

global.IS_REACT_ACT_ENVIRONMENT = true;

let container; let root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });
const byTestId = (id) => container.querySelector(`[data-testid="${id}"]`);
const setValue = (el, value) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const SETTINGS = { daycare_capacity: 30, boarding_capacity: 12, kennels: ["Run 1", "Run 2", "Suite 9"] };

test("kennels are shown but can't be edited here, and the button opens the Kennel Board", () => {
  act(() => { root.render(<CapacityPanel s={SETTINGS} save={() => {}} saving={false} />); });
  expect(container.querySelectorAll("input").length).toBe(2);                       // only the two caps
  expect(byTestId("capacity-kennel-names").textContent).toBe("Run 1 · Run 2 · Suite 9");
  expect(byTestId("capacity-kennels").textContent).toContain("edited on the Kennel Board");
  const heard = jest.fn();
  window.addEventListener("sh:nav", (e) => heard(e.detail));
  act(() => { byTestId("capacity-open-kennel-board").click(); });
  expect(heard).toHaveBeenCalledWith("kennel");
});

test("saving sends the two caps and never a kennel list", () => {
  const save = jest.fn();
  act(() => { root.render(<CapacityPanel s={SETTINGS} save={save} saving={false} />); });
  setValue(byTestId("daycare-cap"), "45");
  act(() => { byTestId("save-settings").click(); });
  expect(save).toHaveBeenCalledWith({ daycare_capacity: 45, boarding_capacity: 12 });
});

test("no kennels saved yet still explains where they are edited", () => {
  act(() => { root.render(<CapacityPanel s={{ daycare_capacity: 30, boarding_capacity: 12 }} save={() => {}} saving={false} />); });
  expect(byTestId("capacity-kennel-names")).toBeNull();
  expect(byTestId("capacity-open-kennel-board")).not.toBeNull();
});
