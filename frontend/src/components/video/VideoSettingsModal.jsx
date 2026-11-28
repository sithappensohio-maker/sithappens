import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";
import { WEEKDAYS, emptyHours } from "../../lib/videoSessions";
import VideoMeetConnect from "./VideoMeetConnect";

const inputClass = "w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none";
const labelClass = "text-[13px] font-black text-shTextMuted uppercase tracking-widest";

/**
 * Video session setup: the call link clients and staff join with, and the
 * hours clients may book. Saved through PUT /admin/video-sessions/settings,
 * which checks the link and the hours. The price and length are the
 * "Video Help Session" row in Settings → Services.
 */
export default function VideoSettingsModal({ onClose, onSaved }) {
  const [cfg, setCfg] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);

  useEffect(() => {
    let live = true;
    api.get("/admin/video-sessions/settings")
      .then((r) => { if (live) setCfg({ ...r.data, hours: { ...emptyHours(), ...(r.data.hours || {}) } }); })
      .catch((e) => { if (live) setLoadError(formatErr(e.response?.data?.detail) || "Couldn't load the video session settings."); });
    return () => { live = false; };
  }, []);

  const set = (patch) => setCfg((c) => ({ ...c, ...patch }));
  const setDay = (day, patch) => setCfg((c) => ({ ...c, hours: { ...c.hours, [day]: { ...c.hours[day], ...patch } } }));

  const save = async () => {
    if (!cfg || sending.current) return;
    sending.current = true;
    setSaving(true);
    try {
      const { data } = await api.put("/admin/video-sessions/settings", {
        enabled: !!cfg.enabled,
        join_url: (cfg.join_url || "").trim(),
        min_lead_hours: Number(cfg.min_lead_hours) || 0,
        max_advance_days: Number(cfg.max_advance_days) || 1,
        hours: cfg.hours,
        clip_keep_days: Number(cfg.clip_keep_days) || 30,
      });
      toast.success(data.open_to_clients ? "Saved. Clients can book video sessions." : "Saved.");
      onSaved?.(data);
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "Couldn't save the video session settings.");
    } finally {
      sending.current = false;
      setSaving(false);
    }
  };

  return (
    <ModalSurface
      title="Video session setup"
      onClose={onClose}
      maxWidth="max-w-lg"
      testId="video-settings-modal"
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <PremiumButton variant="ghost" type="button" onClick={onClose} data-testid="video-settings-cancel">Cancel</PremiumButton>
          <PremiumButton type="button" disabled={!cfg || saving} onClick={save} data-testid="video-settings-save">
            {saving ? "Saving…" : "Save"}
          </PremiumButton>
        </div>
      )}
    >
      {loadError && <p className="text-[14px] text-red-400" data-testid="video-settings-load-error">{loadError}</p>}
      {!cfg && !loadError && <p className="text-[14px] text-shTextMuted">Loading…</p>}
      {cfg && (
        <div className="space-y-5">
          <VideoMeetConnect meet={cfg.meet} onChanged={(data) => set({ meet: data.meet, own_links: data.own_links })} />

          <div>
            <label className={labelClass} htmlFor="video-settings-link">{cfg.meet?.connected ? "Backup call link" : "Call link"}</label>
            <input
              id="video-settings-link"
              type="url"
              inputMode="url"
              value={cfg.join_url || ""}
              onChange={(e) => set({ join_url: e.target.value })}
              placeholder="https://meet.google.com/…"
              data-testid="video-settings-link"
              className={inputClass}
            />
            <p className="text-[13px] text-shTextMuted mt-1" data-testid="video-settings-link-note">
              {cfg.meet?.connected
                ? "Used only if Google can't make a session its own link, and for sessions booked before you connected. Worth keeping one saved."
                : "One Google Meet or Zoom link, used for every session. Turn on the waiting room (or \"host must admit\") on that call so the next client can't walk in early. Clients can't book until a link is saved, or Google is connected above."}
            </p>
          </div>

          <label className="flex items-center gap-3 text-[15px] text-shText cursor-pointer">
            <input
              type="checkbox"
              checked={!!cfg.enabled}
              onChange={(e) => set({ enabled: e.target.checked })}
              data-testid="video-settings-enabled"
              className="w-5 h-5 accent-shPrimary"
            />
            Clients can book video sessions online
          </label>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass} htmlFor="video-settings-lead">Notice needed (hours)</label>
              <input id="video-settings-lead" type="number" min={0} max={720} value={cfg.min_lead_hours}
                     onChange={(e) => set({ min_lead_hours: e.target.value })} data-testid="video-settings-lead" className={inputClass} />
            </div>
            <div>
              <label className={labelClass} htmlFor="video-settings-advance">Book up to (days ahead)</label>
              <input id="video-settings-advance" type="number" min={1} max={365} value={cfg.max_advance_days}
                     onChange={(e) => set({ max_advance_days: e.target.value })} data-testid="video-settings-advance" className={inputClass} />
            </div>
          </div>

          <div>
            <p className={labelClass}>Hours clients can book</p>
            <p className="text-[13px] text-shTextMuted mt-1">You can schedule a session yourself at any time, whatever is set here.</p>
            <div className="mt-2 divide-y divide-shBorder">
              {WEEKDAYS.map((day) => {
                const row = cfg.hours[day] || {};
                return (
                  <div key={day} className="grid grid-cols-12 items-center gap-2 py-2">
                    <span className="col-span-12 sm:col-span-3 text-[14px] font-bold text-shText capitalize">{day}</span>
                    <input type="time" value={row.open || ""} disabled={!!row.closed} aria-label={`${day} opens`}
                           onChange={(e) => setDay(day, { open: e.target.value })} data-testid={`video-settings-${day}-open`}
                           style={{ colorScheme: "dark" }}
                           className="col-span-4 sm:col-span-3 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-2 text-[14px] text-shText disabled:opacity-40" />
                    <input type="time" value={row.close || ""} disabled={!!row.closed} aria-label={`${day} closes`}
                           onChange={(e) => setDay(day, { close: e.target.value })} data-testid={`video-settings-${day}-close`}
                           style={{ colorScheme: "dark" }}
                           className="col-span-4 sm:col-span-3 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-2 text-[14px] text-shText disabled:opacity-40" />
                    <label className="col-span-4 sm:col-span-3 flex items-center gap-2 text-[14px] text-shTextMuted cursor-pointer">
                      <input type="checkbox" checked={!!row.closed} onChange={(e) => setDay(day, { closed: e.target.checked })}
                             data-testid={`video-settings-${day}-closed`} className="w-4 h-4 accent-shAccent" />
                      Closed
                    </label>
                  </div>
                );
              })}
            </div>
          </div>

          <div>
            <label className={labelClass} htmlFor="video-settings-keep">Keep client videos for</label>
            <select id="video-settings-keep" value={cfg.clip_keep_days || 30} data-testid="video-settings-keep" className={inputClass}
                    onChange={(e) => set({ clip_keep_days: Number(e.target.value) })}>
              {(cfg.clip_keep_choices || [30, 90, 180, 365]).map((d) => (
                <option key={d} value={d}>{d === 365 ? "1 year" : `${d} days`} after the session</option>
              ))}
            </select>
            <p className="text-[13px] text-shTextMuted mt-1">
              The videos clients send are big files, so they are cleared after this long and are not in the nightly backup.
              To keep one for good, open it and press "Save a copy".
            </p>
          </div>

          <p className="text-[13px] text-shTextMuted" data-testid="video-settings-price-note">
            A session is ${Number(cfg.price || 0).toFixed(2)} for {cfg.duration_minutes} minutes. To change that, edit
            "Video Help Session" in Settings → Services.
          </p>
        </div>
      )}
    </ModalSurface>
  );
}
