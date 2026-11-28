import { useEffect, useState } from "react";
import { api, formatErr } from "../../lib/api";
import { todayISO } from "../../lib/date";
import { formatTime12 } from "../../lib/videoSessions";

/**
 * Pick a day and one of its open start times for a video session.
 * The times come from GET /video-sessions/slots, which already applies the
 * right rules for whoever is asking (staff: any half hour not taken; client:
 * the saved hours, notice and how-far-ahead). Used by the staff schedule
 * form and the client booking form.
 */
export default function VideoSlotPicker({ date, time, onChange, testid = "video-slots", maxDate = "" }) {
  const [grid, setGrid] = useState(null); // null = not asked yet
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!date) { setGrid(null); return undefined; }
    let live = true;
    setLoading(true);
    setError("");
    api.get("/video-sessions/slots", { params: { date_str: date } })
      .then((r) => { if (live) setGrid(r.data); })
      .catch((e) => { if (live) { setGrid(null); setError(formatErr(e.response?.data?.detail) || "Couldn't load the times. Try again."); } })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [date]);

  const slots = grid?.slots || [];
  const anyOpen = slots.some((s) => s.available);

  return (
    <div data-testid={testid}>
      <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest" htmlFor={`${testid}-date`}>Day</label>
      <input
        id={`${testid}-date`}
        type="date"
        value={date}
        min={todayISO()}
        max={maxDate || undefined}
        onChange={(e) => onChange({ date: e.target.value, time: "" })}
        data-testid={`${testid}-date`}
        style={{ colorScheme: "dark" }}
        className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none"
      />

      {date && (
        <div className="mt-3">
          <p className="text-[13px] font-black text-shTextMuted uppercase tracking-widest">
            Start time{grid?.duration_minutes ? ` · ${grid.duration_minutes}-minute session` : ""}
          </p>
          {loading && <p className="text-[14px] text-shTextMuted mt-2" data-testid={`${testid}-loading`}>Loading times…</p>}
          {!loading && error && <p className="text-[14px] text-red-400 mt-2" data-testid={`${testid}-error`}>{error}</p>}
          {!loading && !error && grid && (grid.closed || !anyOpen) && (
            <p className="text-[14px] text-shTextMuted mt-2" data-testid={`${testid}-none`}>
              {grid.unavailable
                ? "Video sessions can't be booked online right now."
                : "No open times that day. Please pick another day."}
            </p>
          )}
          {!loading && !error && anyOpen && (
            <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 mt-2">
              {slots.map((s) => {
                const active = s.time === time;
                return (
                  <button
                    key={s.time}
                    type="button"
                    disabled={!s.available}
                    onClick={() => onChange({ date, time: s.time })}
                    data-testid={`${testid}-time-${s.time}`}
                    aria-pressed={active}
                    style={active ? { background: "var(--sh-primary)", borderColor: "var(--sh-primary)" } : undefined}
                    className={`min-h-[44px] rounded-md border text-[14px] font-bold transition ${
                      active
                        ? "text-bgHeader"
                        : s.available
                          ? "border-shBorder text-shText hover:border-shPrimary"
                          : "border-shBorder text-shTextMuted opacity-40 line-through cursor-not-allowed"
                    }`}
                  >
                    {formatTime12(s.time)}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
