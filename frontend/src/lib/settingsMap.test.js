/* The Settings menu (settings audit 2026-12-02, sections C to F).
 *
 * Pins the rules the audit put in place: no card for a thing that doesn't
 * exist, one home per panel, every link card points at a real screen, and the
 * search box finds a card by the settings inside it.
 */
import fs from "fs";
import path from "path";
import { ADMIN_PATH_BY_TAB, TRAINING_TAB_BY_SECTION } from "./adminRoutes";
import { MOVED_SETTINGS_CARDS, SETTINGS_CATEGORIES, allSettingsCards, searchSettings } from "./settingsMap";

const cards = allSettingsCards();
const ids = (list) => list.map((c) => c.id);
const firstHit = (q) => searchSettings(q)[0]?.id;

test("every card has a unique id, a plain description and something to search by", () => {
  expect(new Set(ids(cards)).size).toBe(cards.length);
  for (const c of cards) {
    expect(c.label && c.desc && c.icon).toBeTruthy();
    expect(c.keywords && c.keywords.length > 3).toBe(true);
    expect(c.desc.length).toBeGreaterThan(20);
  }
  expect(SETTINGS_CATEGORIES.length).toBe(9);
});

test("there are no coming-soon cards and nothing is promised that the app doesn't do", () => {
  for (const c of cards) {
    expect(c.comingSoon).toBeUndefined();
    expect(c.badges || []).not.toContain("Coming soon");
    expect(`${c.label} ${c.desc}`).not.toMatch(/coming soon|twilio|sms|refund rules|13-key|46 emails|cancellation tiers|no-show|deposit|legacy/i);
  }
});

test("a link card opens a screen that exists", () => {
  const screens = new Set([...Object.keys(ADMIN_PATH_BY_TAB), ...Object.values(TRAINING_TAB_BY_SECTION)]);
  const links = cards.filter((c) => c.externalTab);
  expect(links.length).toBeGreaterThan(10);
  for (const c of links) {
    expect(screens.has(c.externalTab)).toBe(true);
    expect(c.desc).toMatch(/\(Opens /);          // it says it leaves Settings
  }
});

test("every card that is not a link has a panel in the Settings screen", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "screens", "Settings.jsx"), "utf8");
  for (const c of cards.filter((x) => !x.externalTab)) {
    const rendered = c.d2dSection
      ? src.includes('tab.startsWith("_d2d_")') || src.includes(`tab === "${c.id}"`)
      : src.includes(`tab === "${c.id}"`);
    expect([c.id, rendered]).toEqual([c.id, true]);
  }
});

test("the panels that were buried in Backup and Email Automation have their own cards", () => {
  const byId = Object.fromEntries(cards.map((c) => [c.id, c]));
  expect(byId.meet_greet._cat.id).toBe("ops");
  expect(byId.year_end._cat.id).toBe("finance");
  expect(byId.client_accounts._cat.id).toBe("compliance");
  expect(byId.photo_storage._cat.id).toBe("system");
  expect(byId.trivia._cat.id).toBe("rewards");
  expect(byId.dog_facts._cat.id).toBe("rewards");
});

test("the groups whose settings all did nothing are gone, and their old links still land somewhere", () => {
  for (const gone of ["_d2d_ui", "_d2d_services", "_d2d_finance"]) {
    expect(ids(cards)).not.toContain(gone);
    expect(MOVED_SETTINGS_CARDS[gone]).toMatch(/^__overview__/);
  }
});

test("search finds a card by a setting inside it, not only by its title", () => {
  expect(firstHit("meet")).toBe("meet_greet");
  expect(firstHit("birthday")).toBe("automation");
  expect(firstHit("dog facts")).toBe("dog_facts");
  expect(firstHit("trivia")).toBe("trivia");
  expect(firstHit("claim")).toBe("client_accounts");
  expect(firstHit("1099")).toBe("year_end");
  expect(firstHit("multi-dog")).toBe("rules");
  expect(firstHit("quiet hours")).toBe("_d2d_comms");
  expect(firstHit("kennel")).toBeTruthy();
  expect(ids(searchSettings("late pickup"))).toEqual(expect.arrayContaining(["rules", "_d2d_money"]));
  expect(ids(searchSettings("discount codes"))).toContain("_shop_manager_link");
  expect(ids(searchSettings("pay schedule"))).toContain("_pay_schedule_link");
});

test("search needs two letters and returns nothing for nonsense", () => {
  expect(searchSettings("a")).toEqual([]);
  expect(searchSettings("")).toEqual([]);
  expect(searchSettings("zzqqxx")).toEqual([]);
});
