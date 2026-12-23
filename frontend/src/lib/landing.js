/* Who arrived from the public website (sithappensohiodogtraining.com).
 *
 * The website's booking links carry ?from=website&page=/dog-daycare (plus any
 * utm_* the visitor came with). We remember that for this browser tab only
 * (sessionStorage, no cookie, nothing about the person) so the sign-up a few
 * screens later can say "came from the website, daycare page". The server
 * re-checks every value (domains/growth/attribution.clean_landing). */

const KEY = "sh_landing";
const PAGE = /^\/[a-z0-9\-/]{0,80}$/;
const UTM = /^[A-Za-z0-9_.-]{1,60}$/;

/** The arrival described by a query string, or null. Pure, for tests. */
export function landingFromSearch(search) {
  let params;
  try { params = new URLSearchParams(search || ""); } catch { return null; }
  // A guest sent to sign-in carries the original link inside ?next=.
  const next = params.get("next");
  if (params.get("from") !== "website" && next && next.startsWith("/")) {
    const q = next.indexOf("?");
    if (q >= 0) return landingFromSearch(next.slice(q));
  }
  if (params.get("from") !== "website") return null;
  const out = { site: "website" };
  const page = (params.get("page") || "").toLowerCase();
  if (PAGE.test(page)) out.page = page;
  for (const k of ["utm_source", "utm_medium", "utm_campaign"]) {
    const v = params.get(k) || "";
    if (UTM.test(v)) out[k] = v;
  }
  return out;
}

export function captureLanding(search, storage = globalThis.sessionStorage) {
  const found = landingFromSearch(search);
  if (!found || !storage) return null;
  try {
    // First arrival in this tab wins, like the server's first-touch rule.
    if (!storage.getItem(KEY)) storage.setItem(KEY, JSON.stringify(found));
  } catch { /* storage blocked: attribution is a nicety */ }
  return found;
}

export function readLanding(storage = globalThis.sessionStorage) {
  try {
    const raw = storage?.getItem(KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && parsed.site === "website" ? parsed : null;
  } catch {
    return null;
  }
}

/** The booking a website link asked for (/portal?book=daycare), or "". */
export const BOOKABLE_FROM_LINK = ["daycare", "boarding", "training", "grooming"];
export function bookTypeFromSearch(search) {
  let params;
  try { params = new URLSearchParams(search || ""); } catch { return ""; }
  if (params.get("view")) return "";   // ?view=photography&book=<id> is the photography deep link
  const t = params.get("book") || "";
  return BOOKABLE_FROM_LINK.includes(t) ? t : "";
}

/** The address bar without the one-time link parameters. */
export function withoutLinkParams(search) {
  const params = new URLSearchParams(search || "");
  ["book", "from", "page", "utm_source", "utm_medium", "utm_campaign"].forEach((k) => params.delete(k));
  const rest = params.toString();
  return rest ? `?${rest}` : "";
}
