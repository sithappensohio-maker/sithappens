/**
 * One key per money action (sweep finding 6, 2026-11-29): kept across a failed
 * attempt so a retry is recognised as the same sale, new after a success.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { useOnceKeys } from "./onceKey";

global.IS_REACT_ACT_ENVIRONMENT = true;

test("the key stays the same until the action is done, then the next one gets a new key", () => {
  let once;
  function Probe() { once = useOnceKeys(); return null; }
  const el = document.createElement("div");
  const root = createRoot(el);
  act(() => { root.render(<Probe />); });
  const first = once;

  const a = once.key("sell-packs");
  expect(a.length).toBeGreaterThanOrEqual(8);
  expect(once.key("sell-packs")).toBe(a);            // a retry after an error: same sale, same key
  expect(once.key("tab-payment")).not.toBe(a);       // a different action has its own

  act(() => { root.render(<Probe />); });
  expect(once).toBe(first);                          // survives re-renders
  expect(once.key("sell-packs")).toBe(a);

  once.done("sell-packs");
  expect(once.key("sell-packs")).not.toBe(a);        // the next sale is a new one
  act(() => root.unmount());
});
