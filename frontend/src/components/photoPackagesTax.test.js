/* The "Charge sales tax" tick on a photo package.
 *
 * Mounted. What these pin:
 *   - every package has the tick, ticked unless it was switched off; one
 *     saved before the tick existed shows as ticked;
 *   - unticking changes only that package;
 *   - what is sent to the server says taxable true or false for every
 *     package, so an edit can never drop the choice;
 *   - the event editor and the Photo Specials editor use the same two
 *     helpers, so the tick is saved from both.
 */
import fs from "fs";
import path from "path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import PhotoPackagesEditor, { blankPackage, fromPackageRows, toPackageRows } from "./PhotoPackagesEditor";

global.IS_REACT_ACT_ENVIRONMENT = true;

const SAVED = [
  { key: "three", name: "3 Edited Digitals", price: 30, digitals: 3, print: "", popular: true, taxable: false, product_id: "p1" },
  { key: "framed", name: "8x10 Framed Print", price: 35, digitals: 0, print: "8×10", popular: false, product_id: "p2" },   // saved before the tick existed
];

let host, root;
const q = (id) => document.querySelector(`[data-testid="${id}"]`);
afterEach(() => { if (root) { act(() => root.unmount()); host.remove(); root = null; } });

test("each package has the tick: off where it was switched off, on for one saved before it existed", async () => {
  const rows = toPackageRows(SAVED);
  expect(rows.map((r) => r.taxable)).toEqual([false, true]);
  expect(blankPackage().taxable).toBe(true);                      // a new package is taxed until someone says otherwise

  const onChange = jest.fn();
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root.render(<PhotoPackagesEditor packages={rows} onChange={onChange} testid="pk" />); });
  expect(q("pk-package-taxable-0").checked).toBe(false);
  expect(q("pk-package-taxable-1").checked).toBe(true);
  expect(q("pk-packages-tax-note").textContent).toMatch(/your accountant's call/);
  expect(q("pk-packages-tax-note").textContent).toMatch(/orders already paid are not changed/);

  await act(async () => { q("pk-package-taxable-1").click(); });
  const next = onChange.mock.calls[0][0];
  expect(next.map((r) => r.taxable)).toEqual([false, false]);
  expect(next[0]).toEqual(rows[0]);                               // the other package is untouched
});

test("what is sent says taxable for every package", () => {
  expect(fromPackageRows(toPackageRows(SAVED))).toEqual([
    { key: "three", name: "3 Edited Digitals", price: 30, digitals: 3, print: "", popular: true, taxable: false },
    { key: "framed", name: "8x10 Framed Print", price: 35, digitals: 0, print: "8×10", popular: false, taxable: true },
  ]);
  // A row from an older screen with no tick at all is sent as taxed, never as "not taxed" by accident.
  expect(fromPackageRows([{ name: "No tick", price: "10", digitals: "1" }])[0].taxable).toBe(true);
});

test("the event editor and the Photo Specials editor save packages through the same helpers", () => {
  const read = (...parts) => fs.readFileSync(path.join(__dirname, ...parts), "utf8");
  const events = read("EventEditor.jsx");
  expect(events).toMatch(/photo_packages: toPackageRows\(ev\.photo_packages\)/);
  expect(events).toMatch(/photo_packages: fromPackageRows\(f\.photo_packages\)/);
  expect(read("..", "screens", "PhotoSpecials.jsx")).toMatch(/photo_packages: fromPackageRows\(editing\.photo_packages\)/);
});
