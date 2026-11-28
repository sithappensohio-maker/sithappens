import { useEffect, useRef, useState } from "react";
import { api, formatErr } from "../../lib/api";
import { clipProblem, clipUploadBase, formatBytes, uploadClip } from "../../lib/videoClipUpload";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";

/**
 * "I need help": a client tells the trainer what is going on with their dog,
 * optionally with one video of it. The question is sent first (so it is
 * never lost to a failed upload), then the video goes up with a progress
 * bar. The trainer answers in writing, or books them a session.
 */
export default function VideoQuestionModal({ info, dogs = [], onClose, onSent }) {
  const [dogId, setDogId] = useState(dogs.length === 1 ? dogs[0].id : "");
  const [message, setMessage] = useState("");
  const [file, setFile] = useState(null);
  const [fileError, setFileError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pct, setPct] = useState(null);       // null until the video starts going up
  const [error, setError] = useState("");
  const [sent, setSent] = useState(null);     // the question once it is saved
  const [videoFailed, setVideoFailed] = useState(false);
  const sending = useRef(false);
  const stop = useRef(false);

  useEffect(() => { if (!dogId && dogs.length === 1) setDogId(dogs[0].id); }, [dogs, dogId]);

  const pick = (f) => {
    const problem = f ? clipProblem(f, info?.clip_max_bytes) : "";
    setFileError(problem);
    setFile(problem ? null : f || null);
  };

  const sendVideo = async (question) => {
    setPct(0);
    stop.current = false;
    try {
      await uploadClip(clipUploadBase("question", question.id), file, {
        onProgress: (fraction) => setPct(Math.round(fraction * 100)),
        shouldStop: () => stop.current,
      });
      setVideoFailed(false);
      return true;
    } catch (e) {
      setVideoFailed(true);
      setError(e?.name === "ClipUploadStopped"
        ? "Your question was sent, without the video."
        : `Your question was sent, but the video didn't finish uploading. ${formatErr(e?.response?.data?.detail) || "Check your connection and try the video again."}`);
      return false;
    } finally {
      setPct(null);
    }
  };

  const submit = async () => {
    if (sending.current) return;
    if (!sent && (!dogId || message.trim().length < 10)) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      let question = sent;
      if (!question) {
        const { data } = await api.post("/portal/video-questions", { dog_id: dogId, message: message.trim() });
        question = data;
        setSent(data);
        onSent?.(data);
      }
      if (file && !(await sendVideo(question))) return;   // stay open: they can try the video again or close
      onClose?.("sent");
    } catch (e) {
      setError(formatErr(e?.response?.data?.detail) || "That didn't go through. Please try again.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const uploading = pct !== null;
  const ready = sent ? !!file : (dogId && message.trim().length >= 10);

  return (
    <ModalSurface
      title="I need help"
      onClose={uploading ? undefined : () => onClose?.(sent ? "sent" : "")}
      maxWidth="max-w-lg"
      testId="video-question-modal"
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          {uploading ? (
            <PremiumButton variant="ghost" type="button" onClick={() => { stop.current = true; }} data-testid="video-question-stop">
              Stop the video
            </PremiumButton>
          ) : (
            <PremiumButton variant="ghost" type="button" disabled={busy} onClick={() => onClose?.(sent ? "sent" : "")}
                           data-testid="video-question-cancel">
              {sent ? "Done" : "Not now"}
            </PremiumButton>
          )}
          <PremiumButton type="button" disabled={!ready || busy} onClick={submit} data-testid="video-question-send">
            <i className="fas fa-paper-plane" />
            {uploading ? `Uploading… ${pct}%` : busy ? "Sending…" : sent ? "Try the video again" : file ? "Send with video" : "Send"}
          </PremiumButton>
        </div>
      )}
    >
      <div className="space-y-4">
        <p className="text-[15px] text-shText">
          Tell us what's going on. Your trainer will answer here and by email, or suggest a video session if it needs one.
        </p>

        {!sent && (
          <>
            <div>
              <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest" htmlFor="video-question-dog">Which dog?</label>
              {dogs.length === 0 ? (
                <p className="text-[14px] text-shTextMuted mt-1" data-testid="video-question-no-dogs">Add your dog to your account first, then come back.</p>
              ) : (
                <select id="video-question-dog" value={dogId} onChange={(e) => setDogId(e.target.value)} data-testid="video-question-dog"
                        className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none">
                  <option value="">Choose a dog…</option>
                  {dogs.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
              )}
            </div>
            <div>
              <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest" htmlFor="video-question-message">What's happening?</label>
              <textarea id="video-question-message" rows={5} maxLength={4000} value={message} onChange={(e) => setMessage(e.target.value)}
                        placeholder="What does your dog do, when does it happen, and what have you tried?"
                        data-testid="video-question-message"
                        className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none" />
            </div>
          </>
        )}
        {sent && (
          <p className="text-[15px] text-shText" data-testid="video-question-sent">
            <i className="fas fa-circle-check text-shPrimary mr-2" />Your question has been sent.
          </p>
        )}

        <div>
          <p className="text-[13px] font-black text-shTextMuted uppercase tracking-widest">A video of it (optional)</p>
          {file ? (
            <p className="text-[14px] text-shText mt-1" data-testid="video-question-file">
              <i className="fas fa-film mr-2" />{file.name} ({formatBytes(file.size)})
              {!uploading && !busy && (
                <button type="button" onClick={() => pick(null)} data-testid="video-question-file-clear"
                        className="ml-3 underline text-shTextMuted">Remove</button>
              )}
            </p>
          ) : (
            <p className="text-[14px] text-shTextMuted mt-1">
              A few minutes at most{info?.clip_max_bytes ? ` (up to ${formatBytes(info.clip_max_bytes)})` : ""}. It helps a lot to see it.
            </p>
          )}
          {!uploading && !(sent && !videoFailed) && (
            <label className="inline-flex items-center gap-2 mt-2 px-4 py-3 min-h-[44px] rounded-md border border-shBorder text-[14px] font-bold text-shText cursor-pointer">
              <i className="fas fa-film" />{file ? "Pick a different video" : "Add a video"}
              <input type="file" accept="video/*" className="sr-only" disabled={busy} data-testid="video-question-file-input"
                     onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; pick(f); }} />
            </label>
          )}
          {fileError && <p className="text-[14px] text-red-400 mt-2" role="alert" data-testid="video-question-file-error">{fileError}</p>}
          {uploading && (
            <div className="mt-2" data-testid="video-question-progress">
              <div className="h-2 rounded-full overflow-hidden" style={{ background: "var(--sh-border)" }}
                   role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label="Video upload progress">
                <div className="h-full rounded-full transition-all" style={{ width: `${pct}%`, background: "var(--sh-primary)" }} />
              </div>
              <p className="text-[13px] text-shTextMuted mt-1">Keep this page open until it finishes. A long video can take a few minutes.</p>
            </div>
          )}
        </div>

        {error && <p className="text-[14px] text-red-400" role="alert" data-testid="video-question-error">{error}</p>}
      </div>
    </ModalSurface>
  );
}
