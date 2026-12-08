import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../lib/api";
import { addDaysISO, todayISO } from "../lib/date";
import { clientNames, feeBadge, gallerySiteName, money, petNames, statusTone, whenLabel } from "../lib/photoStudio";
import AdminPageHeader from "../components/admin/AdminPageHeader";
import AdminTabs from "../components/admin/AdminTabs";
import AdminStatCard from "../components/admin/AdminStatCard";
import AdminSection from "../components/admin/AdminSection";
import AdminTable from "../components/admin/AdminTable";
import AdminMobileCard from "../components/admin/AdminMobileCard";
import PremiumButton from "../components/premium/PremiumButton";
import StatusBadge from "../components/premium/StatusBadge";
import StudioClientGalleries from "../components/photography/StudioClientGalleries";
import StudioReport from "../components/photography/StudioReport";
import StudioSessionPage from "../components/photography/StudioSessionPage";
import { StudioSales, StudioSessionTypes, StudioSettings } from "../components/photography/StudioAdminPanels";

/**
 * The Photography Studio: one workspace for the photography side of the
 * business. Every number and status comes from the server
 * (backend/domains/photography); these screens only show them and send
 * what staff decide.
 *
 *   Overview     the day at a glance, and what is waiting
 *   Sessions     every session between two dates
 *   Production   photographed, gallery not delivered yet
 *   Galleries    a gallery for a customer with no session here (for those allowed)
 *   Reports      sessions, galleries and (for those allowed) money for a period
 *   Session Types / Gallery Sales / Settings   for those allowed
 *
 * Opening a session shows its own page (StudioSessionPage) over the list.
 */
const INPUT = "bg-[var(--sh-card-base)] border border-shBorder rounded-md px-3 py-2 text-shText text-[14px] min-h-[44px] focus:border-shPrimary outline-none";

function Badges({ session }) {
  const fee = feeBadge(session.fee_state);
  return (
    <span className="inline-flex flex-wrap gap-1.5 items-center">
      <StatusBadge tone={statusTone(session.status)}>{session.status_label}</StatusBadge>
      {fee.label && <StatusBadge tone={fee.tone}>{fee.label}</StatusBadge>}
      {session.overdue && <StatusBadge tone="error">Gallery overdue</StatusBadge>}
      {session.holding && <StatusBadge tone="warning">Client is paying</StatusBadge>}
    </span>
  );
}

/** A list of sessions: a table on a wide screen, cards on a phone. */
export function SessionList({ sessions, onOpen, emptyLabel = "No sessions here.", testid }) {
  return (
    <AdminTable
      testid={testid}
      emptyLabel={emptyLabel}
      rows={sessions.map((s) => ({ ...s, id: s.session_key }))}
      columns={[{ label: "When" }, { label: "Pets" }, { label: "Customer" }, { label: "Session" }, { label: "Status" }, { label: "Gallery due" }]}
      renderRow={(s) => (
        <tr key={s.session_key} onClick={() => onOpen(s.booking_id)} data-testid={`photo-session-row-${s.booking_id}`}
            className="border-t border-shBorder hover:bg-shSurfaceRaised cursor-pointer">
          <td className="px-3.5 py-3 whitespace-nowrap font-bold text-shText">{whenLabel(s)}</td>
          <td className="px-3.5 py-3 text-shText">{petNames(s)}</td>
          <td className="px-3.5 py-3 text-shTextMuted">{clientNames(s)}</td>
          <td className="px-3.5 py-3 text-shTextMuted">{s.service_name}</td>
          <td className="px-3.5 py-3"><Badges session={s} /></td>
          <td className="px-3.5 py-3 text-shTextMuted whitespace-nowrap">{s.deliver_by || ""}</td>
        </tr>
      )}
      renderMobileCard={(s) => (
        <button type="button" onClick={() => onOpen(s.booking_id)} className="w-full text-left" data-testid={`photo-session-card-${s.booking_id}`}>
          <AdminMobileCard title={petNames(s) || "Session"} subtitle={`${whenLabel(s)} · ${s.service_name}`} accent="orange"
                           badge={<StatusBadge tone={statusTone(s.status)}>{s.status_label}</StatusBadge>}
                           rows={[{ label: "Customer", value: clientNames(s) || "—" },
                             ...(feeBadge(s.fee_state).label ? [{ label: "Fee", value: `${feeBadge(s.fee_state).label.replace("Fee ", "")} · ${money(s.fee_price)}` }] : []),
                             ...(s.deliver_by ? [{ label: "Gallery due", value: `${s.deliver_by}${s.overdue ? " (overdue)" : ""}` }] : [])]} />
        </button>
      )}
    />
  );
}

