import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { todayISO } from "../../lib/date";
import { formatTime12 } from "../../lib/videoSessions";
import PremiumButton from "../premium/PremiumButton";

/**
 * Pick a new day and time for a whole session. Every pet moves together and
 * the customer of a confirmed session is emailed: both happen on the server
 * (POST /admin/photography/sessions/{id}/move), which is also the only judge
 * of whether the time is free. The free times shown here are a help for
 * picking one, read from the same list the booking screens use.
 */
const FIELD = "w-full bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] min-h-[44px] focus:border-shPrimary outline-none";
const HEAD = "text-[12px] font-black uppercase tracking-widest text-shTextMuted";

export default function StudioMoveSession({ session, busy = false, onMove, onCancel }) {
  const [day, setDay] = useState(session.date || todayISO());
  const [time, setTime] = useState(session.time || "");
  const [free, setFree] = useState(null);     // null = reading; { closed, times, failed }

  useEffect(() => {
    let live = true;
    setFree(null);
    if (!day) return undefined;
    api.get("/bookings/time-slots", { params: { date_str: day, service_type: "photography", service_id: session.service_id || undefined } })
      .then(({ data }) => live && setFree({ closed: !!data?.closed, times: (data?.slots || []).filter((s) => s.available).map((s) => s.time) }))
      .catch(() => live && setFree({ closed: false, times: [], failed: true }));
    return () => { live = false; };
  }, [day, session.service_id]);

  const same = day === session.date && time === (session.time || "");
  const pets = (session.pets || []).filter((p) => !["cancelled", "canceled", "rejected"].includes(p.status)).length;

  return (
    <div className="rounded-xl border border-shAccent/60 p-4 space-y-3" data-testid="photo-session-move">
      <p className="text-[15px] text-shText">
        Pick the new day and time. {pets > 1 ? `All ${pets} pets move together. ` : ""}A confirmed session&apos;s customer is emailed the new time.
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className={`${HEAD} block`}>New day
          <input type="date" value={day} min={todayISO()} onChange={(e) => setDay(e.target.value)} className={`${FIELD} mt-1`} data-testid="photo-session-move-day" />
        </label>
        <label className={`${HEAD} block`}>New time
          <input type="time" step={900} value={time} onChange={(e) => setTime(e.target.value)} className={`${FIELD} mt-1`} data-testid="photo-session-move-time" />
        </label>
      </div>
      <div data-testid="photo-session-move-free">
        {free === null && <p className="text-[14px] text-shTextMuted"><i className="fas fa-spinner fa-spin mr-2" />Looking for free times…</p>}
        {free?.failed && <p className="text-[14px] text-shTextMuted">We couldn&apos;t list the free times. You can still type a time; it is checked when you save.</p>}
        {free?.closed && <p className="text-[14px] text-shOrange font-bold">Photography is closed that day.</p>}
        {free && !free.failed && !free.closed && free.times.length === 0 && <p className="text-[14px] text-shTextMuted">No free times are left that day.</p>}
        {free && free.times.length > 0 && (
          <>
            <p className={HEAD}>Free that day</p>
            <div className="flex flex-wrap gap-1.5 mt-1.5">
              {free.times.map((t) => (
                <button key={t} type="button" aria-pressed={time === t} onClick={() => setTime(t)} data-testid={`photo-session-move-slot-${t}`}
                        className={`min-h-[44px] px-3 rounded-md border text-[14px] font-bold ${time === t ? "border-shAccent bg-shAccent/10 text-shText" : "border-shBorder text-shTextMuted"}`}>{formatTime12(t)}</button>
              ))}
            </div>
          </>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <PremiumButton variant="orange" type="button" disabled={busy || !day || !time || same} onClick={() => onMove(day, time)} data-testid="photo-session-move-save">
          {busy ? "Moving…" : "Move the session"}
        </PremiumButton>
        <PremiumButton variant="ghost" type="button" disabled={busy} onClick={onCancel} data-testid="photo-session-move-cancel">Keep its time</PremiumButton>
      </div>
    </div>
  );
}
