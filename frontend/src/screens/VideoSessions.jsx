import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../lib/api";
import { useConfirm, usePromptDialog } from "../lib/useConfirm";
import PremiumButton from "../components/premium/PremiumButton";
import EmptyState from "../components/premium/EmptyState";
import { accentRgb } from "../components/premium/tokens";
import VideoScheduleModal from "../components/video/VideoScheduleModal";
import VideoSettingsModal from "../components/video/VideoSettingsModal";
import VideoMoveModal from "../components/video/VideoMoveModal";
import VideoClipModal from "../components/video/VideoClipModal";
import VideoNotesModal from "../components/video/VideoNotesModal";
import VideoReplyModal from "../components/video/VideoReplyModal";
import VideoTakePaymentModal from "../components/video/VideoTakePaymentModal";
import VideoReceiptModal from "../components/video/VideoReceiptModal";
import { payWord } from "../components/video/VideoPayFields";
import TemplatePicker from "../components/HomeworkTemplatePicker";
import {
  STAFF_SECTIONS, cancelMoneyLine, formatTime12, groupSessions, missedOutcome, refundNote, refundToast, settledBadge, stateBadge,
} from "../lib/videoSessions";

// Tints are inline rgba from the shared accent tokens: this app's theme colors
// are plain CSS variables, so Tailwind's "/40" opacity classes produce nothing.
function Badge({ tone = "neutral", children, testid }) {
  const rgb = accentRgb(tone);
  return (
    <span
      data-testid={testid}
      className="inline-flex items-center px-2 py-0.5 rounded-full text-[12px] font-bold"
      style={{ background: `rgba(${rgb},0.14)`, border: `1px solid rgba(${rgb},0.4)`, color: `rgb(${rgb})` }}
    >
      {children}
    </span>
  );
}

/**
 * Training → Video Sessions. Staff's whole view of video help sessions:
 * what is booked, the button that opens the call, and how each one ended.
 * A video session is never checked in or out — "Session done" closes it.
 *
 * `canAssignPractice` is false in the Employee Portal: assigning practice
 * from a template is an owner-login action on the server, so the button
 * would only ever fail there.
 */
