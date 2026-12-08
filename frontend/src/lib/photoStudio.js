// Words and small rules the Photography Studio screens share. The server
// decides every status (backend/domains/photography/sessions.py, fee.py);
// this only says how each one is shown.

import { shortDate } from "./bookingBlocks";
import { formatTime12 } from "./videoSessions";

export const money = (n) => `$${Number(n || 0).toFixed(2)}`;

// How far the photos have got -> the badge colour (StatusBadge tones).
const STATUS_TONE = {
  pending_confirmation: "warning", confirmed: "info", checked_in: "info", in_progress: "special",
  shoot_completed: "warning", editing: "warning", ready_for_upload: "warning", gallery_uploaded: "special",
  gallery_delivered: "success", completed: "success", canceled: "error", no_show: "error",
};
export const statusTone = (status) => STATUS_TONE[status] || "info";

// How the fee stands. Kept apart from the photo status on purpose: a session
// can be paid and unedited, or edited and unpaid.
const FEE = {
  none: { label: "", tone: "info" },
  unpaid: { label: "Fee unpaid", tone: "warning" },
  paid: { label: "Fee paid", tone: "success" },
  waived: { label: "Fee waived", tone: "info" },
  refunded: { label: "Fee refunded", tone: "error" },
};
export const feeBadge = (state) => FEE[state] || FEE.none;

export const petNames = (session) => (session?.pets || []).map((p) => p.dog_name).filter(Boolean).join(", ");
export const clientNames = (session) => (session?.clients || []).map((c) => c.client_name).filter(Boolean).join(", ");
export const whenLabel = (session) => (session?.date ? `${shortDate(session.date)}${session.time ? ` at ${formatTime12(session.time)}` : ""}` : "");

export const PAY_WORDS = { cash: "Cash", stripe_terminal: "Card reader", check: "Check", venmo: "Venmo", paypal: "PayPal",
  card: "Card", other: "Other", online: "Card online", split: "More than one way", credit: "A photo session credit" };

// The kinds of session the owner can offer (server: service_fields.KIND_LABELS).
export const SESSION_KINDS = [
  ["studio", "Studio portraits"], ["seasonal", "Seasonal portraits"], ["puppy", "Puppy portraits"],
  ["birthday", "Birthday portraits"], ["multi_pet", "Multiple-pet portraits"], ["mini", "Holiday mini session"],
  ["outdoor", "Outdoor photography"], ["event", "Special photography event"], ["custom", "Custom session"],
  ["action", "Action portraits"], ["people", "People & pets"], ["senior", "Senior pets"], ["graduation", "Graduation portraits"],
];

// "Who can book it" on the form is one question with three answers; the server keeps it as
// two fields (visibility, eligibility), because a private type and a graduates type are different rules.
export const whoCanBook = (photo) => (photo?.visibility === "private" ? "private" : photo?.eligibility === "training_graduates" ? "graduates" : "public");
export const whoCanBookFields = (answer) => ({
  visibility: answer === "private" ? "private" : "public",
  eligibility: answer === "graduates" ? "training_graduates" : "anyone",
});

// A new session type's starting values (server defaults: service_fields.PhotoServiceIn).
export const blankSessionType = () => ({
  name: "", description: "", base_price: 50, duration_minutes: 30, active: true,
  photo: { session_kind: "studio", included_pets: 1, max_pets: 1, extra_pet_fee: 0, buffer_before_minutes: 0,
    buffer_after_minutes: 0, location: "", gallery_delivery_days: "", cancellation_policy: "", prep_instructions: "",
    fee_includes: "", pay_when: "online", visibility: "public", available_from: "", available_until: "",
    // Changing a booked session. These starting values are "as it always was": a full
    // refund whenever it is cancelled, and clients ask the studio to move it.
    change_notice_hours: 24, late_cancel_refund_pct: 100, client_moves_included: 0,
    // Where the Photography pages list it, and who may book it online.
    category: "studio", display_order: 0, eligibility: "anyone",
    // Whether one photo session credit (from a prepaid photography pack) pays for it.
    accepts_credit: false },
});

// What a session type's three change settings mean, in one sentence each, for the form
// (the server's rule: backend/domains/photography/change_rules.py).
export function changeTermsWords(photo) {
  const n = (v, fallback) => (String(v ?? "").trim() === "" || Number.isNaN(Number(v)) ? fallback : Number(v));
  const hours = Math.max(1, Math.round(n(photo?.change_notice_hours, 24)));
  const pct = Math.min(100, Math.max(0, Math.round(n(photo?.late_cancel_refund_pct, 100))));
  const moves = Math.min(5, Math.max(0, Math.round(n(photo?.client_moves_included, 0))));
  const cancel = pct >= 100
    ? "A cancelled session's fee is always refunded in full."
    : `Cancelled ${hours} hours or more ahead: refunded in full. Cancelled later than that: ${pct === 0 ? "nothing is refunded" : `${pct}% is refunded and ${100 - pct}% is kept`}.`;
  const move = moves === 0
    ? "Clients ask you to move a session; they can't move it online."
    : `A client can move it online ${moves === 1 ? "once" : `${moves} times`}, up to ${hours} hours before it starts.`;
  return { cancel, move };
}

