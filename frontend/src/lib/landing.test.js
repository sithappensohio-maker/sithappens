/* Arriving from the public website (lib/landing.js).
 *
 * Pins: only a ?from=website link is remembered, and only its page and utm_*
 * in the expected shape; the arrival survives the trip through sign-in
 * (?next=/portal?…); the first arrival in a tab wins; the booking deep link
 * accepts only real service types and never the photography link; the
 * address bar is tidied afterwards; sign-up sends the arrival; the portal and
 * app entry wire it up. */
import fs from "fs";
import path from "path";
import { bookTypeFromSearch, captureLanding, landingFromSearch, readLanding, withoutLinkParams } from "./landing";

const memory = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
};

test("a website link is read with its page and campaign, nothing else", () => {
  expect(landingFromSearch("?book=daycare&from=website&page=/dog-daycare&utm_source=google&utm_medium=cpc&email=x@y.z"))
    .toEqual({ site: "website", page: "/dog-daycare", utm_source: "google", utm_medium: "cpc" });
  expect(landingFromSearch("?from=website&page=javascript:alert(1)&utm_source=a%20b")).toEqual({ site: "website" });
  expect(landingFromSearch("?from=facebook&page=/x")).toBeNull();
  expect(landingFromSearch("")).toBeNull();
});

test("the arrival survives the trip through sign-in", () => {
  const next = encodeURIComponent("/portal?book=boarding&from=website&page=/dog-boarding");
  expect(landingFromSearch(`?next=${next}`)).toEqual({ site: "website", page: "/dog-boarding" });
});

test("the first arrival in a tab is kept", () => {
  const store = memory();
  captureLanding("?from=website&page=/dog-daycare", store);
  captureLanding("?from=website&page=/contact", store);
  captureLanding("?nothing=here", store);
  expect(readLanding(store)).toEqual({ site: "website", page: "/dog-daycare" });
  expect(readLanding(memory())).toBeNull();
});

test("the booking deep link only opens real service types, never the photography link", () => {
  expect(bookTypeFromSearch("?book=daycare&from=website")).toBe("daycare");
  expect(bookTypeFromSearch("?book=boarding")).toBe("boarding");
  expect(bookTypeFromSearch("?book=../admin")).toBe("");
  expect(bookTypeFromSearch("?view=photography&book=svc-1")).toBe("");
  expect(withoutLinkParams("?book=daycare&from=website&page=/x&utm_source=g&keep=1")).toBe("?keep=1");
  expect(withoutLinkParams("?book=daycare")).toBe("");
});

test("sign-up sends the arrival, the app captures it on load, and the portal opens the wizard", () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
  expect(read("lib/auth.js")).toMatch(/const landing = readLanding\(\);[^\n]*\n\s+if \(landing\) payload\.landing = landing;/);
  expect(read("index.js")).toContain("captureLanding(window.location.search);");
  const portal = read("screens/Portal.jsx");
  expect(portal).toContain("bookTypeFromSearch(window.location.search)");
  expect(portal).toMatch(/setRebookSeed\(\{ service_type: wanted \}\);\s+if \(dogs\.length === 0\) setDogModal\(\{ open: true, dog: null \}\);\s+else openBookingIfReady\(\);/);
});
