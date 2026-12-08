import { useCallback, useEffect, useState } from "react";
import { api, formatErr } from "../../lib/api";
import { shortDate } from "../../lib/bookingBlocks";
import { downloadCsv } from "../../lib/csvImport";
import { todayISO } from "../../lib/date";
import { monthLabel, reportCsv, reportRanges } from "../../lib/photoReport";
import { money } from "../../lib/photoStudio";
import AdminSection from "../admin/AdminSection";
import AdminStatCard from "../admin/AdminStatCard";
import PremiumButton from "../premium/PremiumButton";

/**
 * The studio's report for a period. Every number is the server's
 * (GET /admin/photography/report): this screen picks the dates, shows what
 * came back and can save it as a CSV file.
 *
 * Sessions are counted on the day they take place; money on the day it was
 * paid. The screen says so, because the two can differ (a fee paid in
 * November for a December session).
 *
 * The money parts and the "to check" lists are simply not sent to someone who
 * may not see photography money, so they are not drawn.
 */
const INPUT = "bg-[var(--sh-card-base)] border border-shBorder rounded-md px-3 py-2 text-shText text-[14px] min-h-[44px] focus:border-shPrimary outline-none";
const LABEL = "text-[12px] font-black uppercase tracking-widest text-shTextMuted";
const TH = "px-3 py-2 text-left text-[12px] font-black uppercase tracking-widest text-shTextMuted whitespace-nowrap";
const TD = "px-3 py-2.5 text-[14px] text-shText whitespace-nowrap";

