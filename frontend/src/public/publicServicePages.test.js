/* The per-service website pages (/daycare, /boarding, /grooming) that exist
 * so a stranger searching "dog daycare Warren OH" lands on a page about
 * exactly that. The page itself is mounted in the live-browser check; these
 * pin the wiring that is easy to break silently. */
import fs from "fs";
import path from "path";
import { PUBLIC_NAV } from "./publicSite";
import { SERVICE_PAGES, servicesOfType } from "./PublicServicePage";

const app = fs.readFileSync(path.join(__dirname, "..", "App.js"), "utf8");

test("nav sends Daycare & Boarding and Grooming to their own pages", () => {
  expect(PUBLIC_NAV.find((n) => n.key === "daycare").to).toBe("/daycare");
  expect(PUBLIC_NAV.find((n) => n.key === "grooming").to).toBe("/grooming");
});

test("every service page has a route", () => {
  for (const kind of Object.keys(SERVICE_PAGES)) {
    expect(app).toContain(`<Route path="/${kind}" element={<AppProviders><PublicServicePage kind="${kind}" /></AppProviders>} />`);
  }
});

test("headlines name the town when the address has one", () => {
  expect(SERVICE_PAGES.daycare.headline("Warren, OH")).toBe("Dog daycare in Warren, OH.");
  expect(SERVICE_PAGES.boarding.headline("")).toBe("Dog boarding.");
});

test("a page lists only its own services", () => {
  const list = [{ id: 1, service_type: "daycare" }, { id: 2, service_type: "boarding" }];
  expect(servicesOfType(list, "daycare").map((s) => s.id)).toEqual([1]);
  expect(servicesOfType(null, "daycare")).toEqual([]);
});
