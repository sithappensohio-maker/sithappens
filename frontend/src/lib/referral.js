/* The referral / partner code someone arrived with.
 *
 * A link like /?ref=VALLEYRESCUE (a partner) or /?ref=7KTUMQ (a client's
 * own referral code) is remembered on this device for 60 days, so that
 * whichever door the person finally walks through — sign-up, a Meet & Greet
 * request, "Tell us about your dog" — it carries the code. The server
 * decides what the code means (backend domains/growth/attribution.py); an
 * unknown code is simply ignored there.
 */
const KEY = "sh_ref";
const DAYS = 60;

export function cleanCode(raw) {
  const code = String(raw || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return code.length >= 3 && code.length <= 20 ? code : "";
}

export function codeFromSearch(search) {
  try {
    const p = new URLSearchParams(search || "");
    return cleanCode(p.get("ref") || p.get("partner"));
  } catch { return ""; }
}

export function rememberRef(code, now = Date.now()) {
  const c = cleanCode(code);
  if (!c) return;
  try { localStorage.setItem(KEY, JSON.stringify({ code: c, at: now })); } catch { /* private mode */ }
}

export function storedRef(now = Date.now()) {
  try {
    const row = JSON.parse(localStorage.getItem(KEY) || "null");
    if (!row || !row.code || now - Number(row.at || 0) > DAYS * 86400000) return "";
    return cleanCode(row.code);
  } catch { return ""; }
}

export function forgetRef() {
  try { localStorage.removeItem(KEY); } catch { /* nothing */ }
}
