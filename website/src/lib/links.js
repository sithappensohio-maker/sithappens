// Where a resolved button actually points on this website.
//
// The app resolves every editor link (book:daycare → the portal, action:call →
// tel:…) and marks the two that open a form with `action`. The website decides
// where those forms live: on this page when it has one, otherwise the
// dedicated pages that always have them.
//
// Links into the client app are tagged ?from=website&page=/this-page (plus any
// utm_* the visitor arrived with) so a sign-up that follows is counted as
// coming from the website. Nothing about the visitor is added.

const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign"];
const UTM = /^[A-Za-z0-9_.-]{1,60}$/;

/** The link context for one page view. */
export function linkContext({ hasMeetGreet = false, bookingBase = "", url } = {}) {
  const utm = {};
  if (url) for (const k of UTM_KEYS) { const v = url.searchParams.get(k) || ""; if (UTM.test(v)) utm[k] = v; }
  return { hasMeetGreet, bookingBase: String(bookingBase || "").replace(/\/+$/, ""), page: url ? url.pathname : "/", utm };
}

/** Add the website arrival to a link that goes into the client app. */
export function tagForApp(href, ctx = {}) {
  if (!ctx.bookingBase || (!href.startsWith(ctx.bookingBase + "/") && href !== ctx.bookingBase)) return href;
  const u = new URL(href);
  u.searchParams.set("from", "website");
  u.searchParams.set("page", ctx.page || "/");
  for (const [k, v] of Object.entries(ctx.utm || {})) u.searchParams.set(k, v);
  return u.toString();
}

export function buttonHref(button, ctx = {}) {
  if (!button) return "/";
  if (button.action === "meet_greet") return ctx.hasMeetGreet ? "#meet-greet" : "/meet-greet#meet-greet";
  if (button.action === "contact") return "/contact#form";
  const href = String(button.href || "");
  // Only schemes the app allows; anything else falls back to home rather than
  // printing an unexpected link.
  if (!/^(https:\/\/|tel:|sms:|mailto:|\/(?!\/)|#)/.test(href)) return "/";
  return tagForApp(href, ctx);
}

/** The website arrival a form sends with its request (see the app's
 *  growth attribution.clean_landing, which re-checks every value). */
export function landingFor(ctx = {}) {
  return { site: "website", page: ctx.page || "/", ...(ctx.utm || {}) };
}

export const isExternal = (href) => /^https:\/\//.test(href || "");
