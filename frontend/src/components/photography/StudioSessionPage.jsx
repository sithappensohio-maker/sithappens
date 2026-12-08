import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { shortDate } from "../../lib/bookingBlocks";
import { PAY_WORDS, clientNames, feeBadge, money, petNames, statusTone, whenLabel } from "../../lib/photoStudio";
import { useConfirm, usePromptDialog } from "../../lib/useConfirm";
import { formatTime12 } from "../../lib/videoSessions";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";
import StatusBadge from "../premium/StatusBadge";
import VideoTakePaymentModal from "../video/VideoTakePaymentModal";
import StudioGalleries from "./StudioGalleries";
import StudioMoveSession from "./StudioMoveSession";

/**
 * One photography session: who, when, what they told us, whether the fee is
 * paid, and how far the photos have got.
 *
 * Two things are kept apart on purpose, as the server keeps them apart:
 * the FEE (unpaid / paid / waived / refunded) and the PHOTOS (confirmed ...
 * editing ... delivered). Changing one never changes the other.
 *
 * Everything shown is what the server sent back; every button sends one
 * decision and shows the server's answer (or its refusal, in its own words).
 */
const FIELD = "w-full bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none";
const HEAD = "text-[12px] font-black uppercase tracking-widest text-shTextMuted";
const STAGES = [["in_progress", "Photography in progress"], ["shoot_completed", "Shoot completed"], ["editing", "Editing"],
  ["ready_for_upload", "Ready for gallery upload"], ["gallery_uploaded", "Gallery uploaded"], ["gallery_delivered", "Gallery delivered"],
  ["completed", "Completed"]];
const EVENT_WORDS = { stage: "Status changed", fee_paid: "Fee paid", fee_waived: "Fee waived", notes: "Notes saved", deadline: "Gallery due date changed",
  questionnaire: "Questionnaire saved", gallery_attached: "Gallery added", gallery_published: "Gallery published",
  gallery_unpublished: "Gallery unpublished", gallery_removed: "Gallery removed", gallery_notified: "Customer emailed",
  fee_paid_credit: "Paid with a photo session credit", fee_credit_used: "Photo session credit used", fee_credit_returned: "Photo session credit given back" };
// The history never says "emailed" for an email that was only put in the queue.
const notifiedWord = (d) => (d?.waiting ? "Email to the customer put in the queue" : d?.again ? "Customer emailed again" : "Customer emailed");
// Emails about the session itself. Like a gallery's, one that is only waiting to go is never called "sent".
const EMAILS = { session_confirmation_emailed: "Booking confirmation", session_reminder_emailed: "Reminder",
  session_move_emailed: "New-time email", session_cancellation_emailed: "Cancellation email" };
const dayTime = (day, time) => `${shortDate(day)}${time ? ` at ${formatTime12(time)}` : ""}`;
/** What one line of the history says: [the bold words, the rest]. */
export function eventWords(ev) {
  const d = ev.detail || {};
  if (EMAILS[ev.kind]) return [`${EMAILS[ev.kind]} ${d.waiting ? "put in the queue" : "sent"}`, d.to ? `: ${d.to}` : ""];
  if (ev.kind === "session_moved") return ["Moved", `: ${dayTime(d.from_date, d.from_time)} to ${dayTime(d.date, d.time)}`];
  if (ev.kind === "gallery_notified") return [notifiedWord(d), d.title ? `: ${d.title}` : ""];
  if (ev.kind === "fee_credit_used") return [EVENT_WORDS.fee_credit_used, d.remaining > 0 ? `: ${money(d.remaining)} still to pay for the extra pets` : ""];
  if (ev.kind === "fee_credit_returned") return [EVENT_WORDS.fee_credit_returned, d.why ? `: ${d.why}` : ""];
  if (ev.kind === "fee_kept_late") return ["Cancelled late", `: ${money(d.kept)} of the fee kept, ${money(d.refund)} due back (less than ${d.notice_hours || 24} hours' notice)`];
  const rest = ev.kind === "stage" ? `: ${stageWord(d.to)}` : d.title ? `: ${d.title}` : d.amount ? `: ${money(d.amount)}` : "";
  return [EVENT_WORDS[ev.kind] || ev.kind, rest];
}
const MOVABLE = ["pending_confirmation", "confirmed"];
/** After a move: say whether the customer was told, from what the server recorded (newest first). */
export function movedWords(data) {
  const latest = (data?.timeline || []).find((e) => e.kind === "session_move_emailed" || e.kind === "session_moved");
  if (latest?.kind !== "session_move_emailed") return "Session moved. No email was sent to the customer.";
  return latest.detail?.waiting ? "Session moved. The email to the customer is in the queue." : "Session moved. The customer was emailed.";
}
const stageWord = (key) => (STAGES.find(([k]) => k === key) || [key, key || "following the booking"])[1];

