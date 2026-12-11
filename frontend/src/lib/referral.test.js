import { cleanCode, codeFromSearch, rememberRef, storedRef, forgetRef } from "./referral";
import { partnerLink } from "../components/GrowthPartnerCodes";

beforeEach(() => forgetRef());

test("codes are cleaned the way the server cleans them", () => {
  expect(cleanCode("valley-rescue")).toBe("VALLEYRESCUE");
  expect(cleanCode("ab")).toBe("");
  expect(codeFromSearch("?ref=7ktumq")).toBe("7KTUMQ");
  expect(codeFromSearch("?partner=VET1")).toBe("VET1");
  expect(codeFromSearch("?x=1")).toBe("");
});

test("a remembered code waits 60 days for sign-up, then is forgotten", () => {
  const t0 = Date.UTC(2026, 11, 1);
  rememberRef("VALLEYRESCUE", t0);
  expect(storedRef(t0 + 59 * 86400000)).toBe("VALLEYRESCUE");
  expect(storedRef(t0 + 61 * 86400000)).toBe("");
});

test("a partner's link is the homepage with its code", () => {
  expect(partnerLink("VET1", "https://site.test")).toBe("https://site.test/?ref=VET1");
});
