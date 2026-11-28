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

// The staff list, grouped the way the screen shows it. `bucket` is set by the
// backend: past (never wrapped up) · today · upcoming · finished.
export const STAFF_SECTIONS = [
  { key: "past", title: "Needs wrapping up", hint: "The time has passed and nobody marked what happened." },
  { key: "today", title: "Today", hint: "" },
  { key: "upcoming", title: "Upcoming", hint: "" },
  { key: "finished", title: "Last 30 days", hint: "" },
];

export function groupSessions(sessions) {
  const out = { past: [], today: [], upcoming: [], finished: [] };
  for (const s of sessions || []) (out[s.bucket] || out.finished).push(s);
  out.finished.reverse(); // newest first
  return out;
}

export function emptyHours() {
  return Object.fromEntries(WEEKDAYS.map((d) => [d, { open: "10:00", close: "16:00", closed: d === "sunday" }]));
}
