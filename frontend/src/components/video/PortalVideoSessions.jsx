import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { useConfirm } from "../../lib/useConfirm";
import { formatTime12 } from "../../lib/videoSessions";
import SectionCard from "../premium/SectionCard";
import PremiumButton from "../premium/PremiumButton";
import { accentRgb } from "../premium/tokens";
import VideoBookModal, { payForVideoSession } from "./VideoBookModal";
import VideoMoveModal from "./VideoMoveModal";
import { addDaysISO, todayISO } from "../../lib/date";

const money = (n) => `$${Number(n || 0).toFixed(2)}`;

/**
 * The client's Video Help Sessions: book one, pay for one that is waiting,
 * and join the call. Hides itself when the business isn't offering video
 * sessions and the client has none.
 *
 * The Join button only works around the session's time: the server sends
 * the call link from 30 minutes before the start, so this card re-reads
 * the list every minute while a session is today.
 */
export default function PortalVideoSessions({ dogs = [], onChanged }) {
  const confirm = useConfirm();
  const [info, setInfo] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [booking, setBooking] = useState(false);
  const [moving, setMoving] = useState(null);
  const [busyId, setBusyId] = useState("");
  const payKeys = useRef({}); // one checkout key per session, so a retry resumes it
  const acting = useRef(false);

  const load = useCallback(() => {
    api.get("/video-sessions/info").then((r) => setInfo(r.data)).catch(() => setInfo(null));
    api.get("/portal/video-sessions").then((r) => setSessions(r.data?.sessions || [])).catch(() => {});
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!sessions.length) return undefined;
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [sessions.length, load]);

  const finishPaying = async (s) => {
    if (acting.current) return;
    acting.current = true;
    setBusyId(s.id);
    const ref = { current: payKeys.current[s.id] || null };
    try {
      await payForVideoSession(s.pay, ref); // leaves for the card page
      payKeys.current[s.id] = ref.current;
    } catch (e) {
      payKeys.current[s.id] = ref.current;
      toast.error(formatErr(e?.response?.data?.detail) || "We couldn't open the card page. Please try again.");
      load();
      acting.current = false;
      setBusyId("");
    }
  };

  const cancel = async (s) => {
    const ok = await confirm({
      title: "Cancel this video session?",
      body: `${s.dog_name}, ${s.date_label} at ${formatTime12(s.time)}.${s.paid ? "\nWe'll refund your payment." : ""}`,
      confirmText: "Cancel session",
      cancelText: "Keep it",
      tone: "danger",
    });
    if (!ok || acting.current) return;
    acting.current = true;
    setBusyId(s.id);
    try {
      await api.delete(`/bookings/${s.id}`);
      toast.success("Video session cancelled");
      onChanged?.();
    } catch (e) {
      toast.error(formatErr(e?.response?.data?.detail) || "We couldn't cancel that. Please message us.");
    } finally {
      acting.current = false;
      setBusyId("");
      load();
    }
  };

  if (!info) return null;
  if (!info.available && sessions.length === 0) return null;
  const orange = accentRgb("orange");

  return (
    <SectionCard accent="cyan" data-testid="portal-video-sessions">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[17px] font-bold text-shText"><i className="fas fa-video text-shSecondary mr-2" />Video help session</h3>
          <p className="text-[14px] text-shTextMuted mt-1">
            Stuck on something at home? Get a {info.duration_minutes}-minute video call with your trainer
            {Number(info.price) > 0 ? ` for ${money(info.price)}` : ""}.
          </p>
        </div>
        {info.available && (
          <PremiumButton variant="cyan" type="button" onClick={() => setBooking(true)} data-testid="portal-video-book">
            <i className="fas fa-plus" />Book a session
          </PremiumButton>
        )}
      </div>

      {sessions.length > 0 && (
        <div className="mt-4 space-y-2" data-testid="portal-video-list">
          {sessions.map((s) => {
            const waiting = s.state === "awaiting_payment";
            const missed = s.state === "needs_new_time";
            const busy = busyId === s.id;
            return (
              <div key={s.id} data-testid={`portal-video-row-${s.id}`} className="rounded-xl border border-shBorder p-3"
                   style={waiting || missed ? { borderColor: `rgba(${orange},0.45)` } : undefined}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[15px] font-bold text-shText">{s.date_label} at {formatTime12(s.time)}</p>
                    <p className="text-[14px] text-shTextMuted">{s.dog_name} · {s.duration_minutes} minutes</p>
                    <p className="text-[13px] mt-1" data-testid={`portal-video-status-${s.id}`}
                       style={{ color: waiting || missed ? `rgb(${orange})` : undefined }}>
                      {missed
                        ? "We missed you at this one. Pick a new time: there's no charge."
                        : waiting
                        ? `Not confirmed yet: ${money(s.price)} to pay. We're holding this time for a few minutes.`
                        : s.can_join
                          ? "It's time. Tap Join and we'll let you in."
                          : "Confirmed. The Join button turns on 30 minutes before your session."}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {waiting && s.pay && (
                      <PremiumButton variant="orange" type="button" disabled={busy} onClick={() => finishPaying(s)}
                                     data-testid={`portal-video-pay-${s.id}`}>
                        <i className="fas fa-credit-card" />{busy ? "Opening…" : `Pay ${money(s.price)}`}
                      </PremiumButton>
                    )}
                    {missed && (
                      <PremiumButton variant="orange" type="button" disabled={busy} onClick={() => setMoving(s)}
                                     data-testid={`portal-video-newtime-${s.id}`}>
                        <i className="fas fa-calendar-days" />Pick a new time
                      </PremiumButton>
                    )}
                    {!waiting && !missed && (s.can_join && s.join_url ? (
                      <PremiumButton as="a" variant="cyan" href={s.join_url} target="_blank" rel="noopener noreferrer"
                                     data-testid={`portal-video-join-${s.id}`}>
                        <i className="fas fa-video" />Join
                      </PremiumButton>
                    ) : (
                      <PremiumButton variant="secondary" type="button" disabled className="opacity-50 cursor-not-allowed"
                                     data-testid={`portal-video-join-${s.id}`}>
                        <i className="fas fa-video" />Join
                      </PremiumButton>
                    ))}
                    {!missed && s.can_move && (
                      <PremiumButton variant="ghost" type="button" disabled={busy} onClick={() => setMoving(s)}
                                     data-testid={`portal-video-move-${s.id}`}>
                        Move
                      </PremiumButton>
                    )}
                    {!missed && (
                      <PremiumButton variant="ghost" type="button" disabled={busy} onClick={() => cancel(s)}
                                     data-testid={`portal-video-cancel-${s.id}`}>
                        Cancel
                      </PremiumButton>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {moving && (
        <VideoMoveModal
          session={moving}
          maxDate={info.max_advance_days ? addDaysISO(todayISO(), Number(info.max_advance_days)) : ""}
          onClose={() => setMoving(null)}
          onMoved={() => { setMoving(null); load(); onChanged?.(); }}
        />
      )}
      {booking && (
        <VideoBookModal
          info={info}
          dogs={dogs}
          onClose={() => { setBooking(false); load(); }}
          onBooked={() => { load(); onChanged?.(); }}
        />
      )}
    </SectionCard>
  );
}
