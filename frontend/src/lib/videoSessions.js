// Video Help Sessions — small shared helpers for the staff screen and the
// client portal. The rules themselves live in the backend
// (backend/domains/video_sessions/sessions.py); nothing here decides anything.

export const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

// "14:30" -> "2:30 PM". Anything else comes back as it was given.
export function formatTime12(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
  if (!m) return String(hhmm || "");
  const h = Number(m[1]);
  return `${h % 12 === 0 ? 12 : h % 12}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
}

// The badge a session wears: how it was (or will be) settled.
export function settledBadge(session) {
  if (session?.free) return { label: "Free", tone: "lime" };
  if (session?.paid) return { label: "Paid", tone: "cyan" };
  return { label: "Awaiting payment", tone: "orange" };
}

// How a session ended or where it stands, when that is worth a badge.
export function stateBadge(session) {
  switch (session?.state) {
    case "done": return { label: "Done", tone: "lime" };
    case "needs_new_time": return { label: "Missed · needs a new time", tone: "orange" };
    case "forfeited": return { label: "Forfeited · payment kept", tone: "danger" };
    case "missed": return { label: "Missed", tone: "neutral" };
    case "cancelled": return { label: "Cancelled", tone: "neutral" };
    default: return null;
  }
}

// What pressing "Client didn't join" will do, in plain words (the server
// decides; this only tells staff before they press).
export function missedOutcome(session) {
  if (session?.free) return "This free session will be closed as missed.";
  if (Number(session?.new_times_left) > 0) {
    return "They get one new time at no charge. We'll email them to pick it.";
  }
  return "They have already used their free new time, so this session will be forfeited and the payment kept. You can override that afterwards.";
}

// The staff list, grouped the way the screen shows it. `bucket` is set by the
// backend: past (never wrapped up) · today · upcoming · waiting · finished.
export const STAFF_SECTIONS = [
  { key: "past", title: "Needs wrapping up", hint: "The time has passed and nobody marked what happened." },
  { key: "today", title: "Today", hint: "" },
  { key: "upcoming", title: "Upcoming", hint: "" },
  { key: "waiting", title: "Missed · waiting for a new time", hint: "The client can pick a new time in their portal, or you can pick one for them." },
  { key: "finished", title: "Last 30 days", hint: "" },
];

export function groupSessions(sessions) {
  const out = { past: [], today: [], upcoming: [], waiting: [], finished: [] };
  for (const s of sessions || []) (out[s.bucket] || out.finished).push(s);
  out.finished.reverse(); // newest first
  return out;
}

export function emptyHours() {
  return Object.fromEntries(WEEKDAYS.map((d) => [d, { open: "10:00", close: "16:00", closed: d === "sunday" }]));
}
