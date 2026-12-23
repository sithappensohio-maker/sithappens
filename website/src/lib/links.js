// Where a resolved button actually points on this website.
//
// The app resolves every editor link (book:daycare → the portal, action:call →
// tel:…) and marks the two that open a form with `action`. The website decides
// where those forms live: on this page when it has one, otherwise the
// dedicated pages that always have them.

export function buttonHref(button, { hasMeetGreet = false } = {}) {
  if (!button) return "/";
  if (button.action === "meet_greet") return hasMeetGreet ? "#meet-greet" : "/meet-greet#meet-greet";
  if (button.action === "contact") return "/contact#form";
  const href = String(button.href || "");
  // Only schemes the app allows; anything else falls back to home rather than
  // printing an unexpected link.
  if (/^(https:\/\/|tel:|sms:|mailto:|\/(?!\/)|#)/.test(href)) return href;
  return "/";
}

export const isExternal = (href) => /^https:\/\//.test(href || "");
