/* Time and date helpers show one format: a 12-hour clock and US date order.
 * They used to follow settings that only reached a dozen staff screens; those
 * settings were removed (settings audit 2026-12-02, item 15), so a value left
 * over from an older install must not change what any screen shows.
 */
import { fmtDate, fmtTime, parseAmount } from "./format";
import * as format from "./format";

afterEach(() => { delete window.__shUi; });

test("times show on a 12-hour clock", () => {
  expect(fmtTime("14:30")).toBe("2:30 PM");
  expect(fmtTime("00:05")).toBe("12:05 AM");
  expect(fmtTime("12:00:00")).toBe("12:00 PM");
  expect(fmtTime("")).toBe("");
});

test("dates show month first", () => {
  expect(fmtDate("2026-06-15")).toBe("06/15/2026");
  expect(fmtDate("")).toBe("");
  expect(fmtDate("not a date")).toBe("not a date");
});

test("a leftover format preference from an older install changes nothing", () => {
  window.__shUi = { time_format: "24h", date_format: "eu", show_prices_in_portal: false };
  expect(fmtTime("14:30")).toBe("2:30 PM");
  expect(fmtDate("2026-06-15")).toBe("06/15/2026");
});

test("the helpers for the removed settings are gone, and amounts still parse", () => {
  expect(format.fmtPrice).toBeUndefined();
  expect(format.applyCase).toBeUndefined();
  expect(format.weekStartsOnMonday).toBeUndefined();
  expect(parseAmount("$1,200.50")).toBe(1200.5);
});
