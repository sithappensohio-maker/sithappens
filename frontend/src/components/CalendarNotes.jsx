import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../lib/api";
import { useConfirm } from "../lib/useConfirm";

/* Things on the Schedule calendar that aren't bookings: closed days, events,
 * Photo Specials, bills, pay days and the owner's own reminders (GET /admin/calendar/notes). This
 * file turns them into calendar cards, lists them in the Day Roster, and
 * holds the form for adding a reminder that can repeat. */

export const NOTE_KINDS = {
  closed: { color: "#f87171", icon: "fa-ban", label: "Closed" },
  event: { color: "#fb923c", icon: "fa-calendar-day", label: "Event" },
  photo_special: { color: "#f472b6", icon: "fa-camera-retro", label: "Photo Special" },
  bill: { color: "#facc15", icon: "fa-file-invoice-dollar", label: "Bill" },
  payday: { color: "#34d399", icon: "fa-money-check-dollar", label: "Pay day" },
  reminder: { color: "#f8fafc", icon: "fa-bell", label: "Reminder" },
};
const kindOf = (item) => NOTE_KINDS[item?.kind] || NOTE_KINDS.reminder;
const money = (n) => `$${(Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function noteTitle(item) {
  return item.kind === "bill" ? `${item.title} ${money(item.amount)}` : item.title;
}

// Calendar cards for the notes. They are dark with a coloured edge so they
// never look like a booking, can't be dragged, and carry the note itself so a
// click can open the day instead of a booking.
export function noteEvents(items) {
  return (items || []).map((item) => {
    const { color } = kindOf(item);
    return {
      id: `note:${item.id}`, title: noteTitle(item), start: item.date, allDay: true, editable: false,
      backgroundColor: "#0b1220", borderColor: color, textColor: color, classNames: ["sh-cal-note"],
      extendedProps: { note: item },
    };
  });
}

const REPEATS = [
  ["none", "Just this once"], ["weekly", "Every week"], ["biweekly", "Every 2 weeks"], ["every_4_weeks", "Every 4 weeks"],
  ["monthly", "Every month, same date"], ["monthly_weekday", "Every month, same weekday"],
  ["quarterly", "Every 3 months"], ["yearly", "Every year"],
];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const NTH = ["1st", "2nd", "3rd", "4th", "last"];

// "Every month on the 2nd Tuesday", worked out from the first date.
export function repeatText(repeat, iso) {
  const [y, m, d] = String(iso || "").split("-").map(Number);
  if (!y || !m || !d) return (REPEATS.find(([k]) => k === repeat) || REPEATS[0])[1];
  const weekday = WEEKDAYS[new Date(y, m - 1, d).getDay()];
  if (repeat === "none") return "Just this once";
  if (repeat === "weekly") return `Every ${weekday}`;
  if (repeat === "biweekly") return `Every other ${weekday}`;
  if (repeat === "every_4_weeks") return `Every 4 weeks on ${weekday}`;
  if (repeat === "monthly") return `Every month on day ${d}`;
  if (repeat === "monthly_weekday") return `Every month on the ${NTH[Math.floor((d - 1) / 7)]} ${weekday}`;
  if (repeat === "quarterly") return `Every 3 months on day ${d}`;
  return "Every year on this date";
}

const input = "w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm normal-case tracking-normal font-normal";
const fieldLabel = "block text-[12px] font-black uppercase tracking-widest text-shTextMuted";
const ghostBtn = "px-3 py-2 rounded border border-shBorder text-[12px] font-black uppercase tracking-widest text-shTextMuted hover:border-shSecondary disabled:opacity-50";
const primaryBtn = "bg-shSecondary text-shText px-4 py-2 rounded text-[13px] font-black uppercase tracking-widest disabled:opacity-50";

/* The notes on one day, in the Day Roster. A reminder can be opened to edit. */
export function DayNotes({ items, onEditReminder }) {
  if (!items || items.length === 0) return null;
  return (
    <div className="space-y-2" data-testid="day-roster-notes">
      <p className="text-[13px] font-black text-shTextMuted uppercase tracking-widest">Also on this day</p>
      {items.map((item) => {
        const k = kindOf(item);
        return (
          <div key={item.id} className="bg-[var(--sh-card-base)] border border-shBorder rounded-lg px-3 py-2.5 flex items-start gap-3"
               style={{ borderLeft: `4px solid ${k.color}` }} data-testid={`day-note-${item.kind}`}>
            <i className={`fas ${k.icon} mt-1`} style={{ color: k.color }}/>
            <div className="flex-1 min-w-0">
              <p className="text-shText font-black text-[14px] break-words">{noteTitle(item)}</p>
              <p className="text-[13px] text-shTextMuted normal-case break-words">
                {item.kind === "closed" && "The business is closed. Change closed days in Settings → Hours."}
                {item.kind === "bill" && `${item.overdue ? "Overdue. " : ""}${item.payee ? `Paid to ${item.payee}. ` : ""}Mark it paid in Finance → Bills.`}
                {item.kind === "event" && [item.when, item.location, "Manage it in Schedule → Events."].filter(Boolean).join(" · ")}
                {item.kind === "photo_special" && [item.when, item.location, "Manage it in Schedule → Photo Specials."].filter(Boolean).join(" · ")}
                {item.kind === "payday" && "See what each person is owed in Finance."}
                {item.kind === "reminder" && [repeatText(item.repeat, item.date), item.notes].filter(Boolean).join(" · ")}
              </p>
            </div>
            {item.kind === "reminder" && (
              <button onClick={() => onEditReminder(item.reminder_id)} className={ghostBtn} data-testid={`day-note-edit-${item.reminder_id}`}>Edit</button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* Add, edit and delete reminders. `open` is { date } to start a new one on
 * that day, { reminderId } to edit one, or {} for the list. */
export function RemindersModal({ open, onClose, onChanged }) {
  const confirm = useConfirm();
  const [rows, setRows] = useState(null);
  const [f, setF] = useState(null);     // the form, or null when only the list shows
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const blank = useCallback((date) => ({ id: null, title: "", date: date || "", repeat: "none", until: "", notes: "" }), []);
  const formOf = (r) => ({ id: r.id, title: r.title || "", date: r.date || "", repeat: r.repeat || "none", until: r.until || "", notes: r.notes || "" });

  const load = useCallback(async () => {
    try {
      const { data } = await api.get("/admin/calendar/reminders");
      const list = Array.isArray(data?.reminders) ? data.reminders : [];
      setRows(list);
      return list;
    } catch (e) { setErr(formatErr(e)); setRows([]); return []; }
  }, []);

  useEffect(() => {
    let live = true;
    (async () => {
      const list = await load();
      if (!live) return;
      const target = open?.reminderId && list.find((r) => r.id === open.reminderId);
      if (target) setF(formOf(target));
      else if (open?.date) setF(blank(open.date));
    })();
    return () => { live = false; };
  }, [load, open, blank]);

  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const ready = f && f.title.trim() && f.date && !(f.until && f.repeat !== "none" && f.until < f.date);

  const save = async () => {
    setBusy(true); setErr("");
    const body = { title: f.title.trim(), date: f.date, repeat: f.repeat, until: f.repeat !== "none" && f.until ? f.until : null, notes: f.notes };
    try {
      if (f.id) await api.put(`/admin/calendar/reminders/${f.id}`, body);
      else await api.post("/admin/calendar/reminders", body);
      toast.success(f.id ? `Saved ${body.title}` : `Added ${body.title} to the calendar`);
      setF(null);
      await load();
      onChanged?.();
    } catch (e) { const m = formatErr(e); setErr(m); toast.error(m); }
    finally { setBusy(false); }
  };

  const remove = async (r) => {
    if (!(await confirm({
      title: `Delete ${r.title}?`,
      body: r.repeat && r.repeat !== "none" ? "It comes off every day it repeats on, past and future." : "It comes off the calendar.",
      confirmText: "Delete reminder", tone: "danger",
    }))) return;
    setBusy(true); setErr("");
    try {
      await api.delete(`/admin/calendar/reminders/${r.id}`);
      if (f?.id === r.id) setF(null);
      await load();
      onChanged?.();
    } catch (e) { const m = formatErr(e); setErr(m); toast.error(m); }
    finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-[60] bg-black/80 backdrop-blur-sm grid place-items-center p-3 sm:p-6 animate-fade-in" onClick={onClose} data-testid="reminders-modal">
      <div onClick={(e) => e.stopPropagation()}
           className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl w-full max-w-xl shadow-2xl max-h-[calc(var(--app-height)_-_1.5rem)] overflow-y-auto">
        <div className="sticky top-0 bg-[var(--sh-card-base)] border-b border-shBorder px-5 py-4 flex items-center justify-between gap-3 z-10">
          <div className="min-w-0">
            <p className="text-[12px] font-black text-shTextMuted uppercase tracking-widest">Calendar</p>
            <h2 className="text-lg font-black uppercase italic text-shText tracking-tight">Reminders</h2>
          </div>
          <button onClick={onClose} className="text-shTextMuted hover:text-shText" data-testid="reminders-close"><i className="fas fa-xmark text-xl"/></button>
        </div>
        <div className="p-5 space-y-4">
          <p className="text-[13px] text-shTextMuted normal-case">
            Put anything on the calendar: a delivery, an inspection, a pickup. It can repeat. Reminders don&apos;t block bookings.
          </p>
          {err && <div className="text-red-300 bg-red-500/10 border border-red-500/30 rounded p-3 text-[14px] normal-case" data-testid="reminders-error">{err}</div>}

          {f ? (
            <div className="border border-shSecondary/40 rounded-xl p-4 space-y-3" data-testid="reminder-form">
              <h4 className="text-shText font-black uppercase italic">{f.id ? "Edit reminder" : "New reminder"}</h4>
              <label className={fieldLabel}>What is it?
                <input value={f.title} onChange={set("title")} maxLength={120} placeholder="Cintas delivery" className={input} data-testid="reminder-title"/>
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className={fieldLabel}>{f.repeat === "none" ? "Date" : "First date"}
                  <input type="date" value={f.date} onChange={set("date")} style={{ colorScheme: "dark" }} className={input} data-testid="reminder-date"/>
                </label>
                <label className={fieldLabel}>Repeats
                  <select value={f.repeat} onChange={set("repeat")} className={input} data-testid="reminder-repeat">
                    {REPEATS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                  </select>
                </label>
              </div>
              {f.repeat !== "none" && (
                <>
                  <p className="text-[13px] text-shSecondary font-black normal-case" data-testid="reminder-repeat-text">{repeatText(f.repeat, f.date)}</p>
                  <label className={fieldLabel}>Stops after (optional)
                    <input type="date" value={f.until} onChange={set("until")} style={{ colorScheme: "dark" }} className={input} data-testid="reminder-until"/>
                    {f.until && f.until < f.date && <span className="block mt-1 text-[12px] normal-case tracking-normal font-normal text-red-300">This is before the first date.</span>}
                  </label>
                </>
              )}
              <label className={fieldLabel}>Note (optional)
                <input value={f.notes} onChange={set("notes")} maxLength={500} placeholder="Back door, usually before noon" className={input} data-testid="reminder-notes"/>
              </label>
              <div className="flex flex-wrap gap-2">
                <button disabled={busy || !ready} onClick={save} className={primaryBtn} data-testid="reminder-save">
                  {busy ? "Saving…" : f.id ? "Save changes" : "Add to calendar"}
                </button>
                <button onClick={() => { setF(null); setErr(""); }} className={ghostBtn} data-testid="reminder-cancel">Cancel</button>
              </div>
            </div>
          ) : (
            <button onClick={() => setF(blank(""))} className={primaryBtn} data-testid="reminder-new"><i className="fas fa-plus mr-1"/>New reminder</button>
          )}

          {rows === null ? (
            <p className="text-shTextMuted text-[14px] normal-case">Loading reminders…</p>
          ) : rows.length === 0 ? (
            !f && <p className="text-shTextMuted text-[14px] normal-case" data-testid="reminders-empty">No reminders yet.</p>
          ) : (
            <div className="space-y-2" data-testid="reminders-list">
              {rows.map((r) => (
                <div key={r.id} className="border border-shBorder rounded-lg px-3 py-2.5 flex items-start gap-3" data-testid={`reminder-row-${r.id}`}>
                  <div className="flex-1 min-w-0">
                    <p className="text-shText font-black text-[14px] break-words">{r.title}</p>
                    <p className="text-[13px] text-shTextMuted normal-case break-words">
                      {[repeatText(r.repeat, r.date), r.repeat === "none" ? r.date : `from ${r.date}`, r.until && `until ${r.until}`, r.notes].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                  <button onClick={() => setF(formOf(r))} className={ghostBtn} data-testid={`reminder-edit-${r.id}`}>Edit</button>
                  <button onClick={() => remove(r)} disabled={busy} className={`${ghostBtn} hover:border-red-400 hover:text-red-300`} data-testid={`reminder-delete-${r.id}`}>Delete</button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
