import { useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { formatTime12 } from "../../lib/videoSessions";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";
import VideoSlotPicker from "./VideoSlotPicker";

/**
 * Give a video session a new day and time. Never a charge, never a miss.
 * `staff` picks the endpoint; the server decides what is allowed (a client
 * needs notice unless the session is waiting for a new time after a miss).
 */
export default function VideoMoveModal({ session, staff = false, maxDate = "", onClose, onMoved }) {
  const [when, setWhen] = useState({ date: "", time: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  const afterMiss = !!session.needs_new_time;

  const submit = async () => {
    if (!when.date || !when.time || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const url = staff ? `/admin/video-sessions/${session.id}/move` : `/portal/video-sessions/${session.id}/move`;
      const { data } = await api.post(url, { date: when.date, time: when.time });
      toast.success(`Moved to ${data.date_label} at ${formatTime12(data.time)}`);
      onMoved?.(data);
    } catch (e) {
      setError(formatErr(e?.response?.data?.detail) || "That didn't go through. Please try again.");
      if (e?.response?.status === 409) setWhen((w) => ({ ...w, time: "" }));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <ModalSurface
      title={afterMiss ? "Pick a new time" : "Move this video session"}
      onClose={onClose}
      maxWidth="max-w-lg"
      testId="video-move-modal"
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <PremiumButton variant="ghost" type="button" onClick={onClose} data-testid="video-move-cancel">Not now</PremiumButton>
          <PremiumButton type="button" disabled={!when.date || !when.time || busy} onClick={submit} data-testid="video-move-save">
            {busy ? "Saving…" : afterMiss ? "Book this time" : "Move session"}
          </PremiumButton>
        </div>
      )}
    >
      <div className="space-y-4">
        <p className="text-[15px] text-shText" data-testid="video-move-intro">
          {session.dog_name}{staff && session.client_name ? ` · ${session.client_name}` : ""}
          {afterMiss
            ? `. The session on ${session.date_label} at ${formatTime12(session.time)} was missed. There is no charge for the new time.`
            : `. Now ${session.date_label} at ${formatTime12(session.time)}. There is no charge to move it.`}
        </p>
        <VideoSlotPicker date={when.date} time={when.time} onChange={setWhen} testid="video-move-slots" maxDate={maxDate} />
        {error && <p className="text-[14px] text-red-400" role="alert" data-testid="video-move-error">{error}</p>}
      </div>
    </ModalSurface>
  );
}