export default function VideoSessions({ can = () => false, canAssignPractice = true }) {
  const confirm = useConfirm();
  const ask = usePromptDialog();
  const [moving, setMoving] = useState(null);
  const [watching, setWatching] = useState(null);     // the session whose clip is open
  const [writing, setWriting] = useState(null);       // the session whose notes are open
  const [assigning, setAssigning] = useState(null);   // { session, dogs }: practice being assigned from a session
  const [answering, setAnswering] = useState(null);   // the question being answered
  const [watchingQuestion, setWatchingQuestion] = useState(null);
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [info, setInfo] = useState(null);
  const [scheduling, setScheduling] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const [money, setMoney] = useState(null);           // { session, mode }: taking payment, or recording money given back
  const [receipt, setReceipt] = useState(null);       // the session whose desk-payment receipt is open
  const [busyId, setBusyId] = useState("");
  const acting = useRef(false);

  const load = useCallback(() => {
    api.get("/admin/video-sessions")
      .then((r) => { setData(r.data); setLoadError(""); })
      .catch((e) => setLoadError(formatErr(e.response?.data?.detail) || "Couldn't load video sessions."));
    api.get("/video-sessions/info").then((r) => setInfo(r.data)).catch(() => {});
  }, []);
  useEffect(() => { load(); }, [load]);

  // Back from Google's "allow this app" screen (Setup → Connect Google): the
  // server sends the browser here with how it went. Say so once, open Setup
  // so the owner sees the result, and take the note off the address.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get("meet");
    if (!outcome) return;
    if (outcome === "connected") toast.success("Google connected. Each new session now gets its own Meet link.");
    else toast.error(params.get("why") || "Google wasn't connected. Please try again.");
    setSettingUp(true);
    window.history.replaceState({}, "", window.location.pathname);
  }, []);

  // `done` is the toast: a sentence, or a function of what the server sent back.
  const act = async (session, run, done) => {
    if (acting.current) return;
    acting.current = true;
    setBusyId(session.id);
    try {
      const res = await run();
      toast.success(typeof done === "function" ? done(res?.data) : done);
      load();
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "That didn't go through. Please try again.");
      load();
    } finally {
      acting.current = false;
      setBusyId("");
    }
  };

  const markDone = async (s) => {
    const ok = await confirm({
      title: "Mark this session done?",
      body: `${s.dog_name} · ${s.client_name}, ${s.date_label} at ${formatTime12(s.time)}.
Use this once the call has happened.`,
      confirmText: "Session done",
      cancelText: "Not yet",
      tone: "info",
      icon: "fa-check",
    });
    if (ok) act(s, () => api.post(`/admin/video-sessions/${s.id}/done`), "Session marked done");
  };

  const cancel = async (s) => {
    const ok = await confirm({
      title: "Cancel this video session?",
      body: `${s.dog_name} · ${s.client_name}, ${s.date_label} at ${formatTime12(s.time)}.\n${cancelMoneyLine(s)}`,
      confirmText: "Cancel session",
      cancelText: "Keep it",
      tone: "danger",
    });
    if (ok) act(s, () => api.delete(`/bookings/${s.id}`), (data) => refundToast(data?.refund));
  };

  const didNotJoin = async (s) => {
    const ok = await confirm({
      title: "Client didn't join?",
      body: `${s.dog_name} · ${s.client_name}, ${s.date_label} at ${formatTime12(s.time)}.\n${missedOutcome(s)}`,
      confirmText: "They didn't join",
      cancelText: "Go back",
      tone: "warning",
    });
    if (ok) act(s, () => api.post(`/admin/video-sessions/${s.id}/missed`), "Marked as missed");
  };

  // The owner's call on a missed session. Always asks why: it is recorded.
  const OVERRIDE = {
    allow_new_time: { title: "Allow another new time?", done: "They can pick a new time", cta: "Allow new time" },
    forfeit: { title: "Forfeit this session now?", done: "Session forfeited", cta: "Forfeit" },
    // The money goes back by itself when it was paid online; the toast says how it went.
    refund: {
      title: "Refund this session?", cta: "Refund",
      done: (data) => refundToast({ state: data?.refund_state, amount: data?.refund_amount || data?.owed_back, in_person: Number(data?.owed_back) > 0 },
                                  { done: "Session closed" }),
    },
  };
  const overrideIt = async (s, action) => {
    const cfg = OVERRIDE[action];
    const reason = await ask({
      title: cfg.title,
      body: `${s.dog_name} · ${s.client_name}. Say why, so the record explains the decision.`,
      placeholder: "Reason",
      confirmText: cfg.cta,
    });
    if (reason === null || reason === undefined) return;
    if (!String(reason).trim()) { toast.error("Please say why."); return; }
    act(s, () => api.post(`/admin/video-sessions/${s.id}/override`, { action, reason: String(reason).trim() }), cfg.done);
  };

  // Practice is ordinary homework, assigned with the existing picker; the
  // session only remembers which homework came out of it.
  const assignPractice = async (s) => {
    try {
      const { data: dogs } = await api.get("/dogs/options");
      setAssigning({ session: s, dogs: (dogs || []).filter((d) => d.id === s.dog_id) });
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "Couldn't open the practice picker.");
    }
  };
  const practiceAssigned = async (session, homework) => {
    if (!homework?.id) { load(); return; }
    try {
      await api.post(`/admin/video-sessions/${session.id}/homework`, { homework_id: homework.id });
      toast.success("Practice assigned");
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "The practice was assigned, but couldn't be linked to this session.");
    }
    load();
  };

  const groups = groupSessions(data?.sessions);
  // There is a call link when one is saved in Setup, or when Google makes one per session.
  const hasLink = !!data?.join_url || !!data?.own_links;
  const canTakePayments = !!data?.can_take_payments;
  const owedBack = (data?.sessions || []).filter((s) => Number(s.owed_back) > 0);
  // "I need help" from clients: answer it, book them a session, or close it.
  const closeQuestion = async (q) => {
    const ok = await confirm({
      title: "Close this question without a written answer?",
      body: `${q.dog_name} · ${q.client_name}.\nUse this when you've already dealt with it another way (a call, in person). They are not emailed.`,
      confirmText: "Close question",
      cancelText: "Go back",
      tone: "warning",
    });
    if (ok) act(q, () => api.post(`/admin/video-questions/${q.id}/close`), "Question closed");
  };
  // `next.chargeReader`: it was booked to be paid on the card reader, so go straight there.
  const sessionBooked = async (booked, next) => {
    const question = scheduling?.question;
    setScheduling(false);
    if (next?.chargeReader && booked?.id) {
      setMoney({ session: booked, mode: "take", presetPay: next.pay || { method: "stripe_terminal" }, autoCharge: true });
    }
    if (question && booked?.id) {
      try {
        await api.post(`/admin/video-questions/${question.id}/session`, { booking_id: booked.id });
      } catch (e) {
        toast.error(formatErr(e.response?.data?.detail) || "The session is booked, but the question couldn't be marked answered. Close it by hand.");
      }
    }
    load();
  };

  const canSettings = can("settings");
  const questions = data?.questions || [];
  const waitingQuestions = questions.filter((q) => q.open);
  const answeredQuestions = questions.filter((q) => !q.open);
  const nothing = data && (data.sessions || []).length === 0 && questions.length === 0;

  return (
    <div className="space-y-4" data-testid="video-sessions">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[18px] font-bold text-shText">Video sessions</h2>
          <p className="text-[14px] text-shTextMuted">
            A call with a client from home.{info ? ` $${Number(info.price).toFixed(2)} for ${info.duration_minutes} minutes when a client books one.` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canSettings && (
            <PremiumButton variant="secondary" type="button" onClick={() => setSettingUp(true)} data-testid="video-open-settings">
              <i className="fas fa-gear" />Setup
            </PremiumButton>
          )}
          {can("clients_view") && (
            <PremiumButton type="button" onClick={() => setScheduling(true)} data-testid="video-open-schedule">
              <i className="fas fa-plus" />Schedule a session
            </PremiumButton>
          )}
        </div>
      </div>

      {data && !hasLink && (
        <div className="rounded-xl p-4 text-[14px] text-shText" data-testid="video-no-link"
             style={{ border: `1px solid rgba(${accentRgb("orange")},0.4)`, background: `rgba(${accentRgb("orange")},0.1)` }}>
          <p className="font-bold"><i className="fas fa-link mr-2 text-shAccent" />No call link saved yet</p>
          <p className="text-shTextMuted mt-1">
            Clients can't book or join until you save your Google Meet or Zoom link, or connect Google so each session gets its own.
            {canSettings ? " Open Setup to do either." : " Ask the owner to do it in Setup."}
          </p>
        </div>
      )}

      {data?.meet?.needs_reconnect && (
        <div className="rounded-xl p-4 text-[14px] text-shText" data-testid="video-meet-reconnect"
             style={{ border: `1px solid rgba(${accentRgb("orange")},0.4)`, background: `rgba(${accentRgb("orange")},0.1)` }}>
          <p className="font-bold"><i className="fas fa-plug-circle-xmark mr-2 text-shAccent" />Google needs connecting again</p>
          <p className="text-shTextMuted mt-1">
            New sessions are using your backup call link until then.
            {canSettings ? " Open Setup and press Connect Google." : " Ask the owner to reconnect it in Setup."}
          </p>
        </div>
      )}

      {owedBack.length > 0 && (
        <div className="rounded-xl p-4 text-[14px] text-shText" data-testid="video-owed-back"
             style={{ border: `1px solid rgba(${accentRgb("orange")},0.4)`, background: `rgba(${accentRgb("orange")},0.1)` }}>
          <p className="font-bold">
            <i className="fas fa-hand-holding-dollar mr-2 text-shAccent" />
            {owedBack.length === 1 ? "1 cancelled session has money to give back" : `${owedBack.length} cancelled sessions have money to give back`}
          </p>
          <p className="text-shTextMuted mt-1">
            {owedBack.map((s) => `${s.client_name} · $${Number(s.owed_back).toFixed(2)}`).join(", ")}. They paid in person, so the app
            can't send it back for you. Hand it back, then press "Money given back" on the session below.
          </p>
        </div>
      )}

      {loadError && <p className="text-[14px] text-red-400" data-testid="video-load-error">{loadError}</p>}
      {!data && !loadError && <p className="text-[14px] text-shTextMuted">Loading…</p>}

      {nothing && (
        <EmptyState
          icon="fa-video"
          accent="lime"
          title="No video sessions yet"
          description="Schedule one for a client, or wait for a client to book one from their portal."
          testId="video-empty"
        />
      )}

      {questions.length > 0 && (
        <section data-testid="video-questions">
          <h3 className="text-[13px] font-black uppercase tracking-widest text-shTextMuted">
            Questions from clients · {waitingQuestions.length} waiting
          </h3>
          <p className="text-[13px] text-shTextMuted mt-0.5">Sent with "I need help". Answer in writing, book them a session, or close it.</p>
          <div className="mt-2 space-y-2">
            {[...waitingQuestions, ...answeredQuestions].map((q) => {
              const busy = busyId === q.id;
              return (
                <div key={q.id} data-testid={`video-question-${q.id}`} className="rounded-xl border border-shBorder p-4"
                     style={{ background: "var(--sh-card-base)" }}>
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-[16px] font-bold text-shText">{q.dog_name} · {q.client_name}</p>
                    {q.open
                      ? <Badge tone="orange" testid={`video-question-state-${q.id}`}>Waiting for an answer</Badge>
                      : <Badge tone={q.answered ? "lime" : "neutral"} testid={`video-question-state-${q.id}`}>
                          {q.session_id ? "Session booked" : q.answered ? "Answered" : "Closed"}
                        </Badge>}
                  </div>
                  <p className="text-[13px] text-shTextMuted">Asked {String(q.created_at || "").slice(0, 10)}</p>
                  <p className="text-[15px] text-shText mt-2 whitespace-pre-wrap">{q.message}</p>
                  {q.reply && (
                    <p className="text-[14px] text-shText mt-2 whitespace-pre-wrap" data-testid={`video-question-reply-${q.id}`}>
                      <span className="text-shTextMuted">Your answer{q.replied_by_name ? ` (${q.replied_by_name})` : ""}: </span>{q.reply}
                      {q.suggest_session && <span className="text-shTextMuted"> · suggested a session</span>}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-2 mt-3">
                    {q.has_clip && (
                      <PremiumButton variant="secondary" type="button" onClick={() => setWatchingQuestion(q)} data-testid={`video-question-clip-${q.id}`}>
                        <i className="fas fa-circle-play" />Watch their video
                      </PremiumButton>
                    )}
                    <PremiumButton variant={q.open ? "primary" : "secondary"} type="button" disabled={busy}
                                   onClick={() => setAnswering(q)} data-testid={`video-question-answer-${q.id}`}>
                      <i className="fas fa-reply" />{q.reply ? "Edit answer" : "Answer"}
                    </PremiumButton>
                    {q.open && (
                      <>
                        <PremiumButton variant="secondary" type="button" disabled={busy}
                                       onClick={() => setScheduling({ question: q })} data-testid={`video-question-book-${q.id}`}>
                          <i className="fas fa-video" />Book them a free session
                        </PremiumButton>
                        <PremiumButton variant="ghost" type="button" disabled={busy} onClick={() => closeQuestion(q)}
                                       data-testid={`video-question-close-${q.id}`}>
                          Close
                        </PremiumButton>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {STAFF_SECTIONS.map((section) => {
        const rows = groups[section.key];
        if (!rows.length) return null;
        return (
          <section key={section.key} data-testid={`video-section-${section.key}`}>
            <h3 className="text-[13px] font-black uppercase tracking-widest text-shTextMuted">
              {section.title} · {rows.length}
            </h3>
            {section.hint && <p className="text-[13px] text-shTextMuted mt-0.5">{section.hint}</p>}
            <div className="mt-2 space-y-2">
              {rows.map((s) => {
                const badge = settledBadge(s);
                const ended = stateBadge(s);
                const live = s.status === "approved";
                const waiting = s.state === "needs_new_time";
                const settled = s.state === "confirmed" || waiting;
                const canFinish = live && settled && section.key !== "upcoming";
                const canMiss = live && s.state === "confirmed" && s.has_started;
                const canOverride = !!data?.can_make_free && ["needs_new_time", "forfeited", "missed"].includes(s.state);
                const busy = busyId === s.id;
                const moneyBack = refundNote(s);
                const unpaid = live && s.state === "awaiting_payment";
                return (
                  <div key={s.id} data-testid={`video-row-${s.id}`}
                       className="rounded-xl border border-shBorder p-4" style={{ background: "var(--sh-card-base)" }}>
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-[16px] font-bold text-shText truncate">{s.dog_name} · {s.client_name}</p>
                        <p className="text-[14px] text-shTextMuted">
                          {s.date_label} at {formatTime12(s.time)} · {s.duration_minutes} min
                        </p>
                        <div className="flex flex-wrap items-center gap-1.5 mt-2">
                          {ended && <Badge tone={ended.tone} testid={`video-state-${s.id}`}>{ended.label}</Badge>}
                          <Badge tone={badge.tone} testid={`video-settled-${s.id}`}>{badge.label}</Badge>
                          {s.missed_count > 0 && (
                            <span className="text-[13px] text-shTextMuted" data-testid={`video-missed-count-${s.id}`}>
                              Missed {s.missed_count === 1 ? "once" : `${s.missed_count} times`}
                            </span>
                          )}
                          {s.free && s.free_reason && <span className="text-[13px] text-shTextMuted">{s.free_reason}</span>}
                          {s.paid && s.paid_how && (
                            <span className="text-[13px] text-shTextMuted" data-testid={`video-paid-how-${s.id}`}>
                              {s.paid_how === "online" ? "Paid online"
                                : (s.paid_parts || []).length > 1
                                  ? `Paid by ${s.paid_parts.map((p) => `${payWord(p.method)} $${Number(p.amount).toFixed(2)}`).join(" + ")}`
                                  : `Paid by ${payWord(s.paid_how)}`}
                            </span>
                          )}
                          {s.dispute_status && (
                            <Badge tone={s.dispute_status === "won" ? "lime" : "danger"} testid={`video-dispute-${s.id}`}>
                              {s.dispute_status === "lost" ? "Card dispute lost" : s.dispute_status === "won" ? "Card dispute won"
                                : "Card payment disputed"}
                            </Badge>
                          )}
                          {live && s.own_link && (
                            <span className="text-[13px] text-shTextMuted" data-testid={`video-own-link-${s.id}`}>
                              <i className="fas fa-link mr-1" />Its own Meet link
                            </span>
                          )}
                        </div>
                        {moneyBack && (
                          <p className="text-[14px] font-bold mt-2" data-testid={`video-money-back-${s.id}`}
                             style={{ color: `rgb(${accentRgb(moneyBack.tone)})` }}>
                            {moneyBack.text}
                          </p>
                        )}
                        {s.notes && <p className="text-[14px] text-shText mt-2 whitespace-pre-wrap">{s.notes}</p>}
                        {(s.summary || s.staff_note) && (
                          <div className="mt-2 text-[14px] text-shText" data-testid={`video-writeup-${s.id}`}>
                            {s.summary && <p className="whitespace-pre-wrap"><span className="text-shTextMuted">Sent to client: </span>{s.summary}</p>}
                            {s.staff_note && <p className="whitespace-pre-wrap mt-1"><span className="text-shTextMuted">Staff note: </span>{s.staff_note}</p>}
                          </div>
                        )}
                        {(s.practice || []).length > 0 && (
                          <p className="text-[14px] text-shTextMuted mt-2" data-testid={`video-practice-${s.id}`}>
                            Practice assigned: <span className="text-shText">{s.practice.map((p) => p.title).join(", ")}</span>
                          </p>
                        )}
                        {(s.has_clip || s.receipt_id || s.state === "confirmed" || s.state === "needs_new_time" || s.state === "done") && (
                          <div className="flex flex-wrap items-center gap-2 mt-3">
                            {s.has_clip && (
                              <PremiumButton variant="secondary" type="button" onClick={() => setWatching(s)} data-testid={`video-clip-${s.id}`}>
                                <i className="fas fa-circle-play" />Watch their clip
                              </PremiumButton>
                            )}
                            {s.receipt_id && (
                              <PremiumButton variant="secondary" type="button" onClick={() => setReceipt(s)} data-testid={`video-receipt-${s.id}`}>
                                <i className="fas fa-receipt" />Receipt
                              </PremiumButton>
                            )}
                            {(s.state === "confirmed" || s.state === "needs_new_time" || s.state === "done") && (
                              <PremiumButton variant="secondary" type="button" onClick={() => setWriting(s)} data-testid={`video-notes-${s.id}`}>
                                <i className="fas fa-pen" />{s.summary || s.staff_note ? "Edit notes" : "Write notes"}
                              </PremiumButton>
                            )}
                            {s.state === "done" && canAssignPractice && (
                              <PremiumButton variant="secondary" type="button" onClick={() => assignPractice(s)} data-testid={`video-assign-${s.id}`}>
                                <i className="fas fa-book-open" />Assign practice
                              </PremiumButton>
                            )}
                          </div>
                        )}
                      </div>
                      {!live && Number(s.owed_back) > 0 && canTakePayments && (
                        <div className="flex flex-wrap items-center gap-2">
                          <PremiumButton type="button" disabled={busy} onClick={() => setMoney({ session: s, mode: "give_back" })}
                                         data-testid={`video-give-back-${s.id}`}>
                            <i className="fas fa-hand-holding-dollar" />Money given back
                          </PremiumButton>
                        </div>
                      )}
                      {!live && canOverride && (
                        <div className="flex flex-wrap items-center gap-2">
                          <PremiumButton variant="secondary" type="button" disabled={busy} onClick={() => overrideIt(s, "allow_new_time")}
                                         data-testid={`video-allow-${s.id}`}>
                            Allow a new time
                          </PremiumButton>
                          {s.paid && (
                            <PremiumButton variant="ghost" type="button" disabled={busy} onClick={() => overrideIt(s, "refund")}
                                           data-testid={`video-refund-${s.id}`}>
                              Refund
                            </PremiumButton>
                          )}
                        </div>
                      )}
                      {live && waiting && (
                        <div className="flex flex-wrap items-center gap-2">
                          <PremiumButton type="button" disabled={busy} onClick={() => setMoving(s)} data-testid={`video-move-${s.id}`}>
                            <i className="fas fa-calendar-days" />Pick a new time
                          </PremiumButton>
                          <PremiumButton variant="secondary" type="button" disabled={busy} onClick={() => markDone(s)} data-testid={`video-done-${s.id}`}>
                            It did happen
                          </PremiumButton>
                          {canOverride && s.paid && (
                            <>
                              <PremiumButton variant="ghost" type="button" disabled={busy} onClick={() => overrideIt(s, "forfeit")}
                                             data-testid={`video-forfeit-${s.id}`}>
                                Forfeit
                              </PremiumButton>
                              <PremiumButton variant="ghost" type="button" disabled={busy} onClick={() => overrideIt(s, "refund")}
                                             data-testid={`video-refund-${s.id}`}>
                                Refund
                              </PremiumButton>
                            </>
                          )}
                        </div>
                      )}
                      {live && !waiting && (
                        <div className="flex flex-wrap items-center gap-2">
                          {unpaid && canTakePayments && (
                            <PremiumButton type="button" disabled={busy} onClick={() => setMoney({ session: s, mode: "take" })}
                                           data-testid={`video-take-payment-${s.id}`}>
                              <i className="fas fa-cash-register" />Take payment
                            </PremiumButton>
                          )}
                          {unpaid ? null : s.join_url ? (
                            <PremiumButton as="a" variant="cyan" href={s.join_url} target="_blank" rel="noopener noreferrer"
                                           data-testid={`video-start-${s.id}`}>
                              <i className="fas fa-video" />Start call
                            </PremiumButton>
                          ) : (
                            <PremiumButton variant="secondary" type="button" disabled title="Save your call link in Setup first"
                                           data-testid={`video-start-${s.id}`} className="opacity-50 cursor-not-allowed">
                              <i className="fas fa-video" />Start call
                            </PremiumButton>
                          )}
                          {canFinish && (
                            <PremiumButton type="button" disabled={busy} onClick={() => markDone(s)} data-testid={`video-done-${s.id}`}>
                              <i className="fas fa-check" />Session done
                            </PremiumButton>
                          )}
                          {canMiss && (
                            <PremiumButton variant="secondary" type="button" disabled={busy} onClick={() => didNotJoin(s)}
                                           data-testid={`video-missed-${s.id}`}>
                              Client didn't join
                            </PremiumButton>
                          )}
                          {s.state === "confirmed" && (
                            <PremiumButton variant="ghost" type="button" disabled={busy} onClick={() => setMoving(s)}
                                           data-testid={`video-move-${s.id}`}>
                              Move
                            </PremiumButton>
                          )}
                          <PremiumButton variant="ghost" type="button" disabled={busy} onClick={() => cancel(s)} data-testid={`video-cancel-${s.id}`}>
                            Cancel
                          </PremiumButton>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}

      {scheduling && (
        <VideoScheduleModal
          canMakeFree={!!data?.can_make_free}
          canTakePayments={canTakePayments}
          price={info?.price}
          presetClientId={scheduling?.question?.client_id || ""}
          presetDogId={scheduling?.question?.dog_id || ""}
          defaultSettle={scheduling?.question && data?.can_make_free ? "free" : ""}
          onClose={() => setScheduling(false)}
          onCreated={sessionBooked}
        />
      )}
      {moving && (
        <VideoMoveModal
          session={moving}
          staff
          onClose={() => setMoving(null)}
          onMoved={() => { setMoving(null); load(); }}
        />
      )}
      {watching && <VideoClipModal session={watching} onClose={() => setWatching(null)} />}
      {watchingQuestion && <VideoClipModal question={watchingQuestion} onClose={() => setWatchingQuestion(null)} />}
      {answering && (
        <VideoReplyModal
          question={answering}
          onClose={() => setAnswering(null)}
          onSaved={() => { setAnswering(null); load(); }}
        />
      )}
      {writing && (
        <VideoNotesModal
          session={writing}
          onClose={() => setWriting(null)}
          onSaved={() => { setWriting(null); load(); }}
        />
      )}
      {assigning && (
        <TemplatePicker
          dogs={assigning.dogs}
          defaultDogId={assigning.session.dog_id}
          onClose={() => setAssigning(null)}
          onAssigned={(hw) => practiceAssigned(assigning.session, hw)}
        />
      )}
      {money && (
        <VideoTakePaymentModal
          session={money.session}
          mode={money.mode}
          presetPay={money.presetPay || null}
          autoCharge={!!money.autoCharge}
          onClose={() => { setMoney(null); load(); }}
          onDone={() => { setMoney(null); load(); }}
        />
      )}
      {receipt && <VideoReceiptModal session={receipt} onClose={() => setReceipt(null)} />}
      {settingUp && (
        <VideoSettingsModal
          onClose={() => setSettingUp(false)}
          onSaved={() => { setSettingUp(false); load(); }}
        />
      )}
    </div>
  );
}
