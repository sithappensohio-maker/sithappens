// Server-side handling of the two forms. A page posts to itself; the result is
// rendered on the same page (input kept on error, a thank-you on success).
import { getLive, postForm } from "./backend.js";
import { landingFor, linkContext } from "./links.js";
import { clockLabel, friendlyError, isBot, parseContact, parseMeetGreet } from "./site.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function whenLabel(date, time) {
  try {
    const d = new Date(`${date}T12:00:00`);
    const day = d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
    return time ? `${day} at ${clockLabel(time)}` : day;
  } catch {
    return `${date} ${time || ""}`.trim();
  }
}

async function slotsFor(date, request) {
  if (!DAY.test(date || "")) return null;
  try {
    const r = await getLive(`/public/meet-greet-slots?date_str=${encodeURIComponent(date)}`, request);
    return r.ok ? r.data.slots || [] : [];
  } catch {
    return [];
  }
}

/** Read the query (?mg_date=) and, for a POST, the submitted form.
 *  Returns { meet_greet: state, contact: state }. */
export async function handleForms(request, url, { post = postForm } = {}) {
  const out = { meet_greet: {}, contact: {} };
  const pickedDate = url.searchParams.get("mg_date") || "";
  if (DAY.test(pickedDate)) out.meet_greet = { date: pickedDate, slots: await slotsFor(pickedDate, request) };
  if (request.method !== "POST") return out;

  let fd;
  try { fd = await request.formData(); } catch { return out; }
  // Which page (and campaign) this request came through: the form posts back
  // to the page's own address, query string included.
  const landing = landingFor(linkContext({ url }));
  const which = String(fd.get("form") || "");

  if (which === "meet_greet") {
    const { body, errors } = parseMeetGreet(fd);
    body.landing = landing;
    const base = { values: body, errors, date: body.date, slots: await slotsFor(body.date, request) };
    if (isBot(fd)) { out.meet_greet = { status: "ok", whenLabel: whenLabel(body.date, body.time) }; return out; }
    if (Object.keys(errors).length) { out.meet_greet = { ...base, status: "err", message: "Please fix the highlighted fields." }; return out; }
    const r = await post("/public/meet-greet-request", body, request).catch(() => ({ ok: false, status: 0, data: {} }));
    out.meet_greet = r.ok
      ? { status: "ok", whenLabel: whenLabel(body.date, body.time) }
      : { ...base, slots: await slotsFor(body.date, request), status: "err", message: friendlyError(r.status, r.data?.detail) };
    return out;
  }

  if (which === "contact") {
    const { body, errors } = parseContact(fd);
    body.landing = landing;
    if (isBot(fd)) { out.contact = { status: "ok" }; return out; }
    if (Object.keys(errors).length) { out.contact = { values: body, errors, status: "err", message: "Please fix the highlighted fields." }; return out; }
    const r = await post("/public/contact-inquiry", body, request).catch(() => ({ ok: false, status: 0, data: {} }));
    out.contact = r.ok ? { status: "ok" } : { values: body, errors: {}, status: "err", message: friendlyError(r.status, r.data?.detail) };
  }
  return out;
}
