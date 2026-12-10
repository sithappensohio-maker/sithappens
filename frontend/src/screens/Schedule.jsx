import { useEffect, useMemo, useRef, useState } from "react";
import FullCalendar from "@fullcalendar/react";
import dayGridPlugin from "@fullcalendar/daygrid";
import listPlugin from "@fullcalendar/list";
import interactionPlugin from "@fullcalendar/interaction";
import { api, formatErr } from "../lib/api";
import PageHero from "../components/PageHero";
import { useLiveRefresh } from "../lib/useLiveRefresh";
import BookingDetailModal from "../components/BookingDetailModal";
import AdminBookingModal from "../components/AdminBookingModal";
import EntitySearchPicker from "../components/EntitySearchPicker";
import { DayNotes, NOTE_KINDS, RemindersModal, noteEvents } from "../components/CalendarNotes";

// Sprint 110ff — toISOString() reads the date in UTC, so dragging a
// booking to a new day could silently save it to the previous (or next)
// day depending on the device's clock/timezone. Use local date parts
// instead, matching the todayISO() pattern used elsewhere in the app.
function isoOnly(d) { return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; }

// The last calendar day an event covers. All-day ends are exclusive dates;
// a timed event (a lesson, groom or photo session) is on its start day only —
// "end minus a day" put those the day BEFORE they start.
function lastDayOf(e) {
  const start = String(e?.start || "").slice(0, 10);
  const end = String(e?.end || "");
  if (!end || e?.allDay === false || String(e?.start || "").includes("T")) return start;
  const d = new Date(`${end.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return start;
  d.setUTCDate(d.getUTCDate() - 1);
  const last = d.toISOString().slice(0, 10);
  return last < start ? start : last;
}
function isMobile() {
  // Sprint 110di-43 — widened to (max-width: 1023px) so iPad portrait,
  // landscape phones, and small tablets all get the mobile-friendly list
  // view instead of the cramped month grid.
  return typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches;
}

// Sprint 110di-45 — Mobile month-view event renderer. Compresses each booking
// into a single brand-colored dot inside its day cell. The dot color matches
// the service type (daycare green, boarding blue, grooming amber, training
// purple, photography pink). The event title is used as the dot's title=
// attribute so long-press / hover gives a hint of which booking it is. The
// user opens detail by clicking the dot OR the day cell (existing behavior).
// A dog that is checked in (here now) — the same yellow the server gives its card.
export const CHECKED_IN_COLOR = "#facc15";
function dotColorFor(eventLike) {
  const note = eventLike?.extendedProps?.note;   // a closed day, event, Photo Special, bill, pay day or reminder
  if (note) return (NOTE_KINDS[note.kind] || NOTE_KINDS.reminder).color;
  const t = (eventLike?.service_type || eventLike?.extendedProps?.service_type || "").toLowerCase();
  if (t === "daycare") return "#8cc63f";       // shPrimary
  if (t === "boarding") return "#00a9e0";      // shSecondary
  if (t === "grooming") return "#f59e0b";      // amber-500
  if (t === "training") return "#a78bfa";      // purple-400
  if (t === "photography") return "#f472b6";   // pink-400
  return "#94a3b8";                            // slate-400 fallback
}
function renderMobileDot(arg) {
  const c = dotColorFor(arg.event);
  // Here now: the service dot with a yellow ring (a solid yellow dot is a bill).
  const ring = arg.event.extendedProps?.checked_in ? `;box-shadow:0 0 0 2px ${CHECKED_IN_COLOR}` : "";
  // Inline-style dot — render outside React's normal JSX path so FullCalendar
  // handles measurement properly. domNodes pattern is documented and safe.
  return {
    html: `<span class="fc-mobile-dot" style="background:${c}${ring}" aria-label="${(arg.event.title || "").replace(/"/g, "&quot;")}"></span>`,
  };
}

// Add-ons on a calendar card. One dog: its add-ons. A family card: one line
// per dog that has any ("Zoey: Nail Trim"), so it is clear whose they are.
export function addonLines(members) {
  const withAddons = (members || []).filter((m) => (m.addon_names || []).length > 0);
  if ((members || []).length <= 1) return withAddons.map((m) => m.addon_names.join(", "));
  return withAddons.map((m) => `${m.dog_name || "Dog"}: ${m.addon_names.join(", ")}`);
}

// Desktop month cards and the list view: the usual time + title, then a
// line under it for each dog's add-ons.
function renderEventCard(arg) {
  const lines = arg.event.extendedProps?.addon_lines || [];
  const showTime = arg.timeText && !String(arg.view?.type || "").startsWith("list");
  return (
    <div className="sh-cal-event" title={[arg.event.title, ...lines.map((l) => `+ ${l}`)].join("\n")}>
      <div className="sh-cal-event-main">
        {showTime && <span className="fc-event-time">{arg.timeText}</span>}
        {arg.event.extendedProps?.checked_in && <i className="fas fa-check mr-1" aria-label="Checked in" data-testid={`schedule-event-here-${arg.event.id}`}/>}
        <span className="fc-event-title">{arg.event.title}</span>
      </div>
      {lines.map((l) => (
        <div key={l} className="sh-cal-addon" data-testid={`schedule-event-addons-${arg.event.id}`}>
          <i className="fas fa-plus-circle"/>{l}
        </div>
      ))}
    </div>
  );
}

