import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { useConfirm } from "../../lib/useConfirm";
import { formatTime12, refundToast } from "../../lib/videoSessions";
import SectionCard from "../premium/SectionCard";
import PremiumButton from "../premium/PremiumButton";
import { accentRgb } from "../premium/tokens";
import VideoBookModal, { payForVideoSession } from "./VideoBookModal";
import VideoMoveModal from "./VideoMoveModal";
import VideoClipModal from "./VideoClipModal";
import VideoQuestionModal from "./VideoQuestionModal";
import { addDaysISO, todayISO } from "../../lib/date";
import { clipProblem, clipUploadBase, formatBytes, uploadClip } from "../../lib/videoClipUpload";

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
export default function PortalVideoSessions({ dogs = [], onChanged, onSessions }) {
  const confirm = useConfirm();
  const [info, setInfo] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [past, setPast] = useState([]);
  const [questions, setQuestions] = useState([]);   // "I need help" questions this client has sent
  const [asking, setAsking] = useState(false);
  const [watchingQuestion, setWatchingQuestion] = useState(null);
  const [watching, setWatching] = useState(null);
  const [uploadingId, setUploadingId] = useState("");
  const [uploadPct, setUploadPct] = useState(0);   // how much of the clip has gone up, 0-100
  const stopUpload = useRef(false);
  const [booking, setBooking] = useState(false);   // false, or { dogId } while the book form is open
  const [moving, setMoving] = useState(null);
  const [busyId, setBusyId] = useState("");
  const payKeys = useRef({}); // one checkout key per session, so a retry resumes it
  const acting = useRef(false);
  // Kept in a ref so a new function from the parent never restarts the loading effect.
  const onSessionsRef = useRef(onSessions);
  useEffect(() => { onSessionsRef.current = onSessions; }, [onSessions]);

  const load = useCallback(() => {
    api.get("/video-sessions/info").then((r) => setInfo(r.data)).catch(() => setInfo(null));
    api.get("/portal/video-sessions")
      .then((r) => {
        setSessions(r.data?.sessions || []); setPast(r.data?.past || []); setQuestions(r.data?.questions || []);
        onSessionsRef.current?.(r.data?.sessions || []);   // the banner at the top of Home shows the next one
      })
      .catch(() => {});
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
      const { data } = await api.delete(`/bookings/${s.id}`);
      toast.success(refundToast(data?.refund, { client: true }));   // says where their money is
      onChanged?.();
    } catch (e) {
      toast.error(formatErr(e?.response?.data?.detail) || "We couldn't cancel that. Please message us.");
    } finally {
      acting.current = false;
      setBusyId("");
      load();
    }
  };

  // One video of the problem, for the trainer to watch before the call. The
  // client picks one file and sees one progress bar; lib/videoClipUpload.js
  // sends it in pieces behind that.
  // `kind` "question": the video goes on a question the client already sent
  // (they thought of it afterwards, or the first try failed).
  const attachClip = async (s, file, kind = "session") => {
    if (!file || uploadingId) return;
    const problem = clipProblem(file, info?.clip_max_bytes);
    if (problem) { toast.error(problem); return; }
    const forQuestion = kind === "question";
    stopUpload.current = false;
    setUploadPct(0);
    setUploadingId(forQuestion ? `q:${s.id}` : s.id);
    try {
      await uploadClip(forQuestion ? clipUploadBase("question", s.id) : s.id, file, {
        onProgress: (fraction) => setUploadPct(Math.round(fraction * 100)),
        shouldStop: () => stopUpload.current,
      });
      toast.success(forQuestion ? "Video added to your question." : "Video added. Your trainer will watch it before the call.");
    } catch (e) {
      if (e?.name === "ClipUploadStopped") toast("Upload stopped. Nothing was added.");
      else toast.error(formatErr(e?.response?.data?.detail) || "The video didn't finish uploading. Check your connection and try again.");
    } finally {
      setUploadingId("");
      setUploadPct(0);
      load();
    }
  };

  const removeClip = async (s) => {
    if (uploadingId) return;
    setUploadingId(s.id);
    try {
      await api.delete(`/portal/video-sessions/${s.id}/clip`);
    } catch (e) {
      toast.error(formatErr(e?.response?.data?.detail) || "We couldn't remove that clip.");
    } finally {
      setUploadingId("");
      load();
    }
  };

  if (!info) return null;
  if (!info.available && sessions.length === 0 && past.length === 0 && questions.length === 0) return null;
  const orange = accentRgb("orange");

  // The progress bar while a video is going up, or the button that picks
  // one. `key` is what uploadingId holds for this thing; `tid` names it in
  // test ids. One upload at a time across the whole card.
  const uploader = (key, tid, hasClip, onFile) => (uploadingId === key ? (
    <div className="mt-2" data-testid={`portal-video-clip-progress-${tid}`}>
      <div className="flex items-center justify-between gap-3 text-[14px] text-shText">
        <span>Uploading… {uploadPct}%</span>
        <PremiumButton variant="ghost" type="button" onClick={() => { stopUpload.current = true; }}
                       data-testid={`portal-video-clip-stop-${tid}`}>Stop</PremiumButton>
      </div>
      <div className="h-2 rounded-full overflow-hidden" style={{ background: "var(--sh-border)" }}
           role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={uploadPct}
           aria-label="Video upload progress">
        <div className="h-full rounded-full transition-all" style={{ width: `${uploadPct}%`, background: "var(--sh-primary)" }} />
      </div>
      <p className="text-[13px] text-shTextMuted mt-1">Keep this page open until it finishes. A long video can take a few minutes.</p>
    </div>
  ) : (
    <label className={`inline-flex items-center gap-2 mt-2 px-4 py-3 min-h-[44px] rounded-md border border-shBorder text-[14px] font-bold text-shText ${uploadingId ? "opacity-50" : "cursor-pointer"}`}>
      <i className="fas fa-film" />
      {hasClip ? "Replace video" : "Add a video"}
      <input type="file" accept="video/*" className="sr-only" disabled={!!uploadingId}
             data-testid={`portal-video-clip-input-${tid}`}
             onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; onFile(f); }} />
    </label>
  ));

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
          <div className="flex flex-wrap items-center gap-2">
            <PremiumButton variant="cyan" type="button" onClick={() => setBooking({ dogId: "" })} data-testid="portal-video-book">
              <i className="fas fa-plus" />Book a session
            </PremiumButton>
            <PremiumButton variant="secondary" type="button" onClick={() => setAsking(true)} data-testid="portal-video-ask">
              <i className="fas fa-circle-question" />I need help
            </PremiumButton>
          </div>
        )}
      </div>
      {info.available && (
        <p className="text-[13px] text-shTextMuted mt-2">
          Not sure you need a full session? Tap "I need help", tell us what's going on, and your trainer will answer.
        </p>
      )}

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
                          : s.join_url
                            ? "Confirmed. Tap Join at your session time and we'll let you in."
                            : "Confirmed. We'll send you the call link before your session."}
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
                    {/* The call link is given as soon as the session is confirmed (the
                        email has it too); the call's waiting room handles anyone early. */}
                    {!waiting && !missed && (s.join_url ? (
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
                {s.summary && (
                  <p className="text-[14px] text-shText mt-3 whitespace-pre-wrap" data-testid={`portal-video-summary-${s.id}`}>
                    <span className="text-shTextMuted">From your trainer: </span>{s.summary}
                  </p>
                )}
                {(s.state === "confirmed" || missed) && (
                  <div className="mt-3 pt-3 border-t border-shBorder" data-testid={`portal-video-clip-${s.id}`}>
                    {s.has_clip ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[14px] text-shText">
                          <i className="fas fa-circle-check text-shPrimary mr-2" />Video attached: {s.clip_filename}
                          {s.clip_size_bytes ? ` (${formatBytes(s.clip_size_bytes)})` : ""}
                        </span>
                        <PremiumButton variant="ghost" type="button" onClick={() => setWatching(s)} data-testid={`portal-video-clip-watch-${s.id}`}>Watch</PremiumButton>
                        <PremiumButton variant="ghost" type="button" disabled={!!uploadingId} onClick={() => removeClip(s)}
                                       data-testid={`portal-video-clip-remove-${s.id}`}>Remove</PremiumButton>
                      </div>
                    ) : (
                      <p className="text-[14px] text-shTextMuted">
                        Want your trainer to see the problem first? Add one video, a few minutes at most
                        {info.clip_max_bytes ? ` (up to ${formatBytes(info.clip_max_bytes)})` : ""}.
                      </p>
                    )}
                    {uploader(s.id, s.id, s.has_clip, (f) => attachClip(s, f))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {questions.length > 0 && (
        <div className="mt-5" data-testid="portal-video-questions">
          <p className="text-[13px] font-black uppercase tracking-widest text-shTextMuted">Your questions</p>
          <div className="mt-2 space-y-2">
            {questions.map((q) => (
              <div key={q.id} data-testid={`portal-video-question-${q.id}`} className="rounded-xl border border-shBorder p-3">
                <p className="text-[14px] text-shTextMuted">{q.dog_name} · asked {String(q.created_at || "").slice(0, 10)}</p>
                <p className="text-[15px] text-shText mt-1 whitespace-pre-wrap">{q.message}</p>
                {q.has_clip && (
                  <p className="text-[14px] text-shTextMuted mt-2">
                    <i className="fas fa-film mr-2" />Video sent: {q.clip_filename}
                    <button type="button" onClick={() => setWatchingQuestion(q)} data-testid={`portal-video-question-watch-${q.id}`}
                            className="ml-3 underline text-shText">Watch</button>
                  </p>
                )}
                {/* Still waiting for an answer: a video can be added now (they
                    thought of it afterwards, or the first upload failed). Once
                    it is answered the server refuses one, so none is offered. */}
                {q.open && uploader(`q:${q.id}`, `question-${q.id}`, q.has_clip, (f) => attachClip(q, f, "question"))}
                <div className="mt-2" data-testid={`portal-video-question-status-${q.id}`}>
                  {q.reply ? (
                    <p className="text-[15px] text-shText whitespace-pre-wrap"><span className="text-shTextMuted">Our answer: </span>{q.reply}</p>
                  ) : q.session ? null : q.open ? (
                    <p className="text-[14px]" style={{ color: `rgb(${orange})` }}>We've got it. Your trainer will answer here and by email.</p>
                  ) : (
                    <p className="text-[14px] text-shTextMuted">We followed up with you about this one directly.</p>
                  )}
                  {q.session && (
                    <p className="text-[15px] text-shText mt-1">
                      <i className="fas fa-video text-shSecondary mr-2" />We booked you a video session for {q.session.date_label} at {q.session.time_label}.
                    </p>
                  )}
                  {q.reply && q.suggest_session && !q.session && info.available && (
                    <PremiumButton variant="cyan" type="button" className="mt-2" onClick={() => setBooking({ dogId: q.dog_id })}
                                   data-testid={`portal-video-question-book-${q.id}`}>
                      <i className="fas fa-plus" />Book a session
                    </PremiumButton>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {past.length > 0 && (
        <div className="mt-5" data-testid="portal-video-past">
          <p className="text-[13px] font-black uppercase tracking-widest text-shTextMuted">Past sessions</p>
          <div className="mt-2 space-y-2">
            {past.map((p) => (
              <div key={p.id} data-testid={`portal-video-past-${p.id}`} className="rounded-xl border border-shBorder p-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[15px] font-bold text-shText">{p.date_label} at {formatTime12(p.time)}</p>
                    <p className="text-[14px] text-shTextMuted">{p.dog_name}</p>
                  </div>
                  {info.available && (
                    <PremiumButton variant="secondary" type="button" onClick={() => setBooking({ dogId: p.dog_id })}
                                   data-testid={`portal-video-again-${p.id}`}>
                      <i className="fas fa-rotate-right" />Book another
                    </PremiumButton>
                  )}
                </div>
                {p.summary
                  ? <p className="text-[14px] text-shText mt-2 whitespace-pre-wrap"><span className="text-shTextMuted">From your trainer: </span>{p.summary}</p>
                  : <p className="text-[14px] text-shTextMuted mt-2">Your trainer hasn't written this one up yet.</p>}
                {(p.practice || []).length > 0 && (
                  <p className="text-[14px] text-shTextMuted mt-2">
                    Practice to do: <span className="text-shText">{p.practice.map((x) => x.title).join(", ")}</span>. It's with your practice in this portal.
                  </p>
                )}
              </div>
            ))}
          </div>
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
      {watching && <VideoClipModal session={watching} onClose={() => setWatching(null)} />}
      {watchingQuestion && <VideoClipModal question={watchingQuestion} onClose={() => setWatchingQuestion(null)} />}
      {asking && (
        <VideoQuestionModal
          info={info}
          dogs={dogs}
          onSent={() => load()}
          onClose={(result) => {
            setAsking(false);
            if (result === "sent") toast.success("Sent. Your trainer will answer here and by email.");
            load();
          }}
        />
      )}
      {booking && (
        <VideoBookModal
          info={info}
          dogs={dogs}
          defaultDogId={booking.dogId}
          onClose={() => { setBooking(false); load(); }}
          onBooked={() => { load(); onChanged?.(); }}
        />
      )}
    </SectionCard>
  );
}
