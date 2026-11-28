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

const usd = (n) => `$${Number(n || 0).toFixed(2)}`;
// Paid at the desk in a way the app can't send back by itself (not online, not the card reader).
const inPerson = (session) => !!session?.paid_how && !["online", "stripe_terminal"].includes(session.paid_how);

// What cancelling will do with the money, said to staff BEFORE they press.
export function cancelMoneyLine(session) {
  if (!session?.paid) return "The time opens up again. Nothing is charged.";
  if (inPerson(session)) return `The time opens up again. They paid ${usd(session.price)} in person, so you'll need to give it back.`;
  if (session.paid_how === "stripe_terminal") return `The time opens up again. Their ${usd(session.price)} goes back to the card they paid with.`;
  return `The time opens up again. Their ${usd(session.price)} goes back to their card.`;
}

// After a cancel or a refund, how the money went, in one line. `refund` is
// what the server said: { state: sent | pending | manual | none, amount, in_person }.
export function refundToast(refund, { client = false, done = "Video session cancelled" } = {}) {
  const amount = usd(refund?.amount);
  switch (refund?.state) {
    case "sent":
    case "pending":
      if (client) return `Cancelled. Your ${amount} is on its way back to your card. It can take a few days to show.`;
      return refund.state === "sent" ? `${done}. ${amount} refunded to their card.` : `${done}. ${amount} is on its way back to their card.`;
    case "manual":
      if (client) return `Cancelled. We'll refund your ${amount} and be in touch.`;
      return refund.in_person
        ? `${done}. Give back the ${amount} they paid in person, then press "Money given back".`
        : `${done}, but the refund didn't go through by itself. Finish it in Shop → Online Orders.`;
    default:
      return done;
  }
}

// On a staff row: how the money for a cancelled session stands, when there
// is something to say. { tone, text }.
export function refundNote(session) {
  if (Number(session?.owed_back) > 0) return { tone: "orange", text: `Give back ${usd(session.owed_back)}: they paid in person` };
  const amount = usd(session?.refund_amount);
  switch (session?.refund_state) {
    case "sent": return { tone: "lime", text: `Refunded ${amount}` };
    case "pending": return { tone: "cyan", text: `Refund of ${amount} on its way to their card` };
    case "manual": return { tone: "orange", text: `Refund of ${amount} still to do in Shop → Online Orders` };
    default: return null;
  }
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
