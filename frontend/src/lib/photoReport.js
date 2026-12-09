// The Photography Studio report's small rules: the quick date ranges and the
// CSV file. Every number comes from the server (backend/domains/photography/
// report.py); nothing is worked out here except where a date range starts.

import { addDaysISO } from "./date";

const first = (iso) => `${iso.slice(0, 7)}-01`;
const last = (iso) => addDaysISO(first(addDaysISO(first(iso), 32)), -1);   // the last day of that month

/** The quick ranges, counted from the business's own today ("2026-12-06").
 *  This month and this year run to their END, so sessions still to come are counted too. */
export function reportRanges(today) {
  const lastMonthEnd = addDaysISO(first(today), -1);
  return [
    { key: "month", label: "This month", start: first(today), end: last(today) },
    { key: "last_month", label: "Last month", start: first(lastMonthEnd), end: lastMonthEnd },
    { key: "year", label: "This year", start: `${today.slice(0, 4)}-01-01`, end: `${today.slice(0, 4)}-12-31` },
    { key: "12m", label: "Last 12 months", start: addDaysISO(today, -364), end: today },
  ];
}

export const monthLabel = (ym) => {
  const [y, m] = String(ym || "").split("-").map(Number);
  if (!y || !m) return ym || "";
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: "short", year: "numeric" });
};

const cell = (v) => {
  const text = v === null || v === undefined ? "" : String(v);
  // A leading = + - @ would be run as a formula by a spreadsheet: keep it text.
  const safe = /^[=+\-@]/.test(text) && Number.isNaN(Number(text)) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const line = (...cells) => cells.map(cell).join(",");
const amount = (n) => Number(n || 0).toFixed(2);

/** The report as a CSV file's text: one titled block per part of the screen. */
export function reportCsv(report) {
  const s = report.sessions, g = report.galleries, m = report.money;
  const out = [line("Photography report", `${report.start} to ${report.end}`), "",
    line("Sessions (counted on the day they take place)"),
    line("Booked", s.booked), line("Photographed", s.photographed), line("Still to come", s.upcoming),
    line("Cancelled", s.canceled), line("No-shows", s.no_show), line("Day passed, never marked", s.unmarked), "",
    line("Galleries"),
    line("Delivered", g.delivered), line("On time", g.on_time), line("Late", g.late), line("Still waiting", g.waiting),
    line("Overdue", g.overdue), line("Average days from session to gallery", g.average_days ?? ""),
    ...(g.added_directly ? [line("Galleries added on the Galleries tab, delivered", g.added_directly.delivered),
      line("Galleries added on the Galleries tab, still drafts", g.added_directly.drafts)] : []), ""];
  const ev = report.event_photos;
  if (ev) {
    const c = ev.counts;
    out.push(line("Event photos (Photo Specials and events; orders paid in this period)"),
      line("Orders paid", c.orders), line("Waiting for photos", c.waiting_photos), line("Photos not sent yet", c.to_send),
      line("Photos sent", c.sent), line("Average days from paying to photos sent", c.average_days_to_send ?? ""),
      line("Prints to finish", c.prints_pending), line("Refunded", c.refunded),
      line("Event", "Kind", "Date", "Orders", "Sent", ...(m ? ["Income"] : [])),
      ...ev.by_event.map((x) => line(x.name, x.kind, x.date, x.orders, x.sent, ...(m ? [amount(x.income)] : []))), "");
  }
  if (m) {
    out.push(line("Money (counted on the day it was paid)"),
      line("Total photography income", amount(m.income)),
      line("Session fees taken", amount(m.fees.taken)), line("Session fees given back", amount(m.fees.given_back)),
      line("Session fees kept", amount(m.fees.net)),
      ...m.fees.by_method.map((x) => line(`Fees taken by ${x.method}`, amount(x.amount))),
      line("Fees still unpaid", m.unpaid.count, amount(m.unpaid.amount)), line("Fees waived", m.waived.count, amount(m.waived.amount)),
      line("Gallery orders", m.pixieset.count), line("Gallery gross sales", amount(m.pixieset.gross)),
      line("Gallery discounts", amount(m.pixieset.discounts)), line("Gallery refunds", amount(m.pixieset.refunds)),
      line("Gallery sales income", amount(m.pixieset.income)),
      line("Gallery sales tax (recorded only, not counted)", amount(m.pixieset.sales_tax)),
      line("Gallery lab and shipping costs", amount(m.pixieset.costs)), line("Gallery site and processing fees", amount(m.pixieset.fees)),
      line("Gallery net proceeds", amount(m.pixieset.net_proceeds)), line("Paid out by the gallery site", amount(m.pixieset.paid_out)),
      line("Awaiting payout", amount(m.pixieset.awaiting_payout)),
      ...(m.events ? [line("Event photos taken (before tax)", amount(m.events.taken)), line("Event photos given back", amount(m.events.given_back)),
        line("Event photos kept", amount(m.events.net)), line("Event photos sales tax collected (not income)", amount(m.events.sales_tax))] : []), "");
  }
  out.push(line("By session type"), line("Session type", "Sessions", "Photographed", "Cancelled", "No-shows", ...(m ? ["Session fees"] : [])),
    ...report.by_type.map((t) => line(t.name, t.sessions, t.photographed, t.canceled, t.no_show, ...(m ? [amount(t.fee_income)] : []))), "",
    line("By month"), line("Month", "Sessions", "Photographed", "Cancelled", "No-shows", ...(m ? ["Session fees", "Gallery sales income", "Event photos", "Total"] : [])),
    ...report.by_month.map((r) => line(r.month, r.sessions, r.photographed, r.canceled, r.no_show,
      ...(m ? [amount(r.fee_income), amount(r.pixieset_income), amount(r.event_income || 0), amount(r.income)] : []))));
  const check = report.to_check;
  if (check) {
    out.push("", line("Galleries delivered with no gallery order recorded"), line("Delivered", "Customer", "Pets", "Session date", "Gallery"),
      ...check.galleries_without_order.map((r) => line(r.delivered_on, r.client_name, r.pets, r.session_date, r.gallery_title)), "",
      line("Orders not tied to a customer"), line("Order date", "Order", "Name on the order", "Income"),
      ...check.unlinked_orders.map((o) => line(o.order_date, o.order_ref, o.customer_name, amount(o.income))));
  }
  return `${out.join("\n")}\n`;
}
