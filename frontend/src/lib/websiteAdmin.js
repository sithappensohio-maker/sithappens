/* The admin Website section's rules, kept apart from the screens so they can
 * be tested without rendering. The server (backend/domains/website) is the
 * authority on what is valid; these only shape what the editor offers. */

export const SECTION_TYPES = {
  text:                 { label: "Text",                     icon: "fa-align-left",     fields: ["eyebrow", "heading", "body", "buttons"] },
  features:             { label: "Feature cards",            icon: "fa-table-cells",    fields: ["eyebrow", "heading", "body", "items", "buttons"] },
  steps:                { label: "Numbered steps",           icon: "fa-list-ol",        fields: ["eyebrow", "heading", "body", "items", "buttons"] },
  faq:                  { label: "Questions & answers",      icon: "fa-circle-question", fields: ["heading", "items"], itemLabels: ["Question", "Answer"] },
  image_text:           { label: "Photo with text",          icon: "fa-image",          fields: ["eyebrow", "heading", "body", "image_id", "buttons"] },
  gallery:              { label: "Photo gallery",            icon: "fa-images",         fields: ["heading", "body", "image_ids"] },
  cta:                  { label: "Call to action band",      icon: "fa-bullhorn",       fields: ["heading", "body", "buttons"] },
  pricing:              { label: "Prices (live)",            icon: "fa-tag",            fields: ["service", "eyebrow", "heading", "body", "buttons"], live: "Prices come from Services and the additional-dog discount." },
  hours:                { label: "Hours (live)",             icon: "fa-clock",          fields: ["heading", "body"], live: "Hours come from Settings → Hours & Closures." },
  contact_details:      { label: "Contact details (live)",   icon: "fa-address-card",   fields: ["heading", "body"], live: "Phone, email and address come from Settings → Public Website." },
  training_programs:    { label: "Training programs (live)", icon: "fa-graduation-cap", fields: ["heading", "body"], live: "Programs marked publicly visible in Training." },
  photography_services: { label: "Photo sessions (live)",    icon: "fa-camera",         fields: ["heading", "body"], live: "Photography session types from the Photography Studio." },
  meet_greet_form:      { label: "Meet & greet request form", icon: "fa-handshake",     fields: ["heading", "body"], live: "The free meet & greet request. Hidden while meet & greets are turned off." },
  contact_form:         { label: "Contact form",             icon: "fa-envelope",       fields: ["heading", "body"], live: "The 'tell us about your dog' questionnaire." },
};

export const ITEM_LIMIT = 16;
export const SECTION_LIMIT = 24;

export const LINK_PRESETS = [
  { value: "action:meet_greet", label: "Open the free meet & greet request" },
  { value: "action:contact", label: "Open the contact form" },
  { value: "action:call", label: "Call the business" },
  { value: "action:text", label: "Text the business" },
  { value: "book:daycare", label: "Book daycare (client portal)" },
  { value: "book:boarding", label: "Book boarding (client portal)" },
  { value: "book:training", label: "Training (client portal)" },
  { value: "book:photography", label: "Photography (client portal)" },
  { value: "portal:login", label: "Client portal sign-in" },
];

const SAFE_HREF = /^(https:\/\/[^\s<>"']+|tel:\+?[\d\-\s().]{7,20}|sms:\+?[\d\-\s().]{7,20}|mailto:[^\s<>"'@]+@[^\s<>"'@]+|\/(?!\/)[^\s<>"']*|#[A-Za-z][\w-]{0,60})$/;

/** Why a link would be refused, or "" when it is fine. Mirrors the server rule. */
export function hrefProblem(href) {
  const h = (href || "").trim();
  if (!h) return "A button needs a link.";
  if (LINK_PRESETS.some((p) => p.value === h)) return "";
  return SAFE_HREF.test(h) ? "" : "Use https://, tel:, sms:, mailto:, a page on this site (/page) or a preset.";
}

/** A section id unique within the page, from its type. */
export function newSectionId(type, sections = []) {
  const base = type.replace(/_/g, "-");
  const taken = new Set(sections.map((s) => s.id));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

export function blankSection(type, sections = []) {
  return {
    id: newSectionId(type, sections), type, eyebrow: "", heading: "", body: "",
    items: ["features", "steps", "faq"].includes(type) ? [{ title: "", body: "" }] : [],
    image_id: null, image_ids: [], buttons: [], service: type === "pricing" ? "daycare" : null, hidden: false,
  };
}

/** A copy of `list` with the element at `from` moved by `delta` (bounded). */
export function move(list, from, delta) {
  const to = from + delta;
  if (from < 0 || from >= list.length || to < 0 || to >= list.length) return list;
  const next = [...list];
  const [it] = next.splice(from, 1);
  next.splice(to, 0, it);
  return next;
}

/** Placeholders in a string that the server does not know. */
export function unknownTokens(text, tokens) {
  const known = new Set(Object.keys(tokens || {}));
  const found = [...String(text || "").matchAll(/\{\{\s*([a-z_]+)\s*\}\}/g)].map((m) => m[1]);
  return [...new Set(found.filter((t) => !known.has(t)))];
}

/** Every text field in a page's content, for a quick client-side token check. */
export function pageTexts(content) {
  if (!content) return [];
  const out = [];
  const h = content.hero || {};
  out.push(h.eyebrow, h.heading, h.lede, h.note, ...(h.buttons || []).map((b) => b.label));
  for (const s of content.sections || []) {
    out.push(s.eyebrow, s.heading, s.body, ...(s.items || []).flatMap((i) => [i.title, i.body]),
      ...(s.buttons || []).map((b) => b.label));
  }
  out.push(content.seo?.title, content.seo?.description);
  return out.filter(Boolean);
}

export function photoSrc(apiBase, id, size = "card") {
  return id ? `${apiBase}/public/website/photos/${encodeURIComponent(id)}/${size}` : "";
}

/** Google shows roughly this many characters; longer is clipped there. */
export const SEO_LIMITS = { title: 60, description: 160 };

export function statusOf(page) {
  if (!page) return { label: "", tone: "info" };
  if (page.never_edited) return { label: "Starter copy", tone: "info" };
  if (page.has_unpublished_changes) return { label: "Unpublished changes", tone: "warning" };
  return { label: "Live", tone: "success" };
}
