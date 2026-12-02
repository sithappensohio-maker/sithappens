// Lightweight time and date formatters: a 12-hour clock and US date order.
//
// These used to follow "Time format" / "Date format" settings under Settings →
// Portal & UI Polish. Only about a dozen staff screens call these helpers, so
// those settings changed a handful of screens and nothing a client sees. The
// settings were removed 2026-12-02 (owner decision); every screen now shows
// the same format the rest of the app always used.
//
// Usage:
//   import { fmtTime, fmtDate } from "../lib/format";
//   <span>{fmtTime("14:30")}</span>      // → "2:30 PM"
//   <span>{fmtDate("2026-06-15")}</span> // → "06/15/2026"

export function fmtTime(t) {
  if (!t) return "";
  // Accept "HH:MM" or "HH:MM:SS" or ISO timestamps.
  let h, m;
  try {
    if (t.includes("T")) {
      const d = new Date(t);
      h = d.getHours();
      m = d.getMinutes();
    } else {
      const [hh, mm] = t.split(":");
      h = parseInt(hh, 10);
      m = parseInt(mm, 10);
    }
  } catch {
    return t;
  }
  if (isNaN(h) || isNaN(m)) return t;
  const pad = (n) => String(n).padStart(2, "0");
  const ap = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  return `${h12}:${pad(m)} ${ap}`;
}

export function fmtDate(d) {
  if (!d) return "";
  // Accept "YYYY-MM-DD" or ISO.
  let y, mo, da;
  try {
    if (d.includes("T") || d.length > 10) {
      const x = new Date(d);
      y = x.getFullYear();
      mo = x.getMonth() + 1;
      da = x.getDate();
    } else {
      [y, mo, da] = d.split("-").map((x) => parseInt(x, 10));
    }
  } catch {
    return d;
  }
  if (!y || !mo || !da) return d;
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(mo)}/${pad(da)}/${y}`;
}

// Money boxes are text with a decimal keypad: a focused number box changes its value under
// the scroll wheel. A leading "$" and thousands commas (1,200.00) are allowed; a comma
// anywhere else ("89,99") is refused rather than read as 8999.
export function parseAmount(v) {
  const s = String(v ?? "").trim().replace(/^\$\s*/, "");
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$|^\.\d{1,2}$/.test(s)) return null;
  return Number(s.replace(/,/g, ""));
}
