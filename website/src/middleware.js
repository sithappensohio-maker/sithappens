// Runs before every request: old-address redirects, the bare domain → www,
// security headers, and "noindex" while the site is not launched.
import { defineMiddleware } from "astro:middleware";
import { getSite } from "./lib/backend.js";
import { findRedirect, safeRedirectTarget, securityHeaders } from "./lib/site.js";

export const onRequest = defineMiddleware(async (context, next) => {
  const { url, request } = context;
  let site = null;
  if (url.pathname !== "/healthz") {
    try { site = await getSite(); } catch { /* the page itself reports the outage */ }
  }

  if (site && request.method === "GET") {
    // One canonical host: the bare domain (and any other alias) → the www address.
    const canonical = new URL(site.canonical_base_url);
    const forwardedHost = (request.headers.get("x-forwarded-host") || request.headers.get("host") || "").split(",")[0].trim().toLowerCase();
    if (forwardedHost && forwardedHost === canonical.hostname.replace(/^www\./, "")) {
      return Response.redirect(`${canonical.origin}${url.pathname}${url.search}`, 301);
    }
    const rule = findRedirect(url.pathname, site.redirects);
    const target = rule && safeRedirectTarget(rule.to);
    if (target) {
      return new Response(null, { status: rule.status, headers: { Location: target, "Cache-Control": "public, max-age=3600" } });
    }
  }

  const response = await next();
  const https = (request.headers.get("x-forwarded-proto") || url.protocol.replace(":", "")) === "https" || !!request.headers.get("cf-visitor");
  try {
    for (const [k, v] of Object.entries(securityHeaders({ https }))) response.headers.set(k, v);
    if (!site || site.site_noindex || url.pathname.startsWith("/forms/")) response.headers.set("X-Robots-Tag", "noindex, nofollow");
  } catch { /* an immutable response (a redirect) keeps its own headers */ }
  return response;
});
