import { useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { formatTime12 } from "../../lib/videoSessions";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";

const areaClass = "w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none";
const labelClass = "text-[13px] font-black text-shTextMuted uppercase tracking-widest";

/**
 * The trainer's write-up of a video session. Two boxes on purpose: what the
 * client is sent (their portal, and an email the first time), and a note
 * only staff ever see. Both also go on the client's Communication Log.
 */
export default function VideoNotesModal({ session, onClose, onSaved }) {
  const [summary, setSummary] = useState(session.summary || "");
  const [staffNote, setStaffNote] = useState(session.staff_note || "");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const firstSend = !session.summary && summary.trim();

  const save = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const { data } = await api.post(`/admin/video-sessions/${session.id}/notes`, {
        summary: summary.trim(), staff_note: staffNote.trim(),
      });
      toast.success("Notes saved");
      onSaved?.(data);
    } catch (e) {
      toast.error(formatErr(e?.response?.data?.detail) || "Couldn't save the notes.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <ModalSurface
      title="Session notes"
      onClose={onClose}
      maxWidth="max-w-lg"
      testId="video-notes-modal"
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <PremiumButton variant="ghost" type="button" onClick={onClose} data-testid="video-notes-cancel">Cancel</PremiumButton>
          <PremiumButton type="button" disabled={busy} onClick={save} data-testid="video-notes-save">
            {busy ? "Saving…" : firstSend ? "Save and send to client" : "Save notes"}
          </PremiumButton>
        </div>
      )}
    >
      <p className="text-[14px] text-shTextMuted mb-4">
        {session.dog_name} · {session.client_name}, {session.date_label} at {formatTime12(session.time)}
      </p>
      <div className="space-y-4">
        <div>
          <label className={labelClass} htmlFor="video-notes-summary">For the client</label>
          <textarea id="video-notes-summary" rows={5} maxLength={4000} value={summary} onChange={(e) => setSummary(e.target.value)}
                    placeholder="What you covered and what to practise." data-testid="video-notes-summary" className={areaClass} />
          <p className="text-[13px] text-shTextMuted mt-1">
            They see this in their portal. It is emailed to them the first time you save it.
          </p>
        </div>
        <div>
          <label className={labelClass} htmlFor="video-notes-staff">Staff only</label>
          <textarea id="video-notes-staff" rows={3} maxLength={4000} value={staffNote} onChange={(e) => setStaffNote(e.target.value)}
                    placeholder="Anything the client shouldn't read." data-testid="video-notes-staff" className={areaClass} />
          <p className="text-[13px] text-shTextMuted mt-1">Never shown to the client. Both boxes go on their Communication Log.</p>
        </div>
      </div>
    </ModalSurface>
  );
}
