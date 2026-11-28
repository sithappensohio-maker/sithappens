import { STAFF_SECTIONS, emptyHours, formatTime12, groupSessions, missedOutcome, settledBadge, stateBadge } from "./videoSessions";

test("times read the way a client says them", () => {
  expect(formatTime12("00:00")).toBe("12:00 AM");
  expect(formatTime12("09:30")).toBe("9:30 AM");
  expect(formatTime12("12:00")).toBe("12:00 PM");
  expect(formatTime12("14:30")).toBe("2:30 PM");
  expect(formatTime12("")).toBe("");
  expect(formatTime12("soon")).toBe("soon");
});

test("a session's badge says how it was settled", () => {
  expect(settledBadge({ free: true }).label).toBe("Free");
  expect(settledBadge({ paid: true }).label).toBe("Paid");
  expect(settledBadge({}).label).toBe("Awaiting payment");
});

test("the staff list is grouped by the backend's bucket, finished newest first", () => {
  const g = groupSessions([
    { id: "a", bucket: "finished" }, { id: "b", bucket: "past" }, { id: "c", bucket: "today" },
    { id: "d", bucket: "upcoming" }, { id: "e", bucket: "finished" }, { id: "f", bucket: "nonsense" },
  ]);
  expect(g.past.map((s) => s.id)).toEqual(["b"]);
  expect(g.today.map((s) => s.id)).toEqual(["c"]);
  expect(g.upcoming.map((s) => s.id)).toEqual(["d"]);
  expect(g.finished.map((s) => s.id)).toEqual(["f", "e", "a"]);
  expect(STAFF_SECTIONS.map((s) => s.key)).toEqual(["past", "today", "upcoming", "waiting", "finished"]);
  expect(groupSessions([{ id: "w", bucket: "waiting" }]).waiting.map((s) => s.id)).toEqual(["w"]);
  expect(groupSessions(undefined).today).toEqual([]);
});

test("default hours are every day but Sunday", () => {
  const h = emptyHours();
  expect(Object.keys(h)).toHaveLength(7);
  expect(h.sunday.closed).toBe(true);
  expect(h.monday).toEqual({ open: "10:00", close: "16:00", closed: false });
});

test("a missed session is told apart from a cancelled or forfeited one", () => {
  expect(stateBadge({ state: "needs_new_time" }).label).toMatch(/needs a new time/);
  expect(stateBadge({ state: "forfeited" }).label).toMatch(/payment kept/);
  expect(stateBadge({ state: "missed" }).label).toBe("Missed");
  expect(stateBadge({ state: "confirmed" })).toBeNull();
});

test("staff are told what pressing Client didn't join will do", () => {
  expect(missedOutcome({ free: true })).toMatch(/closed as missed/);
  expect(missedOutcome({ paid: true, new_times_left: 1 })).toMatch(/one new time at no charge/);
  expect(missedOutcome({ paid: true, new_times_left: 0 })).toMatch(/forfeited and the payment kept/);
});