/** Cute service color chips, kept in sync with the calendar palette. */
const SVC_META = {
  daycare: { color: "bg-shPrimary/25 text-shPrimary border-shPrimary/50", label: "Daycare" },
  boarding: { color: "bg-shSecondary/25 text-shSecondary border-shSecondary/50", label: "Boarding" },
  training: { color: "bg-purple-500/25 text-purple-300 border-purple-500/50", label: "Training" },
  grooming: { color: "bg-pink-500/25 text-pink-300 border-pink-500/50", label: "Grooming" },
  photography: { color: "bg-amber-500/25 text-amber-300 border-amber-500/50", label: "Photography" },
};

function pretty(iso) {
  try {
    return new Date(iso + "T00:00:00").toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  } catch { return iso; }
}

export default function Schedule() {
  const [events, setEvents] = useState([]);
  // Sprint 110di-50 — Collapse grouped bookings (same group_id, same date,
  // same service) into ONE event on the calendar. Each dog still has its own
  // backing booking row so kennel / vaccines / per-dog details keep working;
  // the calendar just shows ONE colored card per family booking now.
  const groupedEvents = useMemo(() => {
    const groups = {};
    const singles = [];
    const withAddons = (ev, members) => ({
      ...ev, extendedProps: { ...ev.extendedProps, addon_lines: addonLines(members.map((m) => m.extendedProps || {})) },
    });
    (events || []).forEach((ev) => {
      const gid = ev?.extendedProps?.group_id;
      if (!gid) { singles.push(withAddons(ev, [ev])); return; }
      // Bucket by group_id + start date so simultaneous groups on different
      // days stay separate (boarding spans multiple days but each event still
      // has the same start anchor).
      const key = `${gid}|${ev.start || ""}`;
      if (!groups[key]) groups[key] = [];
      groups[key].push(ev);
    });
    const merged = Object.values(groups).map((arr) => {
      if (arr.length === 1) return withAddons(arr[0], arr);
      // Sort by dog_name so the title is deterministic
      arr.sort((a, b) => (a.extendedProps?.dog_name || "").localeCompare(b.extendedProps?.dog_name || ""));
      const names = arr.map((e) => e.extendedProps?.dog_name || "").filter(Boolean);
      const svcType = arr[0].extendedProps?.service_type || "";
      const svcLabel = arr[0].extendedProps?.grooming_type
        ? `${svcType} · ${arr[0].extendedProps.grooming_type === "bath" ? "bath" : "nail trim"}`
        : svcType;
      // Title shows the family at a glance, e.g. "Rex + Daisy (boarding)".
      // Cap to first 3 names + "+N more" so very large groups stay readable.
      const head = names.slice(0, 3).join(" + ");
      const tail = names.length > 3 ? ` +${names.length - 3} more` : "";
      const title = `${head}${tail} (${svcLabel})`;
      // Dogs whose pickups differ can't be stretched as one card.
      const sameEnd = arr.every((e) => (e.end || "") === (arr[0].end || ""));
      // Any dog of the family here now: the card shows as here (yellow + ✓).
      const here = arr.find((e) => e.extendedProps?.checked_in);
      return {
        ...arr[0],
        ...(here ? { backgroundColor: here.backgroundColor, borderColor: here.borderColor, textColor: here.textColor } : {}),
        ...(sameEnd ? {} : { durationEditable: false }),
        title,
        extendedProps: {
          ...arr[0].extendedProps,
          checked_in: !!here,
          // Pass the full child list so onClick / day-roster can find every
          // member of the group.
          group_members: arr.map((e) => ({ id: e.id, dog_name: e.extendedProps?.dog_name })),
          group_count: arr.length,
          addon_lines: addonLines(arr.map((e) => e.extendedProps || {})),
        },
      };
    });
    return [...singles, ...merged];
  }, [events]);
  // Closed days, bills, pay days and reminders for the visible days. Kept apart
  // from `events` so nothing that counts or opens bookings ever sees them.
  const [notes, setNotes] = useState([]);
  const [reminders, setReminders] = useState(null);   // null | {} | { date } | { reminderId }
  const calendarEvents = useMemo(() => [...noteEvents(notes), ...groupedEvents], [notes, groupedEvents]);
  const closedDays = useMemo(() => new Set(notes.filter((n) => n.kind === "closed").map((n) => n.date)), [notes]);
  const [msg, setMsg] = useState("");
  const [mobile, setMobile] = useState(isMobile());
  // Selected date → opens a Day Roster modal listing every booking that day
  // and a "New appointment" CTA. This is the headline reason for the click.
  const [dayOpen, setDayOpen] = useState(null);
  // New-booking flow — basic admin form (more options live on the Bookings
  // screen for advanced needs).
  const [newBooking, setNewBooking] = useState(null); // {date} or null
  const [bookErr, setBookErr] = useState("");
  const [bookSaving, setBookSaving] = useState(false);
  const [dogs, setDogs] = useState([]);
  // Add-ons eligible for the quick-add service (nail trim, bath, …).
  const [quickAddons, setQuickAddons] = useState([]);
  // Map of client_id → { credits, training_credits, boarding_credits } so the
  // day roster can show a "credits available" chip next to each dog.
  const [clientBalById, setClientBalById] = useState({});
  // Sprint 110di-45 — Mobile view preference. User can toggle between the
  // month-grid (default — at-a-glance overview with colored dots per booking)
  // and the agenda list. Persisted to localStorage so the choice sticks.
  const [mobileView, setMobileView] = useState(() => {
    try { return localStorage.getItem("sh_schedule_mobile_view") || "month"; }
    catch { return "month"; }
  });
  const setMobileViewPersist = (v) => {
    setMobileView(v);
    try { localStorage.setItem("sh_schedule_mobile_view", v); } catch { /* ignore */ }
    // Also flip the FullCalendar view if the API is reachable.
    const api = calRef.current?.getApi?.();
    if (api) api.changeView(v === "list" ? "listMonth" : "dayGridMonth");
  };
  const calRef = useRef(null);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 1023px)");
    const handler = (e) => setMobile(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  // The calendar asks for the VISIBLE window (FullCalendar datesSet) and the
  // backend reads hot + archived bookings for it, so paging back past the
  // 90-day archive cutoff still shows completed history. The last window is
  // kept so refreshes after edits re-fetch the same range.
  const rangeRef = useRef(null);
  const load = async (range) => {
    if (range && range.start) rangeRef.current = range;
    const r = rangeRef.current;
    const params = r ? { start: r.start, end: r.end } : {};
    try { const { data } = await api.get("/events", { params }); setEvents(data); } catch (e) { console.warn("events load failed", e); }
    try {
      const { data } = await api.get("/admin/calendar/notes", { params });
      setNotes(Array.isArray(data?.items) ? data.items : []);
    } catch (e) { console.warn("calendar notes load failed", e); }
  };
  const onDatesSet = (info) => {
    const start = (info.startStr || "").slice(0, 10);
    const end = (info.endStr || "").slice(0, 10);
    if (!start || !end) return;
    const prev = rangeRef.current;
    if (prev && prev.start === start && prev.end === end) return;
    load({ start, end });
  };
  const loadDogs = async () => {
    try { const { data } = await api.get("/dogs"); setDogs(data); } catch (e) { console.warn("dogs load failed", e); }
  };
  const loadClients = async () => {
    try {
      const { data } = await api.get("/clients/balances");
      const map = {};
      (data || []).forEach(c => {
        map[c.id] = {
          credits: c.credits || 0,
          training_credits: c.training_credits || 0,
          boarding_credits: c.boarding_credits || 0,
        };
      });
      setClientBalById(map);
    } catch (e) { console.warn("clients load failed", e); }
  };
  useEffect(() => { load(); loadDogs(); loadClients(); }, []);
  // Sprint 110ao — replaced bespoke focus-refresh with the shared
  // useLiveRefresh hook (30s polling + focus refresh + edit-lock aware).
  useLiveRefresh(load, { intervalMs: 30_000 });

  // Moving a card changes its date only: the server keeps a stay's length
  // and gives a day visit no end date. Only stretching a boarding stay sends
  // a pickup date. A family card moves every dog on it, not just the first.
  const reschedule = async (info, withEnd) => {
    const ext = info.event.extendedProps || {};
    const newStart = isoOnly(info.event.start);
    const payload = { date: newStart };
    if (withEnd && ext.spans_days && info.event.end) {
      const last = new Date(info.event.end);
      last.setDate(last.getDate() - 1); // a calendar day: 24h is off by one on the spring-forward Sunday
      payload.end_date = isoOnly(last);
    }
    const members = (ext.group_members || []).map((m) => m.id).filter(Boolean);
    const ids = members.length ? members : [info.event.id];
    const failed = [];
    for (const id of ids) {
      try { await api.put(`/bookings/${id}/reschedule`, payload); }
      catch (e) { failed.push(formatErr(e.response?.data?.detail) || "Reschedule failed"); }
    }
    if (failed.length === ids.length) {
      info.revert();
      setMsg(failed[0]);
    } else {
      setMsg(failed.length ? `Moved ${ids.length - failed.length} of ${ids.length} dogs. ${failed[0]}` : `Rescheduled to ${newStart}`);
      load();
    }
    setTimeout(()=>setMsg(""), failed.length ? 4000 : 2500);
  };
  const onDrop = (info) => reschedule(info, false);
  const onResize = (info) => reschedule(info, true);

  // Day-cell click handler. FullCalendar gives us a Date — we want ISO.
  const onDateClick = (info) => {
    setDayOpen(info.dateStr); // e.g. "2026-05-25"
  };

  // Bookings that fall on the selected day — boarding spans need range-check.
  const [detailId, setDetailId] = useState(null); // booking-detail modal target
  const [editing, setEditing] = useState(null);   // full booking row → edit form
  const dayBookings = useMemo(() => {
    if (!dayOpen) return [];
    const rows = events.filter((e) => {
      const start = (e.start || "").slice(0, 10);
      return dayOpen >= start && dayOpen <= lastDayOf(e);
    });
    // Order: timed first (training/grooming), then all-day.
    return rows.sort((a, b) => {
      const at = a.extendedProps?.time || "";
      const bt = b.extendedProps?.time || "";
      if (at && bt) return at.localeCompare(bt);
      if (at) return -1;
      if (bt) return 1;
      return (a.title || "").localeCompare(b.title || "");
    });
  }, [events, dayOpen]);
  const dayNotes = useMemo(() => (dayOpen ? notes.filter((n) => n.date === dayOpen) : []), [notes, dayOpen]);

  const startNewBooking = () => {
    setBookErr("");
    setNewBooking({
      date: dayOpen,
      dog_id: dogs[0]?.id || "",
      service_type: "daycare",
      end_date: dayOpen,
      time: "",
      grooming_type: "bath",
      notes: "",
      addon_service_ids: [],
      // Extra dogs from the same household: [{ dog_id, addon_service_ids }].
      extra_dogs: [],
    });
  };

  const quickService = newBooking?.service_type;
  useEffect(() => {
    if (!quickService) return;
    let cancelled = false;
    (async () => {
      try {
        const { data } = await api.get("/services/addons", { params: { for: quickService } });
        if (!cancelled) setQuickAddons(Array.isArray(data) ? data : []);
      } catch {
        if (!cancelled) setQuickAddons([]);
      }
    })();
    return () => { cancelled = true; };
  }, [quickService]);

  // Other dogs owned by the primary dog's client — these can ride along on
  // the same appointment as a group booking (same as the client portal).
  const householdDogs = useMemo(() => {
    const primary = dogs.find(d => d.id === newBooking?.dog_id);
    if (!primary?.owner_id) return [];
    return dogs.filter(d => d.owner_id === primary.owner_id);
  }, [dogs, newBooking?.dog_id]);

  // EntitySearchPicker item list + photo map for the quick-add dog picker(s).
  // GET /dogs (unlike the lighter /dogs/options AdminBookingModal's Quick
  // Check-in uses) already projects out only the gallery `photos` array, not
  // the single avatar `photo` field — so every dog already on hand here
  // carries its real photo and no lazy per-dog-id backfill is needed.
  const dogPickerItems = useMemo(() => dogs.map(d => ({
    id: d.id,
    primaryLabel: d.name,
    secondaryLabel: d.breed || "—",
    searchText: `${d.name || ""} ${d.breed || ""}`,
  })), [dogs]);
  const dogPhotos = useMemo(() => Object.fromEntries(dogs.map(d => [d.id, d.photo || ""])), [dogs]);

  const setPrimaryDog = (dogId) => {
    // A different dog may mean a different household — start extras over.
    setNewBooking({ ...newBooking, dog_id: dogId, extra_dogs: [] });
  };
  const addExtraDog = () => {
    const used = new Set([newBooking.dog_id, ...newBooking.extra_dogs.map(e => e.dog_id)]);
    const next = householdDogs.find(d => !used.has(d.id));
    if (!next) return;
    setNewBooking({ ...newBooking, extra_dogs: [...newBooking.extra_dogs, { dog_id: next.id, addon_service_ids: [] }] });
  };
  const updateExtraDog = (idx, patch) =>
    setNewBooking({ ...newBooking, extra_dogs: newBooking.extra_dogs.map((e, i) => i === idx ? { ...e, ...patch } : e) });
  const removeExtraDog = (idx) =>
    setNewBooking({ ...newBooking, extra_dogs: newBooking.extra_dogs.filter((_, i) => i !== idx) });
  const toggleIn = (list, id) => (list || []).includes(id) ? list.filter(x => x !== id) : [...(list || []), id];

  const saveBooking = async () => {
    setBookErr(""); setBookSaving(true);
    try {
      const { extra_dogs, ...payload } = newBooking;
      // Only boarding uses end_date; everything else is a single day.
      if (payload.service_type !== "boarding") delete payload.end_date;
      // Only grooming uses grooming_type.
      if (payload.service_type !== "grooming") delete payload.grooming_type;
      // Only training/grooming use time.
      if (!["training", "grooming"].includes(payload.service_type)) delete payload.time;
      // Drop add-ons picked for a service that no longer offers them.
      const eligible = new Set(quickAddons.map(a => a.id));
      const keepEligible = (ids) => (ids || []).filter(id => eligible.has(id));
      payload.addon_service_ids = keepEligible(payload.addon_service_ids);
      if (extra_dogs.length > 0) {
        // Group booking: one row per dog sharing a group_id; the server
        // rolls the whole group back if any dog fails validation.
        const { dog_id, addon_service_ids, ...shared } = payload;
        await api.post("/bookings/group", {
          ...shared,
          dogs: [
            { dog_id, addon_service_ids, notes: payload.notes || "" },
            ...extra_dogs.map(e => ({ dog_id: e.dog_id, addon_service_ids: keepEligible(e.addon_service_ids), notes: "" })),
          ],
        });
      } else {
        await api.post("/bookings", payload);
      }
      setNewBooking(null);
      await load();
    } catch (e) {
      setBookErr(formatErr(e.response?.data?.detail) || "Save failed");
    } finally {
      setBookSaving(false);
    }
  };

  return (
    <div className={`flex flex-col ${mobile ? "gap-3" : "gap-4"} animate-slide-in sh-schedule-workspace`} data-testid="schedule-calendar">
      <PageHero
        eyebrow={{ icon: "fa-mouse-pointer", text: "Schedule · drag to reschedule", color: "text-shSecondary" }}
        title="The Calendar."
        highlight="Every pup. Every day."
        subtitle="Drag any event to reschedule. Click a day to see the full roster."
        right={msg ? (<span className="bg-shPrimary/15 text-shPrimary border border-shPrimary/30 text-[12px] font-black uppercase tracking-widest px-3 py-2 rounded">{msg}</span>) : null}
        compact={mobile}
        testid="schedule-hero"
      />
      {/* The workspace wrapper is auto-height, so a height:100% chain can no
          longer resolve here — the calendar sizes itself (height="auto") and
          the page scrolls instead. */}
      <div className="bg-[var(--sh-card-base)] p-2 sm:p-4 rounded-xl border border-shBorder"
           data-testid="schedule-grid-wrap">
        {/* Sprint 110di-45 — Mobile view toggle. Defaults to MONTH (grid with
            colored dots per booking, color-coded by service). User can flip to
            LIST for the agenda view; choice persists across reloads via
            localStorage. Desktop unchanged. */}
        {mobile && (
          <div className="flex items-center justify-center gap-1 mb-2" data-testid="schedule-mobile-view-toggle">
            <button onClick={()=>setMobileViewPersist("month")}
                    data-testid="schedule-view-month"
                    className={`px-3 py-1.5 rounded-l-lg text-[11px] font-black uppercase tracking-widest border transition ${mobileView==="month" ? "bg-shPrimary text-bgHeader border-shPrimary" : "bg-[var(--sh-card-base)] text-shTextMuted border-shBorder hover:border-shPrimary/40 hover:text-shPrimary"}`}>
              <i className="fas fa-th mr-1"/>Month
            </button>
            <button onClick={()=>setMobileViewPersist("list")}
                    data-testid="schedule-view-list"
                    className={`px-3 py-1.5 rounded-r-lg text-[11px] font-black uppercase tracking-widest border transition -ml-px ${mobileView==="list" ? "bg-shPrimary text-bgHeader border-shPrimary" : "bg-[var(--sh-card-base)] text-shTextMuted border-shBorder hover:border-shPrimary/40 hover:text-shPrimary"}`}>
              <i className="fas fa-list-ul mr-1"/>List
            </button>
          </div>
        )}
        <div className="flex justify-end mb-2">
          <button onClick={() => setReminders({})} data-testid="schedule-reminders-btn"
                  className="px-3 py-1.5 rounded-lg text-[11px] font-black uppercase tracking-widest border bg-[var(--sh-card-base)] text-shTextMuted border-shBorder hover:border-shSecondary/60 hover:text-shSecondary transition">
            <i className="fas fa-bell mr-1"/>Reminders
          </button>
        </div>
        <div>
          <div>
            <FullCalendar
              ref={calRef}
              datesSet={onDatesSet}
              plugins={[dayGridPlugin, listPlugin, interactionPlugin]}
              initialView={mobile ? (mobileView === "list" ? "listMonth" : "dayGridMonth") : "dayGridMonth"}
              height="auto"
              events={calendarEvents}
              dayCellClassNames={(arg) => (closedDays.has(isoOnly(arg.date)) ? ["sh-cal-closed"] : [])}
              editable={!mobile}
              eventStartEditable={!mobile}
              eventDurationEditable={!mobile}
              eventDrop={onDrop}
              eventResize={onResize}
              dateClick={onDateClick}
              eventClick={(info) => {
                info.jsEvent?.preventDefault();
                const note = info.event.extendedProps?.note;
                if (note) setDayOpen(note.date);   // not a booking: show the day it is on
                else setDetailId(info.event.id);
              }}
              displayEventTime={!(mobile && mobileView === "month")}
              eventTimeFormat={{ hour: "numeric", minute: "2-digit", meridiem: "short" }}
              eventDisplay="block"
              dayMaxEvents={mobile && mobileView === "month" ? 5 : false}
              moreLinkClassNames="fc-more-link-mobile"
              moreLinkText={(n)=>`+${n}`}
              eventContent={(mobile && mobileView === "month") ? renderMobileDot : renderEventCard}
              noEventsContent={mobile && mobileView === "list" ? "No bookings in this month — tap › to look ahead." : undefined}
              headerToolbar={mobile
                ? { left: "prev,next", center: "title", right: "today" }
                : { left: "prev,next today", center: "title", right: "" }}
              buttonText={mobile ? { today: "Today" } : undefined}
              titleFormat={mobile ? { month: "short", year: "2-digit" } : undefined}
            />
          </div>
        </div>
        {mobile && mobileView === "month" && (
          <p className="text-[11px] text-shTextMuted mt-2 px-2 italic" data-testid="schedule-mobile-hint">
            <i className="fas fa-circle text-shPrimary mr-1 text-[8px] align-middle"/>Daycare
            <i className="fas fa-circle text-shSecondary ml-2 mr-1 text-[8px] align-middle"/>Boarding
            <i className="fas fa-circle text-amber-500 ml-2 mr-1 text-[8px] align-middle"/>Grooming
            <i className="fas fa-circle text-purple-400 ml-2 mr-1 text-[8px] align-middle"/>Training
            <i className="fas fa-circle text-pink-400 ml-2 mr-1 text-[8px] align-middle"/>Photo
            <span className="block mt-1">
              <i className="far fa-circle text-yellow-400 mr-1 text-[8px] align-middle"/>Ring = checked in
              <i className="fas fa-circle text-red-400 ml-2 mr-1 text-[8px] align-middle"/>Closed
              <i className="fas fa-circle text-yellow-400 ml-2 mr-1 text-[8px] align-middle"/>Bill
              <i className="fas fa-circle text-emerald-400 ml-2 mr-1 text-[8px] align-middle"/>Pay day
              <i className="fas fa-circle text-slate-50 ml-2 mr-1 text-[8px] align-middle"/>Reminder
            </span>
            <span className="block mt-1">Tap any day to see the full roster.</span>
          </p>
        )}
        {mobile && mobileView === "list" && (
          <p className="text-[11px] text-shTextMuted mt-2 px-2 italic" data-testid="schedule-mobile-hint">
            <i className="fas fa-list-ul mr-1"/>Tap any booking to open it · use prev / next arrows to jump months
          </p>
        )}
      </div>

      {detailId && (
        <BookingDetailModal booking={{ id: detailId }}
                            onClose={()=>setDetailId(null)}
                            onChanged={() => load()}
                            onEdit={(b) => { setDetailId(null); setEditing(b); }}
                            onJumpToDog={(dogId)=>{ window.location.hash = `#/dogs?dogId=${dogId}`; setDetailId(null); }} />
      )}

      {dayOpen && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm grid place-items-center p-3 sm:p-6 animate-fade-in"
             onClick={()=>{ setDayOpen(null); setNewBooking(null); }}
             data-testid="day-roster-modal">
          <div onClick={(e)=>e.stopPropagation()}
               className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl w-full max-w-xl shadow-2xl max-h-[calc(var(--app-height)_-_1.5rem)] overflow-y-auto">
            <div className="sticky top-0 bg-[var(--sh-card-base)] border-b border-shBorder px-5 py-4 flex items-center justify-between gap-3 z-10">
              <div className="min-w-0">
                <p className="text-[12px] font-black text-shTextMuted uppercase tracking-widest">Day Roster</p>
                <h2 className="text-lg font-black uppercase italic text-shText tracking-tight truncate">{pretty(dayOpen)}</h2>
              </div>
              <button onClick={()=>{ setDayOpen(null); setNewBooking(null); }}
                      data-testid="day-roster-close" className="text-shTextMuted hover:text-shText">
                <i className="fas fa-xmark text-xl"/>
              </button>
            </div>

            <div className="p-5 space-y-4">
              {!newBooking && (
                <>
                  <DayNotes items={dayNotes} onEditReminder={(reminderId) => setReminders({ reminderId })}/>
                  {dayBookings.length === 0 ? (
                    <div className="bg-[var(--sh-card-base)] border border-dashed border-shBorder rounded-lg p-8 text-center" data-testid="day-roster-empty">
                      <i className="fas fa-calendar-day text-gray-600 text-3xl mb-2"/>
                      <p className="text-shText font-black text-[14px] uppercase tracking-widest">Nothing booked yet</p>
                      <p className="text-[14px] text-shTextMuted normal-case mt-1">Use the button below to add the first appointment.</p>
                    </div>
                  ) : (
                    <div className="space-y-2" data-testid="day-roster-list">
                      <p className="text-[13px] font-black text-shTextMuted uppercase tracking-widest">{dayBookings.length} appointment{dayBookings.length !== 1 ? "s" : ""}</p>
                      {dayBookings.map((e) => {
                        const meta = SVC_META[e.extendedProps?.service_type] || { color: "bg-gray-500/20 text-shTextMuted border-gray-500/40", label: e.extendedProps?.service_type };
                        const t = e.extendedProps?.time;
                        const svc = e.extendedProps?.service_type;
                        const balField = svc === "training" ? "training_credits"
                                        : svc === "boarding" ? "boarding_credits"
                                        : svc === "daycare" ? "credits"
                                        : null;
                        const cid = e.extendedProps?.client_id;
                        // A friends & family visit goes on the paying family's one bill — never on credits.
                        const paidBy = e.extendedProps?.bill_to_client_id;
                        const credits = balField && cid && !paidBy ? (clientBalById[cid]?.[balField] ?? null) : null;
                        const creditChipColor = credits == null ? ""
                          : credits > 0 ? "bg-shPrimary/15 text-shPrimary border-shPrimary/40"
                          : "bg-gray-700/50 text-shTextMuted border-gray-600";
                        return (
                          <button key={e.id} onClick={()=>setDetailId(e.id)}
                                  className="w-full text-left bg-[var(--sh-card-base)] border border-shBorder rounded-lg px-3 py-2.5 flex items-start gap-3 hover:border-shSecondary/60 transition" data-testid={`day-roster-row-${e.id}`}>
                            <span className={`shrink-0 text-[12px] font-black uppercase tracking-widest px-2 py-1 rounded border ${meta.color}`}>{meta.label}</span>
                            <div className="flex-1 min-w-0">
                              <p className="text-shText font-black text-[14px] truncate">{e.title.replace(/^\d+:\d+\s·\s/, "")}</p>
                              <p className="text-[13px] text-shTextMuted normal-case truncate">{e.extendedProps?.client_name || "—"}</p>
                              {(e.extendedProps?.addon_names || []).length > 0 && (
                                <p className="text-[12px] font-black text-amber-300 normal-case" data-testid={`day-roster-addons-${e.id}`}>
                                  <i className="fas fa-plus-circle mr-1"/>{e.extendedProps.addon_names.join(", ")}
                                </p>
                              )}
                              {paidBy && paidBy !== cid && (
                                <p className="text-[12px] font-black text-shSecondary truncate" data-testid={`day-roster-paid-by-${e.id}`}>
                                  Paid by {e.extendedProps?.bill_to_client_name}
                                </p>
                              )}
                            </div>
                            {credits != null && (
                              <span className={`shrink-0 text-[12px] font-black uppercase tracking-widest px-1.5 py-1 rounded border ${creditChipColor}`}
                                    data-testid={`day-roster-credits-${e.id}`}
                                    title={`Available ${svc} credits`}>
                                <i className="fas fa-coins mr-1"/>{credits}
                              </span>
                            )}
                            {t && <span className="shrink-0 text-[14px] font-black text-shAccent tracking-widest">{t}</span>}
                            {e.extendedProps?.status === "pending" && (
                              <span className="shrink-0 text-[12px] font-black uppercase tracking-widest bg-shAccent/20 text-shAccent px-1.5 py-0.5 rounded">Pending</span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <button onClick={startNewBooking} data-testid="day-roster-new-btn"
                          className="w-full bg-shSecondary text-shText px-5 py-3 rounded font-black text-[15px] uppercase tracking-widest hover:bg-shSecondary/90">
                    <i className="fas fa-plus mr-2"/>New Appointment for this day
                  </button>
                  <button onClick={() => setReminders({ date: dayOpen })} data-testid="day-roster-reminder-btn"
                          className="w-full border border-shBorder text-shTextMuted px-5 py-2.5 rounded font-black text-[13px] uppercase tracking-widest hover:border-shSecondary/60 hover:text-shSecondary">
                    <i className="fas fa-bell mr-2"/>Add a reminder for this day
                  </button>
                </>
              )}

              {newBooking && (
                <div className="space-y-3" data-testid="day-roster-new-form">
                  <p className="text-[13px] font-black text-shTextMuted uppercase tracking-widest">Quick-add for {pretty(dayOpen)}</p>
                  <div>
                    <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest">Dog</label>
                    <div className="mt-1">
                      <EntitySearchPicker
                        testid="day-roster-dog-select"
                        items={dogPickerItems}
                        selectedId={newBooking.dog_id}
                        onSelect={setPrimaryDog}
                        photos={dogPhotos}
                        searchPlaceholder="Search by dog name or breed…"
                        noItemsLabel="No dogs on file"
                        changeLabel="Change Dog"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest">Service</label>
                    <select value={newBooking.service_type}
                            onChange={(e)=>setNewBooking({...newBooking, service_type: e.target.value})}
                            data-testid="day-roster-service-select"
                            className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
                      <option value="daycare">Daycare</option>
                      <option value="boarding">Boarding</option>
                      <option value="training">Training</option>
                      <option value="grooming">Grooming</option>
                      <option value="photography">Photography</option>
                    </select>
                  </div>
                  {newBooking.service_type === "boarding" && (
                    <div>
                      <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest">Check-out date</label>
                      <input type="date" value={newBooking.end_date}
                             onChange={(e)=>setNewBooking({...newBooking, end_date: e.target.value})}
                             style={{colorScheme:"dark"}}
                             className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm"/>
                    </div>
                  )}
                  {(newBooking.service_type === "training" || newBooking.service_type === "grooming") && (
                    <div>
                      <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest">Appointment time</label>
                      <input type="time" value={newBooking.time}
                             onChange={(e)=>setNewBooking({...newBooking, time: e.target.value})}
                             data-testid="day-roster-time-input"
                             style={{colorScheme:"dark"}}
                             className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm"/>
                    </div>
                  )}
                  {newBooking.service_type === "grooming" && (
                    <div>
                      <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest">Grooming type</label>
                      <select value={newBooking.grooming_type}
                              onChange={(e)=>setNewBooking({...newBooking, grooming_type: e.target.value})}
                              className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
                        <option value="bath">Bath</option>
                        <option value="nail_trim">Nail trim</option>
                      </select>
                    </div>
                  )}
                  {quickAddons.length > 0 && newBooking.dog_id && (
                    <div data-testid="day-roster-addons">
                      <label className="text-[13px] font-black text-amber-400 uppercase tracking-widest">
                        <i className="fas fa-plus-circle mr-1"/>Add-ons{newBooking.extra_dogs.length > 0 ? ` for ${(dogs.find(d => d.id === newBooking.dog_id) || {}).name || "this dog"}` : ""} (optional)
                      </label>
                      <QuickAddonTiles addons={quickAddons} selected={newBooking.addon_service_ids} testPrefix="day-roster-addon"
                                       onToggle={(id)=>setNewBooking({...newBooking, addon_service_ids: toggleIn(newBooking.addon_service_ids, id)})}/>
                    </div>
                  )}
                  {householdDogs.length > 1 && (
                    <div className="border border-shPrimary/30 rounded-lg p-3 space-y-3" data-testid="day-roster-multidog">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <p className="text-shPrimary font-black uppercase tracking-widest text-[13px]"><i className="fas fa-paw mr-1.5"/>More dogs on this booking?</p>
                          <p className="text-shTextMuted text-[13px] normal-case mt-0.5">Same day and service. Per-dog add-ons.</p>
                        </div>
                        {newBooking.extra_dogs.length + 1 < householdDogs.length && (
                          <button type="button" onClick={addExtraDog} data-testid="day-roster-add-dog"
                                  className="bg-shPrimary/20 border border-shPrimary/40 text-shPrimary px-3 py-1.5 rounded text-[13px] font-black uppercase tracking-widest hover:bg-shPrimary/30 transition whitespace-nowrap">
                            <i className="fas fa-plus mr-1"/>Add dog
                          </button>
                        )}
                      </div>
                      {newBooking.extra_dogs.map((extra, idx) => {
                        const used = new Set([newBooking.dog_id, ...newBooking.extra_dogs.map((e, i) => i !== idx ? e.dog_id : null).filter(Boolean)]);
                        const available = householdDogs.filter(d => !used.has(d.id));
                        const extraDogItems = available.map(d => ({
                          id: d.id,
                          primaryLabel: d.name,
                          secondaryLabel: d.breed || "—",
                          searchText: `${d.name || ""} ${d.breed || ""}`,
                        }));
                        return (
                          <div key={idx} className="border-t border-shBorder pt-3 space-y-2" data-testid={`day-roster-extra-dog-${idx}`}>
                            <div className="flex gap-2 items-start">
                              <div className="flex-1 min-w-0">
                                <EntitySearchPicker
                                  testid={`day-roster-extra-dog-select-${idx}`}
                                  items={extraDogItems}
                                  selectedId={extra.dog_id}
                                  onSelect={(id)=>updateExtraDog(idx, { dog_id: id, addon_service_ids: [] })}
                                  photos={dogPhotos}
                                  searchPlaceholder="Search by dog name or breed…"
                                  noItemsLabel="No more dogs in this household"
                                  changeLabel="Change Dog"
                                />
                              </div>
                              <button type="button" onClick={()=>removeExtraDog(idx)} data-testid={`day-roster-remove-dog-${idx}`}
                                      title="Remove this dog"
                                      className="bg-red-500/15 border border-red-500/40 text-red-300 px-2.5 py-2 rounded text-[13px] font-black hover:bg-red-500/25 transition shrink-0">
                                <i className="fas fa-times"/>
                              </button>
                            </div>
                            {quickAddons.length > 0 && (
                              <div>
                                <p className="text-[12px] font-black uppercase tracking-widest text-amber-400">
                                  <i className="fas fa-plus-circle mr-1"/>Add-ons for {(dogs.find(d => d.id === extra.dog_id) || {}).name || "this dog"} (optional)
                                </p>
                                <QuickAddonTiles addons={quickAddons} selected={extra.addon_service_ids} testPrefix={`day-roster-extra-addon-${idx}`}
                                                 onToggle={(id)=>updateExtraDog(idx, { addon_service_ids: toggleIn(extra.addon_service_ids, id) })}/>
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {newBooking.extra_dogs.length > 0 && (
                        <p className="text-shPrimary text-[13px] font-black uppercase tracking-widest pt-1 border-t border-shBorder" data-testid="day-roster-group-count">
                          <i className="fas fa-link mr-1"/>Group booking · {newBooking.extra_dogs.length + 1} dogs
                        </p>
                      )}
                    </div>
                  )}
                  <div>
                    <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest">Notes (optional)</label>
                    <input value={newBooking.notes}
                           onChange={(e)=>setNewBooking({...newBooking, notes: e.target.value})}
                           className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm"/>
                  </div>
                  {bookErr && <p className="text-red-400 text-[14px] normal-case">{bookErr}</p>}
                  <div className="flex justify-end gap-3 pt-1">
                    <button onClick={()=>setNewBooking(null)} className="text-shTextMuted font-black uppercase text-[14px] tracking-widest">Back</button>
                    <button onClick={saveBooking} disabled={bookSaving} data-testid="day-roster-save-btn"
                            className="bg-shSecondary text-shText px-5 py-2 rounded font-black text-[14px] uppercase tracking-widest hover:bg-shSecondary/90 disabled:opacity-50">
                      {bookSaving ? <><i className="fas fa-circle-notch fa-spin mr-2"/>Saving…</> : newBooking.extra_dogs.length > 0 ? `Add ${newBooking.extra_dogs.length + 1} appointments` : "Add appointment"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {reminders && (
        <RemindersModal open={reminders} onClose={() => setReminders(null)} onChanged={() => load()}/>
      )}

      {/* Edit straight from the calendar: the same form the Bookings screen
          opens. Last in the page so it sits above the day list. */}
      {editing && (
        <AdminBookingModal existing={editing} onClose={() => setEditing(null)} onCreated={() => load()} />
      )}
    </div>
  );
}

// Tile multi-select for add-ons on the Day Roster quick-add form.
function QuickAddonTiles({ addons, selected, onToggle, testPrefix }) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-1">
      {addons.map(a => {
        const on = (selected || []).includes(a.id);
        return (
          <button key={a.id} type="button" onClick={()=>onToggle(a.id)} data-testid={`${testPrefix}-${a.id}`}
                  aria-pressed={on}
                  className={`flex items-center gap-2 p-2 rounded-lg border transition text-left ${
                    on ? "bg-amber-500/15 border-amber-500/60" : "bg-[var(--sh-card-base)] border-shBorder hover:border-amber-500/40"
                  }`}>
            <span className="w-8 h-8 rounded grid place-items-center shrink-0"
                  style={{ background: `${a.color || "#f59e0b"}25`, color: a.color || "#f59e0b" }}>
              <i className={`fas ${a.icon || "fa-plus"}`}/>
            </span>
            <span className="flex-1 min-w-0 text-[14px] font-black text-shText truncate normal-case">{a.name}</span>
            <span className="text-shPrimary font-black text-[13px] whitespace-nowrap">+${Number(a.base_price || 0).toFixed(2)}</span>
            {on && <i className="fas fa-check-circle text-amber-400"/>}
          </button>
        );
      })}
    </div>
  );
}
