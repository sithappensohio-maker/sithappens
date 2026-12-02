/* Centralized client-facing wording — Focused Client Usability phase.
 *
 * These are DISPLAY-ONLY relabels for text a client actually reads. They
 * never rename a database field, an API response key, or any internal
 * status value — only what's rendered. Import these constants everywhere a
 * client-facing screen needs one of these concepts so the same idea never
 * reads differently on two different screens.
 */

export const CLIENT_LABELS = {
  creditPack: "Prepaid visits",
  creditPackSingular: "Prepaid visit",
  credits: "Visits remaining",
  invoice: "Bill",
  balanceDue: "Amount due",
  accountCredit: "Credit on your account",
  approvalRequired: "We'll confirm your request",
  openCapacity: "Spots available",
  fulfilled: "Completed",
};

/* Client-facing booking-status labels. A booking's raw `status` field
 * (pending/approved/rejected/completed/cancelled) is never renamed in the
 * database — this only maps it to plain language wherever a client sees it. */
export const BOOKING_STATUS_LABELS = {
  // Stage 1 — matches the wizard's success screen word for word. A client
  // who was told "Request submitted" must not then find a badge using
  // different language for the same row.
  pending: "Pending approval",
  approved: "Confirmed",
  rejected: "Not able to confirm",
  completed: "Completed",
  cancelled: "Cancelled",
};

export function bookingStatusLabel(status) {
  return BOOKING_STATUS_LABELS[status] || status;
}

/* Waitlist entries are a separate resource from bookings but use the same
 * plain-language family of statuses where relevant. */
export const WAITLIST_STATUS_LABELS = {
  waiting: "On the waitlist",
  offered: "A spot opened up",
  accepted: "Confirmed",
  declined: "Declined",
  expired: "Offer expired",
};

export function waitlistStatusLabel(status) {
  return WAITLIST_STATUS_LABELS[status] || status;
}

/* Settings → Client Portal Controls lets the owner set a little portal wording.
 * Older installs saved the app's then-default text into those boxes, so what is
 * stored is often not wording the owner chose. Those old defaults are treated as
 * blank, which lets the app's own current wording show:
 *   - the prepaid-visits card heading reads "Prepaid visits", not "Credits";
 *   - each My Bookings tab keeps its own "nothing here" line instead of one
 *     sentence on every tab. */
export const PORTAL_OLD_DEFAULTS = {
  credits: "Credits",
  my_bookings: "My Bookings",
  no_bookings: "No bookings yet — book your dog's first day!",
};

/** The owner's wording for a portal heading, or `fallback` when the box is blank
 *  or still holds the old built-in default. */
export function portalLabel(labels, key, fallback) {
  const v = String((labels || {})[key] ?? "").trim();
  return v && v !== PORTAL_OLD_DEFAULTS[key] ? v : fallback;
}

/** The owner's own "no bookings" message, or "" to use the per-tab wording. */
export function portalNoBookingsMessage(emptyStates) {
  const v = String((emptyStates || {}).no_bookings ?? "").trim();
  return v === PORTAL_OLD_DEFAULTS.no_bookings ? "" : v;
}