// What is sent to PUT/POST /services for a session type: the service's own
// fields plus its photography block. Numbers are numbers; an empty gallery
// days means "the studio's usual".
export function sessionTypeBody(form, existing = null) {
  const p = form.photo || {};
  const num = (v, fallback = 0) => (String(v ?? "").trim() === "" || Number.isNaN(Number(v)) ? fallback : Number(v));
  const maxPets = Math.max(1, Math.round(num(p.max_pets, 1)));
  return {
    name: String(form.name || "").trim(),
    description: String(form.description || "").trim(),
    base_price: num(form.base_price),
    service_type: "photography",
    duration_minutes: Math.max(5, Math.round(num(form.duration_minutes, 30))),
    capacity_per_slot: existing?.capacity_per_slot || 1,
    active: form.active !== false,
    color: existing?.color || "#f59e0b",
    icon: existing?.icon || "fa-camera-retro",
    is_addon: false,
    addon_for: [],
    photo: {
      session_kind: p.session_kind || "studio",
      included_pets: Math.min(maxPets, Math.max(1, Math.round(num(p.included_pets, 1)))),
      max_pets: maxPets,
      extra_pet_fee: num(p.extra_pet_fee),
      buffer_before_minutes: Math.max(0, Math.round(num(p.buffer_before_minutes))),
      buffer_after_minutes: Math.max(0, Math.round(num(p.buffer_after_minutes))),
      location: String(p.location || "").trim(),
      gallery_delivery_days: String(p.gallery_delivery_days ?? "").trim() === "" ? null : Math.max(1, Math.round(num(p.gallery_delivery_days, 14))),
      cancellation_policy: String(p.cancellation_policy || "").trim(),
      prep_instructions: String(p.prep_instructions || "").trim(),
      fee_includes: String(p.fee_includes || "").trim(),
      pay_when: p.pay_when === "at_session" ? "at_session" : "online",
      visibility: p.visibility === "private" ? "private" : "public",
      // A seasonal session type: the first and last day a client can book it on (empty = all year).
      available_from: p.available_from || null,
      available_until: p.available_until || null,
      // Changing a booked session: notice for a free change, the share refunded after it, a client's own online moves.
      change_notice_hours: Math.min(720, Math.max(1, Math.round(num(p.change_notice_hours, 24)))),
      late_cancel_refund_pct: Math.min(100, Math.max(0, Math.round(num(p.late_cancel_refund_pct, 100)))),
      client_moves_included: Math.min(5, Math.max(0, Math.round(num(p.client_moves_included, 0)))),
      // The group it is listed under (null = the server places it by its kind), its place in the
      // group, and whether only training graduates may book it online.
      category: ["studio", "outdoor_action", "special_memories"].includes(p.category) ? p.category : null,
      display_order: Math.min(999, Math.max(0, Math.round(num(p.display_order, 0)))),
      eligibility: p.eligibility === "training_graduates" ? "training_graduates" : "anyone",
      accepts_credit: p.accepts_credit === true,
    },
  };
}

// The gallery sites an order can be recorded against, the studio's current one first
// (server: photography/providers.py). An order recorded before the move stays a Pixieset one.
export const GALLERY_SITES = [["shootproof", "ShootProof"], ["pixieset", "Pixieset"]];

/** The name of the gallery site a web address is on, for a button: "ShootProof", "Pixieset", else "your gallery site". */
export function gallerySiteName(url) {
  let host = "";
  try { host = new URL(String(url || "")).hostname.toLowerCase(); } catch { host = ""; }
  const on = (domain) => host === domain || host.endsWith(`.${domain}`);
  return on("shootproof.com") ? "ShootProof" : on("pixieset.com") ? "Pixieset" : "your gallery site";
}

// A gallery order's worked-out numbers, the same sums as the server
// (external_sales.totals), so the form can show them while it is typed.
export function orderTotals(o) {
  const n = (k) => Number(o?.[k] || 0);
  const customerPaid = n("gross") - n("discounts") + n("sales_tax");
  const r = (v) => Math.round(v * 100) / 100;
  return { income: r(n("gross") - n("discounts") - n("refunds")), customer_paid: r(customerPaid),
    net_proceeds: r(customerPaid - n("refunds") - n("costs") - n("fees")) };
}

/** A day that may be years back (when photos were taken): 'Sat, Jun 14' this year, 'Jun 14, 2023' for any other. */
export function dayMaybeYearsBack(iso, thisYear = new Date().getFullYear()) {
  if (!iso) return "";
  const d = new Date(`${String(iso).slice(0, 10)}T12:00:00`);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.getFullYear() === thisYear
    ? d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })
    : d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}