function useLoad(path, deps) {
  const [state, setState] = useState({ data: null, error: "", loading: true });
  const load = useCallback(() => {
    setState((s) => ({ ...s, loading: true }));
    return api.get(path)
      .then(({ data }) => setState({ data, error: "", loading: false }))
      .catch((e) => setState({ data: null, error: formatErr(e.response?.data?.detail) || "We couldn't load this. Check the connection and try again.", loading: false }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { load(); }, [load]);
  return [state, load];
}

function Problem({ state, onRetry }) {
  if (state.loading && !state.data) return <p className="text-[14px] text-shTextMuted p-4"><i className="fas fa-spinner fa-spin mr-2" />Loading…</p>;
  if (!state.error) return null;
  return (
    <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 flex flex-wrap items-center gap-3" role="alert" data-testid="photo-studio-error">
      <p className="text-[14px] text-red-200 flex-1 min-w-0">{state.error}</p>
      <PremiumButton variant="secondary" type="button" onClick={onRetry}>Try again</PremiumButton>
    </div>
  );
}

function Overview({ can, refresh, onOpen, onGo, onNewSession, onOpenCalendar }) {
  const [state, load] = useLoad("/admin/photography/overview", [refresh]);
  const d = state.data;
  if (!d) return <Problem state={state} onRetry={load} />;
  const c = d.counts;
  return (
    <div className="space-y-5" data-testid="photo-studio-overview">
      <div className="flex flex-wrap gap-2">
        <PremiumButton variant="orange" type="button" onClick={onNewSession} data-testid="photo-studio-new-session"><i className="fas fa-plus" /> New session</PremiumButton>
        <PremiumButton variant="secondary" type="button" onClick={onOpenCalendar} data-testid="photo-studio-calendar"><i className="fas fa-calendar-days" /> Calendar</PremiumButton>
        {d.dashboard_url && (
          <PremiumButton variant="secondary" as="a" href={d.dashboard_url} target="_blank" rel="noreferrer" data-testid="photo-studio-pixieset">
            <i className="fas fa-arrow-up-right-from-square" /> Open {gallerySiteName(d.dashboard_url)}
          </PremiumButton>
        )}
        {can("photo_settings") && <PremiumButton variant="secondary" type="button" onClick={() => onGo("types")} data-testid="photo-studio-manage-types"><i className="fas fa-tags" /> Session types</PremiumButton>}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3" data-testid="photo-studio-tiles">
        <AdminStatCard icon="fa-sun" value={c.today} label="Today" accent="orange" onClick={() => onGo("sessions")} testid="photo-tile-today" />
        <AdminStatCard icon="fa-calendar-check" value={c.upcoming} label={`Next ${d.upcoming_days} days`} accent="cyan" onClick={() => onGo("sessions")} testid="photo-tile-upcoming" />
        <AdminStatCard icon="fa-wallet" value={c.unpaid_fees} label="Unpaid fees" accent="amber" testid="photo-tile-unpaid"
                       detail={d.unpaid_fees_total !== undefined ? `${money(d.unpaid_fees_total)} to collect` : undefined} onClick={() => onGo("sessions")} />
        <AdminStatCard icon="fa-wand-magic-sparkles" value={c.awaiting_editing} label="Awaiting editing" accent="purple" onClick={() => onGo("production")} testid="photo-tile-editing" />
        <AdminStatCard icon="fa-cloud-arrow-up" value={c.awaiting_gallery} label="Awaiting gallery" accent="purple" onClick={() => onGo("production")} testid="photo-tile-gallery" />
        <AdminStatCard icon="fa-triangle-exclamation" value={c.overdue_galleries} label="Overdue galleries" accent={c.overdue_galleries ? "danger" : "lime"} onClick={() => onGo("production")} testid="photo-tile-overdue" />
        <AdminStatCard icon="fa-circle-check" value={c.completed_this_month} label="Delivered this month" accent="lime" testid="photo-tile-completed" />
        {d.money && (
          <AdminStatCard icon="fa-dollar-sign" value={money(d.money.session_income + d.money.pixieset_income)} label="This month" accent="lime" testid="photo-tile-money"
                         detail={`Sessions ${money(d.money.session_income)} · Gallery sales ${money(d.money.pixieset_income)}`}
                         onClick={can("photo_finance") ? () => onGo("sales") : undefined} />
        )}
      </div>

      <AdminSection title="Today" icon="fa-sun" accent="orange" testid="photo-studio-today">
        <SessionList sessions={d.today_sessions} onOpen={onOpen} emptyLabel="No photography sessions today." testid="photo-studio-today-list" />
      </AdminSection>
      <AdminSection title="Coming up" icon="fa-calendar-check" accent="cyan" testid="photo-studio-upcoming">
        <SessionList sessions={d.upcoming_sessions} onOpen={onOpen} emptyLabel={`Nothing booked in the next ${d.upcoming_days} days.`} testid="photo-studio-upcoming-list" />
      </AdminSection>
    </div>
  );
}

const SHOW = [["on", "Booked"], ["unpaid", "Fee unpaid"], ["all", "Everything"]];

function Sessions({ refresh, onOpen }) {
  const [range, setRange] = useState({ start: addDaysISO(todayISO(), -7), end: addDaysISO(todayISO(), 30) });
  const [show, setShow] = useState("on");
  const [state, load] = useLoad(`/admin/photography/sessions?start=${range.start}&end=${range.end}`, [range.start, range.end, refresh]);
  const all = state.data?.sessions || [];
  const closed = (s) => ["canceled", "no_show"].includes(s.status);
  const rows = all.filter((s) => (show === "all" ? true : show === "unpaid" ? s.fee_state === "unpaid" && !closed(s) && !s.holding : !closed(s)));
  return (
    <div className="space-y-4" data-testid="photo-studio-sessions">
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-[12px] font-black uppercase tracking-widest text-shTextMuted">From
          <input type="date" value={range.start} max={range.end} onChange={(e) => e.target.value && setRange((r) => ({ ...r, start: e.target.value }))} className={`${INPUT} block mt-1`} data-testid="photo-sessions-start" />
        </label>
        <label className="text-[12px] font-black uppercase tracking-widest text-shTextMuted">To
          <input type="date" value={range.end} min={range.start} onChange={(e) => e.target.value && setRange((r) => ({ ...r, end: e.target.value }))} className={`${INPUT} block mt-1`} data-testid="photo-sessions-end" />
        </label>
        <div className="flex gap-1.5" role="group" aria-label="Which sessions to show">
          {SHOW.map(([key, label]) => (
            <button key={key} type="button" aria-pressed={show === key} onClick={() => setShow(key)} data-testid={`photo-sessions-show-${key}`}
                    className={`min-h-[44px] px-3 rounded-md border text-[13px] font-bold ${show === key ? "border-shAccent bg-shAccent/10 text-shText" : "border-shBorder text-shTextMuted"}`}>{label}</button>
          ))}
        </div>
      </div>
      <Problem state={state} onRetry={load} />
      {state.data && <SessionList sessions={rows} onOpen={onOpen} emptyLabel="No sessions between those dates." testid="photo-studio-sessions-list" />}
    </div>
  );
}

function Production({ refresh, onOpen }) {
  const [state, load] = useLoad("/admin/photography/sessions/production", [refresh]);
  const d = state.data;
  if (!d) return <Problem state={state} onRetry={load} />;
  return (
    <div className="space-y-5" data-testid="photo-studio-production">
      {d.overdue.length > 0 && (
        <AdminSection title={`Overdue galleries (${d.overdue.length})`} icon="fa-triangle-exclamation" accent="danger" testid="photo-production-overdue">
          <SessionList sessions={d.overdue} onOpen={onOpen} testid="photo-production-overdue-list" />
        </AdminSection>
      )}
      <AdminSection title={`Awaiting editing (${d.awaiting_editing.length})`} icon="fa-wand-magic-sparkles" accent="purple" testid="photo-production-editing"
                    description="Photographed. Edit the photos, then mark the session ready for its gallery.">
        <SessionList sessions={d.awaiting_editing} onOpen={onOpen} emptyLabel="Nothing is waiting to be edited." testid="photo-production-editing-list" />
      </AdminSection>
      <AdminSection title={`Awaiting gallery (${d.awaiting_gallery.length})`} icon="fa-cloud-arrow-up" accent="purple" testid="photo-production-gallery"
                    description="Edited. Make the gallery in ShootProof and deliver it to the customer.">
        <SessionList sessions={d.awaiting_gallery} onOpen={onOpen} emptyLabel="No galleries are waiting to be delivered." testid="photo-production-gallery-list" />
      </AdminSection>
    </div>
  );
}

export default function PhotographyStudio({ can = () => false, onNewSession = () => {}, onOpenCalendar = () => {} }) {
  const tabs = [
    { key: "overview", label: "Overview", icon: "fa-gauge", accent: "orange", testid: "photo-studio-tab-overview" },
    { key: "sessions", label: "Sessions", icon: "fa-camera-retro", accent: "cyan", testid: "photo-studio-tab-sessions" },
    { key: "production", label: "Production", icon: "fa-wand-magic-sparkles", accent: "purple", testid: "photo-studio-tab-production" },
    ...(can("photo_galleries") ? [{ key: "galleries", label: "Galleries", icon: "fa-images", accent: "orange", testid: "photo-studio-tab-galleries" }] : []),
    { key: "reports", label: "Reports", icon: "fa-chart-column", accent: "lime", testid: "photo-studio-tab-reports" },
    ...(can("photo_settings") ? [{ key: "types", label: "Session Types", icon: "fa-tags", accent: "orange", testid: "photo-studio-tab-types" }] : []),
    ...(can("photo_finance") ? [{ key: "sales", label: "Gallery Sales", icon: "fa-dollar-sign", accent: "lime", testid: "photo-studio-tab-sales" }] : []),
    ...(can("photo_settings") ? [{ key: "settings", label: "Settings", icon: "fa-sliders", accent: "cyan", testid: "photo-studio-tab-settings" }] : []),
  ];
  const [section, setSection] = useState("overview");
  const [openId, setOpenId] = useState(null);   // the booking whose session page is open
  const [refresh, setRefresh] = useState(0);    // bumped when a session changes, so every list re-reads
  const current = tabs.some((t) => t.key === section) ? section : "overview";

  // Back from ShootProof's sign-in (Settings → Connect ShootProof): the server sends the
  // browser here with how it went. Say so once, open Settings so the owner sees the
  // result, and take the note off the address.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get("shootproof");
    if (!outcome) return;
    if (outcome === "connected") toast.success("ShootProof connected.");
    else toast.error(params.get("why") || "ShootProof wasn't connected. Please try again.", { duration: 12000 });
    setSection("settings");
    window.history.replaceState({}, "", window.location.pathname);
  }, []);

  return (
    <div className="space-y-4" data-testid="photography-studio">
      <AdminPageHeader icon="fa-camera-retro" title="Photography Studio" testid="photography-studio-header"
                       description="Sessions, fees, editing and galleries in one place. Photos, proofing and product sales stay on ShootProof." />
      <AdminTabs items={tabs} value={current} onChange={setSection} testid="photo-studio-tabs" accent="orange" />
      <div data-testid={`photo-studio-section-${current}`}>
        {current === "overview" && <Overview can={can} refresh={refresh} onOpen={setOpenId} onGo={setSection} onNewSession={onNewSession} onOpenCalendar={onOpenCalendar} />}
        {current === "sessions" && <Sessions refresh={refresh} onOpen={setOpenId} />}
        {current === "production" && <Production refresh={refresh} onOpen={setOpenId} />}
        {current === "galleries" && <StudioClientGalleries />}
        {current === "reports" && <StudioReport refresh={refresh} onOpen={setOpenId} onGo={setSection} />}
        {current === "types" && <StudioSessionTypes />}
        {current === "sales" && <StudioSales />}
        {current === "settings" && <StudioSettings />}
      </div>
      {openId && <StudioSessionPage bookingId={openId} can={can} onClose={() => setOpenId(null)} onChanged={() => setRefresh((n) => n + 1)} />}
    </div>
  );
}
