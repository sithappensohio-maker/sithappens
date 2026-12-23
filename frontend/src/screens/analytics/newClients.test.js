import { pct } from "./NewClientsTab";
import { FALLBACK_LEAD_CHANNELS } from "../../lib/leadChannels";
import fs from "fs";
import path from "path";

test("percent of new clients, and a dash when there are none", () => {
  expect(pct(1, 4)).toBe("25%");
  expect(pct(0, 0)).toBe("—");
});

test("the fallback choices never offer the code-only channels", () => {
  const keys = FALLBACK_LEAD_CHANNELS.map((c) => c.key);
  expect(keys).toContain("google");
  expect(keys).not.toContain("partner");
  expect(keys).not.toContain("referral");
});

test("every public door asks how they heard about us", () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, "..", "..", p), "utf8");
  expect(read("screens/Login.jsx")).toContain('<LeadChannelSelect value={heardFrom} onChange={setHeardFrom} testid="register-heard-from"/>');
  expect(read("components/RequestMeetGreetModal.jsx")).toContain("heard_from: heardFrom,");
  expect(read("components/ContactInquiryModal.jsx")).toContain('heard_from_channel: ""');
  expect(read("screens/Analytics.jsx")).toContain('{tab === "new_clients" && <NewClientsTab />}');
});

test("the fallback choices never offer the website channel either", () => {
  expect(FALLBACK_LEAD_CHANNELS.map((c) => c.key)).not.toContain("website");
});