function Block({ title, children, testid, action }) {
  return (
    <section className="rounded-xl border border-shBorder p-4 space-y-3" data-testid={testid}>
      <div className="flex items-center justify-between gap-3"><h3 className={HEAD}>{title}</h3>{action}</div>
      {children}
    </section>
  );
}

export default function StudioSessionPage({ bookingId, can = () => false, onClose, onChanged = () => {} }) {
  const promptDialog = usePromptDialog();
  const confirm = useConfirm();
  const [session, setSession] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [notes, setNotes] = useState("");
  const [due, setDue] = useState("");
  const [payMode, setPayMode] = useState("");       // "" | "take" | "give_back"
  const [moving, setMoving] = useState(false);      // the "new day and time" form is open
  const [questions, setQuestions] = useState([]);
  const [answers, setAnswers] = useState(null);     // null = reading; an object = being edited

  const show = useCallback((data) => { setSession(data); setNotes(data.notes || ""); setDue(data.deliver_by || ""); setError(""); }, []);
  useEffect(() => {
    api.get(`/admin/photography/sessions/${bookingId}`).then(({ data }) => show(data))
      .catch((e) => setError(formatErr(e.response?.data?.detail) || "We couldn't open this session."));
    api.get("/photography/questionnaire").then(({ data }) => setQuestions(data?.questions || [])).catch(() => {});
  }, [bookingId, show]);

  /** Send one change; show what the server now says, or why it refused. True when it saved. */
  const send = async (label, call, done) => {
    if (busy) return false;
    setBusy(label);
    let saved = false;
    try {
      const { data } = await call();
      show(data);
      onChanged();
      if (done) toast.success(typeof done === "function" ? done(data) : done);
      saved = true;
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "That didn't save. Please try again.");
    }
    setBusy("");
    return saved;
  };
  const base = `/admin/photography/sessions/${bookingId}`;
  const setStage = (stage, word) => send("stage", () => api.post(`${base}/stage`, { stage }), word);

  const waive = async () => {
    const reason = await promptDialog({ title: `Waive the ${money(session.fee.price)} session fee?`, tone: "warning", confirmText: "Waive the fee",
      body: "Nothing will be charged for this session. Say why (a reshoot, a gift...): it is kept on the session.", placeholder: "Reason" });
    if (!reason || !String(reason).trim()) return;
    // The fee routes answer with the fee alone; re-read the session so its timeline is current too.
    setBusy("waive");
    try {
      await api.post(`${base}/fee/waive`, { reason: String(reason).trim() });
      const { data } = await api.get(base);
      show(data); onChanged(); toast.success("Fee waived.");
    } catch (e) { toast.error(formatErr(e.response?.data?.detail) || "That didn't save. Please try again."); }
    setBusy("");
  };
  // One of the customer's prepaid photo session credits pays the session (extra pets still pay their fee).
  const payWithCredit = async () => {
    const offer = session.fee.use_credit;
    const rest = offer.remaining > 0 ? ` ${money(offer.remaining)} for the extra pet will still be owed.` : " Nothing more will be owed for the session.";
    if (!(await confirm({ title: "Use a photo session credit?", tone: "warning", confirmText: "Use 1 credit",
      body: `This customer has ${offer.available} photo session credit${offer.available === 1 ? "" : "s"}. One pays ${money(offer.covers)} of this session's fee.${rest} If the session is cancelled, the credit goes back.` }))) return;
    setBusy("credit");
    try {
      await api.post(`${base}/fee/credit`);
      const { data } = await api.get(base);
      show(data); onChanged(); toast.success(offer.remaining > 0 ? `Credit used. ${money(offer.remaining)} still to pay.` : "Paid with a photo session credit.");
    } catch (e) { toast.error(formatErr(e.response?.data?.detail) || "That didn't save. Please try again."); }
    setBusy("");
  };
  /** Read the session again (a gallery change moves its status and adds to its history). */
  const reload = useCallback(async () => {
    try { const { data } = await api.get(`/admin/photography/sessions/${bookingId}`); show(data); } catch { /* what is on screen stays */ }
    onChanged();
  }, [bookingId, show, onChanged]);
  const afterMoney = async () => { setPayMode(""); await reload(); };

  if (!session) {
    return (
      <ModalSurface title="Photography session" onClose={onClose} maxWidth="max-w-3xl" testId="photo-session-page">
        {error ? <p className="text-[15px] text-red-300" role="alert">{error}</p> : <p className="text-[14px] text-shTextMuted"><i className="fas fa-spinner fa-spin mr-2" />Loading…</p>}
      </ModalSurface>
    );
  }

  const fee = session.fee || { applies: false };
  const feeWord = feeBadge(fee.state);
  const closed = ["canceled", "no_show"].includes(session.status);
  const canMove = MOVABLE.includes(session.status) && !session.holding && can("photo_sessions") && can("booking_edit");
  const q = session.questionnaire || { answers: {}, marketing_consent: {} };
  const payFor = { id: bookingId, price: fee.price, owed_back: fee.owed_back, paid_how: fee.paid_how,
    dog_name: petNames(session), client_name: clientNames(session), date_label: shortDate(session.date), time: session.time };

  return (
    <>
      <ModalSurface title={`${petNames(session) || "Session"} · ${session.service_name}`} onClose={onClose} maxWidth="max-w-3xl" testId="photo-session-page">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2" data-testid="photo-session-summary">
            <StatusBadge tone={statusTone(session.status)} data-testid="photo-session-status">{session.status_label}</StatusBadge>
            {feeWord.label && <StatusBadge tone={feeWord.tone} data-testid="photo-session-fee-badge">{feeWord.label}</StatusBadge>}
            {session.overdue && <StatusBadge tone="error">Gallery overdue</StatusBadge>}
            {session.rescheduled && <StatusBadge tone="info">Rescheduled{session.rescheduled_from ? ` from ${shortDate(session.rescheduled_from)}` : ""}</StatusBadge>}
            {canMove && !moving && (
              <button type="button" className="ml-auto text-[13px] font-bold underline text-shText min-h-[44px]" onClick={() => setMoving(true)} data-testid="photo-session-move-open">
                <i className="fas fa-calendar-day mr-1" /> Move to another time
              </button>
            )}
          </div>
          {canMove && moving && (
            <StudioMoveSession session={session} busy={busy === "move"} onCancel={() => setMoving(false)}
                               onMove={(date, time) => send("move", () => api.post(`${base}/move`, { date, time }), movedWords).then((saved) => saved && setMoving(false))} />
          )}
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-[15px]">
            {[["When", whenLabel(session)], ["Customer", clientNames(session) || "—"], ["Pets", petNames(session) || "—"],
              ["Length", session.duration_minutes ? `${session.duration_minutes} minutes` : "—"]].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3 border-b border-shBorder/60 py-1.5"><dt className="text-shTextMuted">{k}</dt><dd className="text-shText font-bold text-right">{v}</dd></div>
            ))}
          </dl>

          {fee.applies && (
            <Block title="Session fee" testid="photo-session-fee">
              <p className="text-[15px] text-shText">
                <span className="font-black">{money(fee.full_price ?? fee.price)}</span> for {fee.pets} pet{fee.pets === 1 ? "" : "s"} ·{" "}
                {fee.state === "paid" ? `paid ${PAY_WORDS[fee.paid_how] ? `by ${PAY_WORDS[fee.paid_how].toLowerCase()}` : ""}${fee.paid_by_name ? `, taken by ${fee.paid_by_name}` : ""}`
                  : fee.state === "waived" ? `waived${fee.waived_reason ? `: ${fee.waived_reason}` : ""}${fee.waived_by_name ? ` (${fee.waived_by_name})` : ""}`
                  : fee.state === "refunded" ? "refunded"
                  : fee.hold_until ? "the client is paying online right now" : fee.pay_when === "online" ? "not paid yet (pays online)" : "not paid yet (pays at the session)"}
              </p>
              {fee.credit_value > 0 && (
                <p className="text-[14px] text-shText" data-testid="photo-session-credit">
                  <i className="fas fa-ticket text-shAccent mr-2" />1 photo session credit used: it pays <span className="font-bold">{money(fee.credit_value)}</span>
                  {fee.state === "unpaid" ? <>, and <span className="font-bold">{money(fee.price)}</span> is still to pay.</> : "."}
                </p>
              )}
              {fee.credit_returned && <p className="text-[14px] text-shText" data-testid="photo-session-credit-returned"><i className="fas fa-ticket text-shAccent mr-2" />The photo session credit went back to the customer.</p>}
              {fee.kept_amount > 0 && (
                <p className="text-[14px] text-shText" data-testid="photo-session-kept">
                  <i className="fas fa-clock text-shOrange mr-2" />Cancelled with less than {fee.kept_notice_hours || 24} hours&apos; notice: <span className="font-bold">{money(fee.kept_amount)} kept</span>
                  {fee.refund_state === "kept" ? ", nothing refunded." : `, ${money(fee.refund_amount)} ${fee.state === "refunded" ? "refunded" : "to go back"}.`}
                </p>
              )}
              {fee.refund_state === "pending" && <p className="text-[14px] text-shTextMuted">The refund is on its way back to the card.</p>}
              {fee.owed_back > 0 && <p className="text-[14px] text-shOrange font-bold" data-testid="photo-session-owed-back">{money(fee.owed_back)} still has to be handed back to the customer.</p>}
              <div className="flex flex-wrap gap-2">
                {fee.state === "unpaid" && !closed && can("take_payments") && (
                  <PremiumButton variant="orange" type="button" onClick={() => setPayMode("take")} data-testid="photo-session-take-payment"><i className="fas fa-cash-register" /> Take payment</PremiumButton>
                )}
                {fee.state === "unpaid" && !closed && fee.use_credit && can("take_payments") && (
                  <PremiumButton variant="secondary" type="button" disabled={busy === "credit"} onClick={payWithCredit} data-testid="photo-session-use-credit">
                    <i className="fas fa-ticket" /> Use a session credit ({fee.use_credit.available} left)
                  </PremiumButton>
                )}
                {fee.state === "unpaid" && !closed && can("pricing") && (
                  <PremiumButton variant="secondary" type="button" disabled={busy === "waive"} onClick={waive} data-testid="photo-session-waive">Waive the fee</PremiumButton>
                )}
                {fee.owed_back > 0 && can("take_payments") && (
                  <PremiumButton variant="orange" type="button" onClick={() => setPayMode("give_back")} data-testid="photo-session-give-back">Money given back</PremiumButton>
                )}
              </div>
            </Block>
          )}

          <Block title="Photos" testid="photo-session-production">
            <p className="text-[15px] text-shText">Now: <span className="font-black">{session.status_label}</span></p>
            {!closed && (
              <div className="flex flex-wrap items-center gap-2">
                {session.next_stage && (
                  <PremiumButton variant="orange" type="button" disabled={!!busy} onClick={() => setStage(session.next_stage, `Now: ${session.next_stage_label}`)} data-testid="photo-session-advance">
                    <i className="fas fa-forward" /> Mark as {session.next_stage_label.toLowerCase()}
                  </PremiumButton>
                )}
                <label className="text-[13px] text-shTextMuted flex items-center gap-2">or set it to
                  <select value={session.stage || ""} disabled={!!busy} onChange={(e) => setStage(e.target.value, "Status changed.")}
                          className="bg-[var(--sh-card-base)] border border-shBorder rounded-md px-2 min-h-[44px] text-shText text-[14px]" data-testid="photo-session-stage">
                    <option value="">Follow the booking</option>
                    {STAGES.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                  </select>
                </label>
              </div>
            )}
            <div className="flex flex-wrap items-end gap-2">
              <label className={`${HEAD} block`}>Gallery due
                <input type="date" value={due} onChange={(e) => setDue(e.target.value)} disabled={closed} className={`${FIELD} mt-1 min-h-[44px]`} data-testid="photo-session-due" />
              </label>
              <PremiumButton variant="secondary" type="button" disabled={!!busy || closed || due === (session.deliver_by || "")}
                             onClick={() => send("due", () => api.put(`${base}/deadline`, { deliver_by: due || null }), "Due date saved.")} data-testid="photo-session-due-save">Save date</PremiumButton>
              {session.deliver_by_set && (
                <PremiumButton variant="ghost" type="button" disabled={!!busy} onClick={() => send("due", () => api.put(`${base}/deadline`, { deliver_by: null }), "Back to the usual date.")} data-testid="photo-session-due-reset">Use the usual date</PremiumButton>
              )}
            </div>
          </Block>

          <StudioGalleries session={session} bookingId={bookingId} canEdit={can("photo_galleries")} closed={closed} onReload={reload} />

          <Block title="Checklist" testid="photo-session-checklist">
            {(session.checklist || []).length === 0 && <p className="text-[14px] text-shTextMuted">No checklist steps. Add some in Settings.</p>}
            {(session.checklist || []).map((item) => (
              <label key={item.key} className="flex items-start gap-3 min-h-[44px] cursor-pointer">
                <input type="checkbox" className="mt-1 w-5 h-5 shrink-0" checked={!!item.done} disabled={!!busy}
                       onChange={(e) => send("check", () => api.post(`${base}/checklist`, { key: item.key, done: e.target.checked }))} data-testid={`photo-session-check-${item.key}`} />
                <span className="text-[15px] text-shText">{item.label}{item.done && item.done_by ? <span className="text-[12px] text-shTextMuted"> · {item.done_by}</span> : null}</span>
              </label>
            ))}
          </Block>

          <Block title="What they told us" testid="photo-session-questionnaire"
                 action={!closed && !answers && <button type="button" className="text-[13px] font-bold underline text-shText min-h-[44px]" onClick={() => setAnswers({ ...q.answers })} data-testid="photo-session-answers-edit">{q.answered ? "Edit" : "Fill in"}</button>}>
            {!answers && !q.answered && <p className="text-[14px] text-shTextMuted">Not filled in yet.</p>}
            {!answers && q.answered && (
              <dl className="space-y-2 text-[15px]">
                {questions.map((item) => {
                  const value = q.answers?.[item.key];
                  const text = item.kind === "yes_no" ? (value === true ? "Yes" : value === false ? "No" : "") : (value || "");
                  return text ? <div key={item.key}><dt className="text-[13px] text-shTextMuted">{item.label}</dt><dd className="text-shText whitespace-pre-wrap">{text}</dd></div> : null;
                })}
              </dl>
            )}
            {answers && (
              <div className="space-y-3">
                {questions.map((item) => (
                  <label key={item.key} className="block text-[14px] font-bold text-shText">{item.label}
                    {item.kind === "yes_no" ? (
                      <select value={answers[item.key] === true ? "yes" : answers[item.key] === false ? "no" : ""} className={`${FIELD} mt-1 min-h-[44px]`}
                              onChange={(e) => setAnswers((a) => ({ ...a, [item.key]: e.target.value === "yes" ? true : e.target.value === "no" ? false : null }))} data-testid={`photo-session-answer-${item.key}`}>
                        <option value="">Not said</option><option value="yes">Yes</option><option value="no">No</option>
                      </select>
                    ) : (
                      <textarea rows={2} maxLength={600} value={answers[item.key] || ""} className={`${FIELD} mt-1 font-normal`}
                                onChange={(e) => setAnswers((a) => ({ ...a, [item.key]: e.target.value }))} data-testid={`photo-session-answer-${item.key}`} />
                    )}
                  </label>
                ))}
                <div className="flex flex-wrap gap-2">
                  <PremiumButton variant="orange" type="button" disabled={!!busy}
                                 onClick={() => send("answers", () => api.put(`${base}/questionnaire`, answers), "Answers saved.").then((saved) => saved && setAnswers(null))} data-testid="photo-session-answers-save">Save answers</PremiumButton>
                  <PremiumButton variant="ghost" type="button" onClick={() => setAnswers(null)}>Cancel</PremiumButton>
                </div>
              </div>
            )}
            <p className="text-[14px] text-shText" data-testid="photo-session-consent">
              <span className="font-black">Marketing use of the photos: </span>
              {q.marketing_consent?.given ? `yes${q.marketing_consent.by_name ? `, given by ${q.marketing_consent.by_name}` : ""}` : "no consent given"}
            </p>
          </Block>

          <Block title="Photographer's notes (staff only)" testid="photo-session-notes">
            <textarea rows={3} maxLength={4000} value={notes} onChange={(e) => setNotes(e.target.value)} className={FIELD} data-testid="photo-session-notes-input" />
            <PremiumButton variant="secondary" type="button" disabled={!!busy || notes === (session.notes || "")}
                           onClick={() => send("notes", () => api.put(`${base}/notes`, { notes }), "Notes saved.")} data-testid="photo-session-notes-save">Save notes</PremiumButton>
          </Block>

          <Block title="What happened" testid="photo-session-timeline">
            {(session.timeline || []).length === 0 && <p className="text-[14px] text-shTextMuted">Nothing yet.</p>}
            <ul className="space-y-1.5">
              {(session.timeline || []).map((ev, i) => (
                <li key={`${ev.at}-${i}`} className="text-[14px] text-shText">
                  <span className="font-bold">{eventWords(ev)[0]}</span>{eventWords(ev)[1]}
                  <span className="text-shTextMuted"> · {ev.by_name || "the system"} · {new Date(ev.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>
                </li>
              ))}
            </ul>
          </Block>
        </div>
      </ModalSurface>

      {payMode && (
        <VideoTakePaymentModal
          session={payFor}
          mode={payMode}
          endpoints={{ take: `${base}/fee/pay`, giveBack: `${base}/fee/money-given-back` }}
          copy={{
            take: `The session fee is ${money(fee.price)}. Taking it here marks the fee paid. It does not include digital images or prints.`,
            giveBack: `They paid ${money(fee.owed_back)} and the session was cancelled. Hand it back, then record it here: it comes off today's income.`,
            paid: "Fee paid.",
          }}
          onClose={() => setPayMode("")}
          onDone={afterMoney}
        />
      )}
    </>
  );
}
