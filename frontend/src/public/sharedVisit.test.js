import { shareCtas } from "./PublicSharedVisit";
import fs from "fs";
import path from "path";

test("the shared page's buttons carry the owner's referral code", () => {
  expect(shareCtas("BF8BOA")).toEqual({ book: "/?ref=BF8BOA", meetGreet: "/?ref=BF8BOA&meet_greet=1" });
  expect(shareCtas("")).toEqual({ book: "/", meetGreet: "/?meet_greet=1" });
});

test("the share page has a route and the portal offers the button", () => {
  const app = fs.readFileSync(path.join(__dirname, "..", "App.js"), "utf8");
  expect(app).toContain('<Route path="/share/visit/:token" element={<AppProviders><PublicSharedVisit /></AppProviders>} />');
  const portal = fs.readFileSync(path.join(__dirname, "..", "screens", "Portal.jsx"), "utf8");
  expect(portal).toContain("<ShareVisitButton booking={b} />");
});
