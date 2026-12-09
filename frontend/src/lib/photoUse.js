/* May Sit Happens post this customer's dog photos? Asked, always optional, at
   events, Photo Specials and their photo orders. The words match
   backend/domains/photography/photo_use.py (a backend test checks they do):
   the server stores its own copy of what was agreed to. */

export const PHOTO_USE_TEXT = {
  event: "Sit Happens may use photos of my dog(s) from this event in its marketing and on social media.",
  special: "Sit Happens may use photos of my dog(s) from this photo session in its marketing and on social media.",
};

/** Which wording a photo-orders screen uses, from the routes it talks to. */
export const photoUseKind = (base) => (String(base || "").startsWith("/admin/events") ? "event" : "special");

function day(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/** One line for staff: the answer, and who gave it when. */
export function photoUseWords(raw) {
  const given = !!raw && raw.given === true;
  if (!raw) return "No. Not asked, or they left it unticked.";
  const who = raw.by_role === "customer" ? "they ticked it" : raw.by_name ? `recorded by ${raw.by_name}` : "recorded by staff";
  const when = day(raw.at);
  return `${given ? "Yes, OK to post" : "No, don't post"} (${who}${when ? `, ${when}` : ""})`;
}
