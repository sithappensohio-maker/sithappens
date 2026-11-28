import { formatTime12 } from "../../lib/videoSessions";
import NeonEdge from "../premium/NeonEdge";
import PremiumButton from "../premium/PremiumButton";
import { accentRgb } from "../premium/tokens";

// The one session a client most needs to see: one that needs them to act
// (missed and waiting for a new time, or booked but not paid for) comes
// before one that is simply coming up.
export function nextVideoSession(sessions) {
  const live = (sessions || []).filter((s) => ["needs_new_time", "awaiting_payment", "confirmed"].includes(s.state));
  return live.find((s) => s.state === "needs_new_time")
    || live.find((s) => s.state === "awaiting_payment")
    || live[0]
    || null;
}

/**
 * The client's next video session, at the TOP of their Home page.
 *
 * Owner's test, 2026-11-28: the session was only in a card at the bottom of
 * a long Home page, so after booking there was nothing in the portal that
 * looked like "here is your meeting". This is that: when it is, and the
 * button that opens the call. Anything more (pay, move, add a video) is the
 * full card further down, which "Details" scrolls to.
 */
export default function PortalVideoSessionBanner({ sessions, onDetails }) {
  const s = nextVideoSession(sessions);
  if (!s) return null;
  const when = `${s.date_label} at ${formatTime12(s.time)}`;
  const urgent = s.state !== "confirmed";
  const rgb = accentRgb(urgent ? "orange" : "cyan");

  return (
    <NeonEdge accentRgb={rgb} intensity="standard" className="p-4 sm:p-5 mb-4 sm:mb-6" data-testid="portal-video-banner">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[13px] font-black uppercase tracking-widest" style={{ color: `rgb(${rgb})` }}>
            <i className="fas fa-video mr-2" />
            {s.state === "needs_new_time" ? "Video session: pick a new time"
              : s.state === "awaiting_payment" ? "Video session: not confirmed yet"
              : s.can_join ? "Your video session is starting" : "Your video session"}
          </p>
          <p className="text-[18px] font-bold text-shText mt-1" data-testid="portal-video-banner-when">
            {s.state === "needs_new_time" ? `We missed you on ${when}` : when}
          </p>
          <p className="text-[14px] text-shTextMuted mt-0.5" data-testid="portal-video-banner-note">
            {s.state === "needs_new_time" ? `With ${s.dog_name}. Pick a new time: there's no charge.`
              : s.state === "awaiting_payment" ? `With ${s.dog_name}. Pay to confirm it: we're holding the time for a few minutes.`
              : s.join_url
                ? `With ${s.dog_name}, from home. Tap Join at your session time and we'll let you in.`
                : `With ${s.dog_name}, from home. We'll send you the call link before your session.`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {s.state === "confirmed" && s.join_url && (
            <PremiumButton as="a" variant="cyan" href={s.join_url} target="_blank" rel="noopener noreferrer"
                           data-testid="portal-video-banner-join">
              <i className="fas fa-video" />Join the call
            </PremiumButton>
          )}
          <PremiumButton variant={urgent ? "orange" : "secondary"} type="button" onClick={onDetails} data-testid="portal-video-banner-details">
            {s.state === "needs_new_time" ? "Pick a new time" : s.state === "awaiting_payment" ? "Finish booking" : "Details"}
          </PremiumButton>
        </div>
      </div>
    </NeonEdge>
  );
}