function Rows({ rows, testid }) {
  return (
    <dl className="rounded-lg border border-shBorder divide-y divide-shBorder text-[15px]" data-testid={testid}>
      {rows.map(([label, value, hint]) => (
        <div key={label} className="flex justify-between gap-3 p-3">
          <dt className="text-shTextMuted min-w-0">{label}{hint ? <span className="block text-[12px] opacity-80">{hint}</span> : null}</dt>
          <dd className="text-shText font-bold text-right whitespace-nowrap">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Table({ head, rows, testid }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-shBorder" data-testid={testid}>
      <table className="w-full min-w-[520px]">
        <thead><tr>{head.map((h) => <th key={h} className={TH} scope="col">{h}</th>)}</tr></thead>
        <tbody>{rows.map((cells, i) => (
          <tr key={`${cells[0]}-${i}`} className="border-t border-shBorder">{cells.map((c, j) => <td key={`${head[j]}`} className={`${TD} ${j === 0 ? "font-bold" : ""}`}>{c}</td>)}</tr>
        ))}</tbody>
      </table>
    </div>
  );
}

export default function StudioReport({ refresh = 0, onOpen = () => {}, onGo = () => {} }) {
  const ranges = reportRanges(todayISO());
  const [range, setRange] = useState({ start: ranges[0].start, end: ranges[0].end });
  const [state, setState] = useState({ data: null, error: "", loading: true });

  const load = useCallback(() => {
    setState((s) => ({ ...s, loading: true }));
    return api.get("/admin/photography/report", { params: range })
      .then(({ data }) => setState({ data, error: "", loading: false }))
      .catch((e) => setState({ data: null, error: formatErr(e.response?.data?.detail) || "We couldn't load the report. Check the connection and try again.", loading: false }));
  }, [range]);
  useEffect(() => { load(); }, [load, refresh]);

  const r = state.data;
  const m = r?.money;
  const check = r?.to_check;
  const picked = ranges.find((x) => x.start === range.start && x.end === range.end)?.key || "";

  return (
    <div className="space-y-5" data-testid="photo-studio-report">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Period">
          {ranges.map((x) => (
            <button key={x.key} type="button" aria-pressed={picked === x.key} onClick={() => setRange({ start: x.start, end: x.end })} data-testid={`photo-report-range-${x.key}`}
                    className={`min-h-[44px] px-3 rounded-md border text-[13px] font-bold ${picked === x.key ? "border-shAccent bg-shAccent/10 text-shText" : "border-shBorder text-shTextMuted"}`}>{x.label}</button>
          ))}
        </div>
        <label className={LABEL}>From
          <input type="date" value={range.start} max={range.end} onChange={(e) => e.target.value && setRange((x) => ({ ...x, start: e.target.value }))} className={`${INPUT} block mt-1`} data-testid="photo-report-start" />
        </label>
        <label className={LABEL}>To
          <input type="date" value={range.end} min={range.start} onChange={(e) => e.target.value && setRange((x) => ({ ...x, end: e.target.value }))} className={`${INPUT} block mt-1`} data-testid="photo-report-end" />
        </label>
        {r && (
          <PremiumButton variant="secondary" type="button" data-testid="photo-report-csv"
                         onClick={() => downloadCsv(`photography-report-${r.start}-to-${r.end}.csv`, reportCsv(r))}>
            <i className="fas fa-download" /> Download CSV
          </PremiumButton>
        )}
      </div>

      {state.loading && !r && <p className="text-[14px] text-shTextMuted p-4"><i className="fas fa-spinner fa-spin mr-2" />Loading…</p>}
      {state.error && (
        <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 flex flex-wrap items-center gap-3" role="alert" data-testid="photo-report-error">
          <p className="text-[14px] text-red-200 flex-1 min-w-0">{state.error}</p>
          <PremiumButton variant="secondary" type="button" onClick={load}>Try again</PremiumButton>
        </div>
      )}

      {r && (
        <>
          <p className="text-[14px] text-shTextMuted" data-testid="photo-report-basis">
            Sessions are counted on the day they take place.{m ? " Money is counted on the day it was paid, so a fee paid ahead shows in the month it was paid." : ""}
          </p>

          <AdminSection title="Sessions" icon="fa-camera-retro" accent="cyan" testid="photo-report-sessions">
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
              <AdminStatCard icon="fa-calendar-check" value={r.sessions.booked} label="Booked" accent="cyan" testid="photo-report-booked" />
              <AdminStatCard icon="fa-camera" value={r.sessions.photographed} label="Photographed" accent="lime" testid="photo-report-photographed" />
              <AdminStatCard icon="fa-hourglass-half" value={r.sessions.upcoming} label="Still to come" accent="orange" testid="photo-report-upcoming" />
              <AdminStatCard icon="fa-ban" value={r.sessions.canceled} label="Cancelled" accent={r.sessions.canceled ? "amber" : "lime"} testid="photo-report-canceled" />
              <AdminStatCard icon="fa-user-slash" value={r.sessions.no_show} label="No-shows" accent={r.sessions.no_show ? "danger" : "lime"} testid="photo-report-no-show" />
            </div>
            {r.sessions.unmarked > 0 && (
              <p className="text-[14px] text-shOrange font-bold" data-testid="photo-report-unmarked">
                {r.sessions.unmarked} session{r.sessions.unmarked === 1 ? "'s day has" : "s' days have"} passed without being marked photographed, cancelled or a no-show.{" "}
                <button type="button" className="underline min-h-[44px]" onClick={() => onGo("sessions")}>Open Sessions</button>
              </p>
            )}
          </AdminSection>

          <AdminSection title="Galleries" icon="fa-images" accent="purple" testid="photo-report-galleries"
                        description="For the sessions photographed in this period.">
            <Rows testid="photo-report-gallery-rows" rows={[
              ["Delivered to the customer", r.galleries.delivered],
              ["On time", r.galleries.on_time], ["Late", r.galleries.late],
              ["Still waiting for a gallery", r.galleries.waiting, r.galleries.overdue ? `${r.galleries.overdue} past the due date` : ""],
              ["Average wait", r.galleries.average_days === null ? "—" : `${r.galleries.average_days} day${r.galleries.average_days === 1 ? "" : "s"}`, "From the session to the gallery reaching the customer."],
            ]} />
          </AdminSection>

          {m && (
            <AdminSection title="Money" icon="fa-dollar-sign" accent="lime" testid="photo-report-money">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <AdminStatCard icon="fa-sack-dollar" value={money(m.income)} label="Photography income" accent="lime" testid="photo-report-income" />
                <AdminStatCard icon="fa-camera-retro" value={money(m.fees.net)} label="Session fees" accent="orange" testid="photo-report-fee-income"
                               detail={`${m.fees.sessions_paid} session${m.fees.sessions_paid === 1 ? "" : "s"} paid`} />
                <AdminStatCard icon="fa-images" value={money(m.pixieset.income)} label="Gallery sales" accent="cyan" testid="photo-report-pixieset-income"
                               detail={`${m.pixieset.count} order${m.pixieset.count === 1 ? "" : "s"}`} onClick={() => onGo("sales")} />
              </div>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <h4 className={LABEL}>Session fees</h4>
                  <Rows testid="photo-report-fee-rows" rows={[
                    ["Taken", money(m.fees.taken)],
                    ...m.fees.by_method.map((x) => [`· ${x.method}`, money(x.amount)]),
                    ["Given back", money(m.fees.given_back), "Refunds for cancelled sessions."],
                    ["Kept", money(m.fees.net)],
                    ["Still unpaid", `${m.unpaid.count} · ${money(m.unpaid.amount)}`, "Sessions in this period whose fee nobody has paid."],
                    ["Waived", `${m.waived.count} · ${money(m.waived.amount)}`],
                  ]} />
                </div>
                <div className="space-y-2">
                  <h4 className={LABEL}>Gallery orders you recorded</h4>
                  <Rows testid="photo-report-pixieset-rows" rows={[
                    ["Gross sales", money(m.pixieset.gross)],
                    ["Discounts", money(m.pixieset.discounts)],
                    ["Refunded", money(m.pixieset.refunds)],
                    ["Counted as income", money(m.pixieset.income), m.pixieset.not_counted_count ? `${m.pixieset.not_counted_count} order${m.pixieset.not_counted_count === 1 ? "" : "s"} (${money(m.pixieset.income_not_counted)}) dated before ${m.pixieset_counted_from} not counted.` : ""],
                    ["Lab, shipping and fees", money(m.pixieset.costs + m.pixieset.fees)],
                    ["Net proceeds to you", money(m.pixieset.net_proceeds)],
                    ["Paid out by the gallery site", money(m.pixieset.paid_out)],
                    ["Awaiting payout", money(m.pixieset.awaiting_payout)],
                    ["Sales tax", money(m.pixieset.sales_tax), "Recorded for your records. Never added to your income or your tax tracker."],
                  ]} />
                </div>
              </div>
            </AdminSection>
          )}

          <AdminSection title="By session type" icon="fa-tags" accent="orange" testid="photo-report-types">
            {r.by_type.length === 0 ? <p className="text-[14px] text-shTextMuted">No sessions in this period.</p> : (
              <Table testid="photo-report-type-table"
                     head={["Session type", "Sessions", "Photographed", "Cancelled", "No-shows", ...(m ? ["Session fees"] : [])]}
                     rows={r.by_type.map((t) => [t.name, t.sessions, t.photographed, t.canceled, t.no_show, ...(m ? [money(t.fee_income)] : [])])} />
            )}
          </AdminSection>

          <AdminSection title="By month" icon="fa-calendar" accent="cyan" testid="photo-report-months">
            <Table testid="photo-report-month-table"
                   head={["Month", "Sessions", "Photographed", "Cancelled", "No-shows", ...(m ? ["Session fees", "Gallery sales", "Total"] : [])]}
                   rows={r.by_month.map((x) => [monthLabel(x.month), x.sessions, x.photographed, x.canceled, x.no_show,
                     ...(m ? [money(x.fee_income), money(x.pixieset_income), money(x.income)] : [])])} />
          </AdminSection>

          {check && (
            <AdminSection title="To check against your gallery site" icon="fa-magnifying-glass-dollar" accent="amber" testid="photo-report-check"
                          description="Your gallery site is not connected to this app yet, so orders only appear here once you record them. These are the places a sale may be missing.">
              <div className="space-y-2">
                <h4 className={LABEL}>Galleries delivered with no order recorded ({check.galleries_without_order_count} of {check.galleries_delivered})</h4>
                {check.galleries_without_order.length === 0
                  ? <p className="text-[14px] text-shTextMuted" data-testid="photo-report-check-none">Every gallery delivered in this period has an order recorded.</p>
                  : (
                    <ul className="rounded-lg border border-shBorder divide-y divide-shBorder" data-testid="photo-report-check-galleries">
                      {check.galleries_without_order.map((g) => (
                        <li key={g.gallery_id}>
                          <button type="button" disabled={!g.booking_id} onClick={() => onOpen(g.booking_id)} data-testid={`photo-report-check-gallery-${g.gallery_id}`}
                                  className="w-full text-left p-3 min-h-[44px] hover:bg-shSurfaceRaised flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                            <span className="text-[15px] font-bold text-shText min-w-0 break-words">{g.pets || "Session"}{g.client_name ? <span className="font-normal text-shTextMuted"> · {g.client_name}</span> : null}</span>
                            <span className="text-[13px] text-shTextMuted">Delivered {shortDate(g.delivered_on)}{g.published ? "" : " · no longer published"}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                {check.galleries_without_order_count > check.galleries_without_order.length && (
                  <p className="text-[13px] text-shTextMuted">Showing the first {check.galleries_without_order.length}. Pick a shorter period to see the rest.</p>
                )}
                <p className="text-[13px] text-shTextMuted">A customer may simply not have bought anything. If your gallery site shows an order, record it under Gallery Sales.</p>
              </div>
              {check.unlinked_orders_count > 0 && (
                <div className="space-y-2">
                  <h4 className={LABEL}>Orders not tied to a customer ({check.unlinked_orders_count})</h4>
                  <ul className="rounded-lg border border-shBorder divide-y divide-shBorder" data-testid="photo-report-check-orders">
                    {check.unlinked_orders.map((o) => (
                      <li key={o.id} className="p-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[14px]">
                        <span className="font-bold text-shText">Order {o.order_ref}{o.customer_name ? <span className="font-normal text-shTextMuted"> · {o.customer_name}</span> : null}</span>
                        <span className="text-shTextMuted">{shortDate(o.order_date)} · {money(o.income)}</span>
                      </li>
                    ))}
                  </ul>
                  <p className="text-[13px] text-shTextMuted">They still count as income. <button type="button" className="underline font-bold text-shText min-h-[44px]" onClick={() => onGo("sales")} data-testid="photo-report-open-sales">Open Gallery Sales</button></p>
                </div>
              )}
            </AdminSection>
          )}
        </>
      )}
    </div>
  );
}
