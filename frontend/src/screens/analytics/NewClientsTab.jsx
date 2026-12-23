import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { StatTile, Card } from "./shared";

/**
 * Analytics → New Clients. Where new people came from, and whether they
 * went on to book and actually come in (backend domains/growth/report.py).
 * "Not asked" is everyone from before the question existed, or added by
 * staff: it shrinks as new people answer.
 */
const RANGES = [30, 90, 365];

export function pct(part, whole) {
  return whole ? `${Math.round((part / whole) * 100)}%` : "—";
}

function FunnelTable({ rows, testid, emptyText }) {
  if (!rows?.length) return <p className="text-shTextMuted text-[14px]">{emptyText}</p>;
  const max = Math.max(...rows.map((r) => r.new), 1);
  return (
    <div className="overflow-x-auto" data-testid={testid}>
      <table className="w-full text-[14px]">
        <thead>
          <tr className="text-left text-[11px] font-black uppercase tracking-widest text-shTextMuted">
            <th className="py-2 pr-3">Came from</th><th className="py-2 pr-3 text-right">New</th>
            <th className="py-2 pr-3 text-right">Booked</th><th className="py-2 pr-3 text-right">Came in</th>
            <th className="py-2 w-1/3"></th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key || r.name} className="border-t border-shBorder/40" data-testid={`${testid}-${r.key || r.name}`}>
              <td className="py-2 pr-3 text-shText font-bold">{r.label || r.name}</td>
              <td className="py-2 pr-3 text-right font-black text-shText">{r.new}</td>
              <td className="py-2 pr-3 text-right text-shText">{r.booked} <span className="text-shTextMuted text-[12px]">{pct(r.booked, r.new)}</span></td>
              <td className="py-2 pr-3 text-right text-shText">{r.visited} <span className="text-shTextMuted text-[12px]">{pct(r.visited, r.new)}</span></td>
              <td className="py-2"><div className="h-2 rounded bg-shPrimary/70" style={{ width: `${(r.new / max) * 100}%` }} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CountList({ items, testid }) {
  if (!items?.length) return <p className="text-shTextMuted text-[14px]">Nothing yet.</p>;
  return (
    <ul className="space-y-1.5" data-testid={testid}>
      {items.map((i) => (
        <li key={i.key} className="flex justify-between text-[14px] border-b border-shBorder/30 pb-1.5">
          <span className="text-shText">{i.label}</span><span className="font-black text-shText">{i.count}</span>
        </li>
      ))}
    </ul>
  );
}

export default function NewClientsTab() {
  const [days, setDays] = useState(90);
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    setData(null); setErr("");
    api.get("/analytics/new-clients", { params: { days } })
      .then((r) => { if (alive) setData(r.data); })
      .catch(() => { if (alive) setErr("Couldn't load the New Clients report."); });
    return () => { alive = false; };
  }, [days]);

  return (
    <div className="space-y-5" data-testid="new-clients-tab">
      <div className="flex flex-wrap gap-2" data-testid="new-clients-range">
        {RANGES.map((d) => (
          <button key={d} type="button" onClick={() => setDays(d)} aria-pressed={days === d}
                  className={`min-h-[40px] px-3 rounded-xl text-[12px] font-black uppercase tracking-widest ${days === d ? "bg-shPrimary text-bgHeader" : "bg-shSurfaceRaised text-shTextMuted"}`}>
            Last {d} days
          </button>
        ))}
      </div>
      {err && <p className="text-red-300 font-black">{err}</p>}
      {!data && !err && <div className="bg-[#10151f] border border-shBorder rounded-xl p-8 text-center text-shTextMuted">Loading new clients…</div>}
      {data && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4" data-testid="new-clients-stats">
            <StatTile label="New clients" value={data.totals.new.toLocaleString()} sub={`last ${data.days} days`} />
            <StatTile label="Booked a visit" value={data.totals.booked.toLocaleString()} valueColor="text-shSecondary" sub={pct(data.totals.booked, data.totals.new)} />
            <StatTile label="Came in" value={data.totals.visited.toLocaleString()} valueColor="text-shPrimary" sub={pct(data.totals.visited, data.totals.new)} />
            <StatTile label="Inquiries" value={data.inquiries.total.toLocaleString()} sub={`${data.inquiries.booked} booked`} />
          </div>
          <Card title="Where new clients came from" testid="new-clients-channels">
            <FunnelTable rows={data.channels} testid="new-clients-channel" emptyText="No new clients in this window." />
            <p className="text-[12px] text-shTextMuted mt-3">
              A Meet &amp; Greet doesn't count as booked. "Came in" means a finished visit.
              "Not asked" is people from before the question was added, or added by staff.
            </p>
          </Card>
          {data.website && (
            <Card title={`Through the website (${data.website.new} new · ${data.website.booked} booked · ${data.website.inquiries} inquiries)`} testid="new-clients-website">
              <FunnelTable rows={data.website.pages} testid="new-clients-website-page" emptyText="No new clients from the website in this window." />
              <p className="text-[12px] text-shTextMuted mt-3">
                New clients whose first request came through sithappensohiodogtraining.com, by the page they started on,
                whatever they said about how they found us.
              </p>
            </Card>
          )}
          {data.partners.length > 0 && (
            <Card title="Partner codes" testid="new-clients-partners">
              <FunnelTable rows={data.partners} testid="new-clients-partner" emptyText="" />
            </Card>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <Card title="How inquiries heard about us" testid="new-clients-inquiries">
              <CountList items={data.inquiries.by_channel} testid="new-clients-inquiry-list" />
            </Card>
            <Card title={`Event guests (${data.events.guests})`} testid="new-clients-events">
              <CountList items={data.events.by_heard_from} testid="new-clients-event-list" />
            </Card>
          </div>
        </>
      )}
    </div>
  );
}
