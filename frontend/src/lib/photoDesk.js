/* Selling photos at the desk — the pieces the Photo Specials screen and the
 * Front Desk's "Sell photos" window share, so a photo order started from a
 * reservation is filled in the same way wherever it is started.
 *
 * Nothing here takes money. The sale is the photo-order engine's own
 * (components/EventPhotosPanel + backend/domains/photo_orders).
 */
import { api } from "./api";

export const fmtRosterDay = (iso) => {
  if (!iso) return "";
  return new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
};

export const fmtTime = (hhmm) => {
  if (!hhmm) return "";
  const [h, m] = hhmm.split(":").map(Number);
  const ampm = h >= 12 ? "PM" : "AM";
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")} ${ampm}`;
};

/** What a new photo order starts with when it comes from a reservation: who,
 *  how to reach them, every dog in the portrait, and the booking it is tied to. */
export function orderFillFromReservation(r) {
  return {
    booking_id: r.booking_id, client_id: r.client_id || null, primary_contact: r.client_name || "",
    email: r.client_email || "", phone: r.client_phone || "",
    dogs: [r.dog_name, r.other_dogs].filter(Boolean).join(", "),
    photo_use: !!r.photo_use_ok,   // what they said when they booked
  };
}

/** A special's live reservations that match what was typed, as the rows the
 *  new-order search shows. */
export function reservationMatches(reservations, q) {
  const term = (q || "").toLowerCase();
  return (reservations || [])
    .filter((r) => r.status !== "cancelled"
      && `${r.client_name} ${r.dog_name} ${r.other_dogs || ""} ${r.client_email} ${r.client_phone}`.toLowerCase().includes(term))
    .map((r) => ({
      id: r.booking_id, title: r.client_name || r.dog_name, tag: `${fmtRosterDay(r.date)} ${fmtTime(r.time)}`, sub: r.dog_name,
      fill: orderFillFromReservation(r),
    }));
}

export async function searchSpecialReservations(specialId, q) {
  const { data } = await api.get(`/admin/photo-specials/${specialId}/reservations`);
  return reservationMatches(data.reservations, q);
}

const fmtDay = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

/** When a special or event runs, in words: one day, or first to last. */
export function whenWords(place) {
  if (!place?.firstDay) return "";
  return !place.lastDay || place.lastDay === place.firstDay ? fmtDay(place.firstDay) : `${fmtDay(place.firstDay)} to ${fmtDay(place.lastDay)}`;
}

/** Everything photos can be sold for, as the server lists it: the Photo
 *  Specials and events on TODAY first (`today: true`; the server decides what
 *  today is), then every other one that has photo packages, the most recent
 *  first. Photos are also bought on a later day, so the desk can always pick.
 *  One list failing leaves the other; both failing is an error, not "nothing". */
export async function loadPhotoSales() {
  const [specials, events] = await Promise.allSettled([api.get("/admin/photo-specials/today"), api.get("/admin/events/today")]);
  if (specials.status !== "fulfilled" && events.status !== "fulfilled") throw new Error("Couldn't load what photos can be sold for.");
  const days = (row) => ({ firstDay: row.first_day || null, lastDay: row.last_day || null });
  const today = [], others = [];
  if (specials.status === "fulfilled") {
    const data = specials.value?.data || {};
    for (const row of data.specials || []) {
      if (!row?.special?.id) continue;
      today.push({ kind: "special", id: row.special.id, name: row.special.name || "Photo special", date: row.date, today: true,
        packages: row.special.packages ?? null, booked: row.booked_count || 0, ...days(row.special) });
    }
    for (const sp of data.others || []) {
      if (sp?.id) others.push({ kind: "special", id: sp.id, name: sp.name || "Photo special", date: data.date, today: false, packages: sp.packages ?? null, ...days(sp) });
    }
  }
  if (events.status === "fulfilled") {
    const data = events.value?.data || {};
    for (const [list, into, isToday] of [[data.events, today, true], [data.others, others, false]]) {
      for (const ev of list || []) {
        if (ev?.id) into.push({ kind: "event", id: ev.id, name: ev.name || "Event", date: data.date, today: isToday, packages: ev.packages ?? null, ...days(ev) });
      }
    }
  }
  others.sort((a, b) => (b.lastDay || "").localeCompare(a.lastDay || ""));
  return [...today, ...others];
}
