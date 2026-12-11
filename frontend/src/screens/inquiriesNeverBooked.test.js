import { isNeverBooked } from "./Inquiries";
import { wantsMeetGreet } from "../public/PublicBits";
import { mergeGrowth, GROWTH_DEFAULTS } from "../components/GrowthSettingsPanel";

test("never booked = nothing booked since, and staff haven't closed it", () => {
  expect(isNeverBooked({ status: "new", booked_at: null })).toBe(true);
  expect(isNeverBooked({ status: "contacted" })).toBe(true);
  expect(isNeverBooked({ status: "new", booked_at: "2026-12-10T10:00:00Z" })).toBe(false);
  expect(isNeverBooked({ status: "closed", booked_at: null })).toBe(false);
});

test("the follow-up email's button opens the Meet & Greet form", () => {
  expect(wantsMeetGreet("?meet_greet=1")).toBe(true);
  expect(wantsMeetGreet("?ref=ABC")).toBe(false);
  expect(wantsMeetGreet("")).toBe(false);
});

test("growth settings fall back to the defaults field by field", () => {
  const g = mergeGrowth({ inquiry_followup: { offer_line: "First day free" } });
  expect(g.inquiry_followup).toEqual({ ...GROWTH_DEFAULTS.inquiry_followup, offer_line: "First day free" });
  expect(g.event_followup).toEqual(GROWTH_DEFAULTS.event_followup);
});
