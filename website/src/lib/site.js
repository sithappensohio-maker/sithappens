// Pure helpers for the website: no network, no Astro, so they are unit-tested
// directly (tests/site.test.js).

/** Plain text → paragraphs (blank line = new paragraph). Escaping is Astro's job. */
export function paragraphs(text) {
  return String(text || "").split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
}

/** Where a photo is served on this site. The app's photo route is proxied. */
export function photoUrl(id, size = "card") {
  return `/media/website/${encodeURIComponent(id)}/${size}`;
}

const SIZE_ORDER = ["thumb", "card", "pdp", "zoom"];

/** src, srcset, width and height for an <img>, from the sizes the app made. */
export function imageAttrs(image, preferred = "pdp") {
  if (!image) return null;
  const sizes = image.sizes || {};
  const available = SIZE_ORDER.filter((s) => sizes[s]?.w);
  const main = sizes[preferred]?.w ? preferred : available[available.length - 1] || preferred;
  return {
    src: photoUrl(image.id, main),
    srcset: available.map((s) => `${photoUrl(image.id, s)} ${sizes[s].w}w`).join(", "),
    width: sizes[main]?.w,
    height: sizes[main]?.h,
    alt: image.decorative ? "" : image.alt || "",
  };
}

/** The page key for a request path, from the site's own nav (no trailing slash games). */
export function pageKeyForPath(path, nav) {
  const clean = "/" + String(path || "/").replace(/^\/+|\/+$/g, "");
  const hit = (nav || []).find((p) => p.path === clean);
  return hit ? hit.key : null;
}

/** The redirect for a path, if any. A rule ending in /* matches everything under it. */
export function findRedirect(path, rules) {
  const clean = "/" + String(path || "/").replace(/^\/+|\/+$/g, "");
  const lower = clean.toLowerCase();
  for (const r of rules || []) {
    const from = String(r.from || "");
    if (from.endsWith("/*")) {
      const base = from.slice(0, -2).toLowerCase();
      if (lower === base || lower.startsWith(base + "/")) return { to: r.to, status: r.permanent === false ? 302 : 301 };
    } else if (lower === from.replace(/\/+$/, "").toLowerCase()) {
      return { to: r.to, status: r.permanent === false ? 302 : 301 };
    }
  }
  return null;
}

