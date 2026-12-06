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

/** Where photos can be sold today: the Photo Specials running today and the
 *  events on today, as the server lists them (it decides what "today" is).
 *  A list that could not be read is left out rather than guessed. */
export async function loadPhotoSalesToday() {
  const [specials, events] = await Promise.allSettled([api.get("/admin/photo-specials/today"), api.get("/admin/events/today")]);
  const out = [];
  if (specials.status === "fulfilled") {
    for (const row of specials.value?.data?.specials || []) {
      if (!row?.special?.id) continue;
      out.push({ kind: "special", id: row.special.id, name: row.special.name || "Photo special", date: row.date,
        packages: row.special.packages ?? null, booked: row.booked_count || 0 });
    }
  }
  if (events.status === "fulfilled") {
    for (const ev of events.value?.data?.events || []) {
      if (!ev?.id) continue;
      out.push({ kind: "event", id: ev.id, name: ev.name || "Event", date: events.value.data.date, packages: ev.packages ?? null });
    }
  }
  return out;
}
