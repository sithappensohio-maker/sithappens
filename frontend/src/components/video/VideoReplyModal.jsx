import { useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";

/**
 * Staff answer a client's "I need help" question in writing. The client
 * sees the answer in their portal and gets it by email the first time.
 * Ticking the box adds a "book a video session" invitation under it.
 */
export default function VideoReplyModal({ question, onClose, onSaved }) {
  const [text, setText] = useState(question.reply || "");
  const [suggest, setSuggest] = useState(!!question.suggest_session);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);

  const save = async () => {
    if (!text.trim() || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const { data } = await api.post(`/admin/video-questions/${question.id}/reply`, { text: text.trim(), suggest_session: suggest });
      toast.success(question.reply ? "Answer updated" : "Answer sent");
      onSaved?.(data);
    } catch (e) {
      toast.error(formatErr(e?.response?.data?.detail) || "Couldn't send the answer.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <ModalSurface
      title={question.reply ? "Edit your answer" : "Answer this question"}
      onClose={onClose}
      maxWidth="max-w-lg"
      testId="video-reply-modal"
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <PremiumButton variant="ghost" type="button" onClick={onClose} data-testid="video-reply-cancel">Cancel</PremiumButton>
          <PremiumButton type="button" disabled={!text.trim() || busy} onClick={save} data-testid="video-reply-save">
            {busy ? "Sending…" : question.reply ? "Save answer" : "Send answer"}
          </PremiumButton>
        </div>
      )}
    >
      <p className="text-[14px] text-shTextMuted">{question.dog_name} · {question.client_name}</p>
      <p className="text-[15px] text-shText mt-2 whitespace-pre-wrap" data-testid="video-reply-question">{question.message}</p>
      <div className="mt-4">
        <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest" htmlFor="video-reply-text">Your answer</label>
        <textarea id="video-reply-text" rows={6} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)}
                  placeholder="What to try, step by step." data-testid="video-reply-text"
                  className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none" />
        <p className="text-[13px] text-shTextMuted mt-1">
          {question.reply ? "They'll see the new wording in their portal. It isn't emailed again." : "They'll see this in their portal and get it by email."}
        </p>
      </div>
      <label className="flex items-start gap-3 mt-4 text-[15px] text-shText cursor-pointer">
        <input type="checkbox" checked={suggest} onChange={(e) => setSuggest(e.target.checked)} data-testid="video-reply-suggest"
               className="w-5 h-5 mt-0.5 accent-shPrimary" />
        <span>Suggest they book a video session<span className="block text-[13px] text-shTextMuted">Adds a "Book a session" button under your answer.</span></span>
      </label>
    </ModalSurface>
  );
}