/** Only redirect to this site or to an https address — never anywhere else. */
export function safeRedirectTarget(to) {
  const t = String(to || "");
  if (t.startsWith("/") && !t.startsWith("//")) return t;
  if (/^https:\/\/[^\s<>"']+$/.test(t)) return t;
  return null;
}

const xmlEscape = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function sitemapXml(pages) {
  const urls = (pages || []).filter((p) => !p.noindex).map((p) => {
    const lastmod = p.lastmod ? `<lastmod>${xmlEscape(String(p.lastmod).slice(0, 10))}</lastmod>` : "";
    return `  <url><loc>${xmlEscape(p.url)}</loc>${lastmod}</url>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}

export function robotsTxt({ noindex, base }) {
  if (noindex) return "User-agent: *\nDisallow: /\n";
  return `User-agent: *\nAllow: /\nDisallow: /forms/\n\nSitemap: ${base.replace(/\/+$/, "")}/sitemap.xml\n`;
}

/** Headers every response carries. CSP itself is the <meta> Astro writes per page. */
export function securityHeaders({ https = true } = {}) {
  const h = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "Cross-Origin-Opener-Policy": "same-origin",
  };
  if (https) h["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains";
  return h;
}

/** "13:30" → "1:30 PM" for people; the form still sends "13:30". */
export function clockLabel(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ""));
  if (!m) return String(hhmm || "");
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]} ${h < 12 ? "AM" : "PM"}`;
}

// ------------------------------------------------------------------ forms

const s = (fd, k, max = 200) => String(fd.get(k) ?? "").trim().slice(0, max);
const many = (fd, k) => fd.getAll(k).map(String).filter(Boolean);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A bot filled the hidden field. */
export const isBot = (fd) => String(fd.get("website") || "").trim() !== "";

/** Meet & greet form → the app's MeetGreetRequestIn, plus field errors. */
export function parseMeetGreet(fd) {
  const body = {
    owner_name: s(fd, "owner_name", 120), email: s(fd, "email", 200).toLowerCase(), phone: s(fd, "phone", 40),
    dog_name: s(fd, "dog_name", 80), date: s(fd, "date", 10), time: s(fd, "time", 5),
    interests: many(fd, "interests").filter((i) => ["daycare", "boarding", "in_person_training", "grooming", "not_sure"].includes(i)),
    message: s(fd, "message", 2000), heard_from: s(fd, "heard_from", 40), heard_from_detail: "",
  };
  const errors = {};
  if (!body.owner_name) errors.owner_name = "Please tell us your name.";
  if (!EMAIL.test(body.email)) errors.email = "Please enter a valid email address.";
  if (body.phone.replace(/\D/g, "").length < 7) errors.phone = "Please enter a phone number.";
  if (!body.dog_name) errors.dog_name = "Please tell us your dog's name.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date)) errors.date = "Please choose a date.";
  if (!/^\d{2}:\d{2}$/.test(body.time)) errors.time = "Please choose a time.";
  if (!body.interests.length) body.interests = ["not_sure"];
  return { body, errors };
}

/** Contact questionnaire → the app's ContactInquiryIn, plus field errors. */
export function parseContact(fd) {
  const body = {
    name: s(fd, "name", 120), email: s(fd, "email", 200).toLowerCase(), phone: s(fd, "phone", 40),
    preferred_contact: s(fd, "preferred_contact", 10) || "call",
    dog_name: s(fd, "dog_name", 80), breed: s(fd, "breed", 120), dog_age: s(fd, "dog_age", 40),
    interests: many(fd, "interests"), concerns: many(fd, "concerns"),
    message: s(fd, "message", 4000), zip: s(fd, "zip", 20), heard_from_channel: s(fd, "heard_from", 40),
  };
  const errors = {};
  if (!body.name) errors.name = "Please tell us your name.";
  if (!EMAIL.test(body.email)) errors.email = "Please enter a valid email address.";
  if (body.phone.replace(/\D/g, "").length < 7) errors.phone = "Please enter a phone number.";
  if (!["call", "text", "email"].includes(body.preferred_contact)) errors.preferred_contact = "Choose how we should reach you.";
  if (!body.dog_name) errors.dog_name = "Please tell us your dog's name.";
  if (!body.breed) errors.breed = "Please tell us the breed (or best guess).";
  if (!body.dog_age) errors.dog_age = "Please tell us your dog's age.";
  if (!body.interests.length) errors.interests = "Choose at least one.";
  if (!body.concerns.length) body.concerns = ["other"];
  if (!body.message) errors.message = "Tell us a little about your dog.";
  return { body, errors };
}

/** The app's error detail as one friendly sentence. */
export function friendlyError(status, detail) {
  if (status === 429) return "Too many requests from this connection. Please try again in a little while, or call us.";
  if (typeof detail === "string" && detail) return detail;
  if (Array.isArray(detail) && detail[0]?.msg) {
    // The app's field check (e.g. an email address it can't deliver to): say which field.
    const FIELD = { email: "Email", phone: "Phone", owner_name: "Your name", name: "Your name", dog_name: "Dog's name",
      date: "Day", time: "Time", breed: "Breed", dog_age: "Dog's age", message: "Message", interests: "Interested in" };
    const first = detail[0];
    const field = FIELD[(first.loc || []).slice(-1)[0]];
    const why = String(first.ctx?.reason || first.msg || "").replace(/^value is not a valid [a-z ]+:\s*/i, "");
    return field ? `${field}: ${why || "please check this field."}` : "Please check the form and try again.";
  }
  return "Something went wrong sending your request. Please try again, or call us.";
}
