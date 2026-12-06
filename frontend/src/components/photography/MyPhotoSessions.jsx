import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { shortDate } from "../../lib/bookingBlocks";
import { money, rememberSessionBeingPaid, forgetSessionBeingPaid } from "../../lib/photoSessionFee";
import { whenLabel } from "../../lib/photoStudio";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";
import SectionCard from "../premium/SectionCard";
import StatusBadge from "../premium/StatusBadge";
import { payForVideoSession as payAtShopCheckout } from "../video/VideoBookModal";
import { petsInWords } from "./MyPhotoGalleries";

/**
 * "My Sessions": the signed-in client's own photography sessions.
 *
 * Everything shown is what the server said (GET /portal/photography/sessions):
 * the state and its sentence, the fee, where the photos are. Two things are
 * kept apart, as the server keeps them apart: the FEE (paid or not) and the
 * PHOTOS (photographed, being edited, gallery ready).
 *
 * Pay goes to the same card page as booking does. The amount is asked from
 * the server again at that moment, never taken from what is on screen.
 */
const FIELD = "w-full bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none";
const TONE = { holding: "warning", pending: "warning", confirmed: "success", in_studio: "special", photographed: "info", editing: "info",
  gallery_ready: "success", gallery_closed: "info", done: "info", date_passed: "warning", canceled: "error", no_show: "error" };
const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "");

/** One sentence about the fee, or "" when the session has none. */
export function feeWords(fee, state) {
  if (!fee || !fee.applies) return "";
  const price = money(fee.price);
  if (fee.state === "paid") return `Session fee ${price}: paid.`;
  if (fee.state === "waived") return "No session fee to pay.";
  if (fee.state === "refunded") return `Session fee ${money(fee.refund_amount || fee.paid_amount || fee.price)}: refunded.`;
  if (state === "canceled" || state === "no_show") return "";
  if (state === "holding") return `Session fee ${price}: not paid yet.${fee.hold_until ? ` We're holding your time until ${clock(fee.hold_until)}.` : ""}`;
  if (fee.pay_when === "at_session") return `Session fee ${price}: pay when you arrive.`;
  return `Session fee ${price}: not paid yet.`;
}

function Steps({ progress }) {
  return (
    <ol className="flex items-start gap-1 mt-3" data-testid="my-session-progress" aria-label="Where your photos are">
      {progress.steps.map((s, i) => (
        <li key={s.key} className="flex-1 min-w-0" aria-current={s.current ? "step" : undefined}>
          <div className="flex items-center gap-1">
            <span className={`grid place-items-center w-7 h-7 rounded-full text-[12px] font-black shrink-0 border-2 ${s.done ? "bg-shPrimary border-shPrimary text-black" : s.current ? "border-shAccent text-shAccent" : "border-shBorder text-shTextMuted"}`}>
              {s.done ? <i className="fas fa-check" /> : i + 1}
            </span>
            {i < progress.steps.length - 1 && <span className={`h-0.5 flex-1 ${s.done ? "bg-shPrimary" : "bg-shBorder"}`} />}
          </div>
          <p className={`text-[13px] mt-1 pr-1 ${s.current || s.done ? "text-shText font-bold" : "text-shTextMuted"}`}>{s.label}</p>
        </li>
      ))}
    </ol>
  );
}

function QuestionnaireModal({ session, onClose, onSaved }) {
  const [questions, setQuestions] = useState(null);
  const [consentText, setConsentText] = useState("");
  const [answers, setAnswers] = useState({});
  const [consent, setConsent] = useState(false);
  const [consentWas, setConsentWas] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const at = `/portal/photography/sessions/${session.booking_id}/questionnaire`;

  useEffect(() => {
    let off = false;
    Promise.all([api.get("/photography/questionnaire"), api.get(at)])
      .then(([q, mine]) => {
        if (off) return;
        setQuestions(q.data?.questions || []);
        setConsentText(q.data?.consent_text || "");
        setAnswers({ ...(mine.data?.answers || {}) });
        setConsent(!!mine.data?.marketing_consent?.given);
        setConsentWas(!!mine.data?.marketing_consent?.given);
      })
      .catch((e) => { if (!off) setError(formatErr(e.response?.data?.detail) || "We couldn't open your answers. Please try again."); });
    return () => { off = true; };
  }, [at]);

  const save = async () => {
    setSaving(true);
    try {
      // Consent is only sent when the box was changed: saying nothing leaves it as it was.
      await api.put(at, { ...answers, ...(consent !== consentWas ? { marketing_consent: consent } : {}) });
      toast.success("Your answers are saved.");
      onSaved();
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "That didn't save. Please try again.");
      setSaving(false);
    }
  };

  return (
    <ModalSurface title="About your pet and your photos" onClose={onClose} maxWidth="max-w-2xl" testId="my-session-questionnaire">
      {error && <p className="text-[15px] text-red-300" role="alert">{error}</p>}
      {!error && !questions && <p className="text-[14px] text-shTextMuted"><i className="fas fa-spinner fa-spin mr-2" />Loading…</p>}
      {!error && questions && (
        <div className="space-y-4">
          <p className="text-[14px] text-shTextMuted">These help us photograph {petsInWords(session.pets) || "your pet"} safely and get the pictures you want. Answer what you can.</p>
          {questions.map((q) => (
            <div key={q.key}>
              <label className="text-[14px] font-bold text-shText" htmlFor={`my-q-${q.key}`}>{q.label}</label>
              {q.kind === "yes_no" ? (
                <div className="flex gap-2 mt-1" role="group" aria-label={q.label}>
                  {[[true, "Yes"], [false, "No"]].map(([value, word]) => (
                    <button key={word} type="button" aria-pressed={answers[q.key] === value} data-testid={`my-q-${q.key}-${word.toLowerCase()}`}
                            onClick={() => setAnswers((a) => ({ ...a, [q.key]: a[q.key] === value ? null : value }))}
                            className={`min-h-[44px] px-5 rounded border-2 text-[14px] font-black ${answers[q.key] === value ? "border-shAccent bg-shAccent/10 text-shText" : "border-shBorder text-shTextMuted"}`}>{word}</button>
                  ))}
                </div>
              ) : (
                <textarea id={`my-q-${q.key}`} rows={2} maxLength={600} value={answers[q.key] || ""} data-testid={`my-q-${q.key}`}
                          onChange={(e) => setAnswers((a) => ({ ...a, [q.key]: e.target.value }))} className={`${FIELD} mt-1`} />
              )}
            </div>
          ))}
          {consentText && (
            <label className="flex items-start gap-3 p-3 rounded-lg border border-shBorder cursor-pointer">
              <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-1 w-5 h-5 shrink-0" data-testid="my-q-consent" />
              <span className="text-[14px] text-shText"><span className="font-black">Optional. </span>{consentText}</span>
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            <PremiumButton variant="orange" type="button" disabled={saving} onClick={save} data-testid="my-q-save">{saving ? "Saving…" : "Save my answers"}</PremiumButton>
            <PremiumButton variant="ghost" type="button" onClick={onClose}>Cancel</PremiumButton>
          </div>
        </div>
      )}
    </ModalSurface>
  );
}

function SessionCard({ session, onReload, onManage }) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const payKey = useRef(null);
  const fee = session.fee || {};
  const ahead = session.when === "upcoming";
  const words = feeWords(fee, session.state);

  const pay = async () => {
    setBusy(true);
    try {
      // The amount and the line come from the server now, not from this card.
      const { data } = await api.get(`/portal/photography/sessions/${session.booking_id}/fee`);
      if (!data?.pay) { toast.success(data?.state === "paid" ? "This session is already paid for." : "There is nothing to pay for this session."); setBusy(false); onReload(); return; }
      rememberSessionBeingPaid(session.booking_id);
      await payAtShopCheckout(data.pay, payKey);      // leaves for the card page
    } catch (e) {
      forgetSessionBeingPaid();
      toast.error(formatErr(e.response?.data?.detail) || "We couldn't open the card page. Please try again.");
      setBusy(false);
      onReload();
    }
  };

  return (
    <SectionCard accent={session.state === "gallery_ready" ? "lime" : "orange"} intensity={ahead ? "standard" : "subtle"} className="flex flex-col" data-testid={`my-session-${session.booking_id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-shText font-black text-[17px] tracking-tight break-words">{session.service_name}</p>
        <StatusBadge tone={TONE[session.state] || "info"} data-testid="my-session-state">{session.state_label}</StatusBadge>
      </div>
      <p className="text-[15px] text-shText mt-1" data-testid="my-session-when">
        <i className="fas fa-calendar-day text-shAccent mr-2" />{whenLabel(session)}{session.duration_minutes && ahead ? ` · ${session.duration_minutes} min` : ""}
      </p>
      {(petsInWords(session.pets) || session.location) && (
        <p className="text-[14px] text-shTextMuted mt-0.5">
          {[petsInWords(session.pets), ahead && session.location ? session.location : ""].filter(Boolean).join(" · ")}
        </p>
      )}
      <p className="text-[14px] text-shText mt-2" data-testid="my-session-detail">{session.state_detail}</p>

      {session.progress && <Steps progress={session.progress} />}
      {session.gallery_expected_by && <p className="text-[14px] text-shTextMuted mt-2" data-testid="my-session-expected">We aim to have your gallery ready by <span className="text-shText font-bold">{shortDate(session.gallery_expected_by)}</span>.</p>}
      {session.gallery_running_late && <p className="text-[14px] text-shTextMuted mt-2" data-testid="my-session-late">Your gallery is taking a little longer than planned. We&apos;ll email you the moment it&apos;s ready.</p>}

      {words && <p className="text-[14px] text-shText mt-2" data-testid="my-session-fee"><i className="fas fa-receipt text-shAccent mr-2" />{words}</p>}
      {fee.refund_state === "pending" && <p className="text-[14px] text-shTextMuted mt-1">Your refund is on its way back to your card.</p>}
      {fee.refund_state === "manual" && <p className="text-[14px] text-shTextMuted mt-1">We&apos;re arranging your refund and will be in touch.</p>}

      {session.prep_instructions && (
        <div className="mt-3 rounded-lg border border-shBorder p-3" data-testid="my-session-prep">
          <p className="text-[12px] font-black uppercase tracking-widest text-shTextMuted mb-1">Before your session</p>
          <p className="text-[14px] text-shText whitespace-pre-wrap">{session.prep_instructions}</p>
        </div>
      )}
      {session.cancellation_policy && (
        <p className="text-[13px] text-shTextMuted mt-2 whitespace-pre-wrap" data-testid="my-session-policy"><span className="font-bold">Changing or cancelling: </span>{session.cancellation_policy}</p>
      )}

      <div className="flex flex-wrap gap-2 mt-3">
        {fee.can_pay_online && (
          <PremiumButton variant={session.state === "holding" || fee.pay_when !== "at_session" ? "orange" : "secondary"} type="button" disabled={busy} onClick={pay} data-testid="my-session-pay">
            <i className={`fas ${busy ? "fa-spinner fa-spin" : "fa-credit-card"}`} />
            {busy ? "Opening the card page…" : session.state === "holding" ? `Pay ${money(fee.price)} to book` : fee.pay_when === "at_session" ? `Pay ${money(fee.price)} now instead` : `Pay ${money(fee.price)}`}
          </PremiumButton>
        )}
        {session.questionnaire?.can_edit && (
          <PremiumButton variant="secondary" type="button" onClick={() => setAsking(true)} data-testid="my-session-questions">
            <i className="fas fa-clipboard-list" /> {session.questionnaire.answered ? "Change my answers" : "Tell us about your pet"}
          </PremiumButton>
        )}
        {ahead && session.state !== "holding" && onManage && (
          <PremiumButton variant="ghost" type="button" onClick={onManage} data-testid="my-session-manage">Change or cancel</PremiumButton>
        )}
      </div>
      {fee.can_pay_online && <p className="text-[12px] text-shTextMuted mt-2">The session fee doesn&apos;t include digital images or prints. You choose those from your gallery afterwards.</p>}

      {asking && <QuestionnaireModal session={session} onClose={() => setAsking(false)} onSaved={() => { setAsking(false); onReload(); }} />}
    </SectionCard>
  );
}

/** Short answers to what customers ask. The numbers and the fee wording are the studio's own. */
export function PhotoFaq({ studio }) {
  const days = Number(studio?.gallery_days || 0);
  const items = [
    ["What does the session fee cover?", studio?.fee_notice || "The session fee covers your session, the photographer's time, editing and a private online gallery. Digital images, prints and other products are bought separately from your gallery."],
    ["When will my photos be ready?", `${days ? `Usually within ${days} days of your session` : "A little while after your session"}. We'll email you when your gallery is ready, and it will appear at the top of this page.`],
    ["How do I see and order my photos?", "Your gallery opens on Pixieset, our gallery partner, in a new tab. There you can pick favourites and order digital images, prints and other products. Photo orders are placed and paid for on Pixieset, not in this app."],
    ["How do I pay the session fee?", "Some sessions are paid online when you book; others are paid when you arrive. Each of your sessions on this page says which, and shows a Pay button when there is something to pay online."],
    ["Can I change or cancel a session?", "Yes. Use your bookings on the portal home, or message us. If a session you've paid for is cancelled before it happens, the session fee is refunded."],
  ];
  return (
    <div data-testid="photography-faq">
      <p className="text-[12px] font-bold uppercase tracking-[0.3em] text-shAccent mb-3"><i className="fas fa-circle-question mr-1.5" />Good to know</p>
      <div className="space-y-2">
        {items.map(([q, a]) => (
          <details key={q} className="rounded-xl border border-shBorder px-4" style={{ background: "var(--sh-card-base)" }}>
            <summary className="min-h-[48px] flex items-center cursor-pointer text-[15px] font-bold text-shText">{q}</summary>
            <p className="text-[14px] text-shTextMuted leading-relaxed pb-4">{a}</p>
          </details>
        ))}
      </div>
    </div>
  );
}

const PAST_SHOWN = 3;

export default function MyPhotoSessions({ refreshKey = 0, onManage = null, onStudio = () => {} }) {
  const [data, setData] = useState(null);     // null = loading
  const [failed, setFailed] = useState(false);
  const [allPast, setAllPast] = useState(false);

  // Held in a ref so a parent passing a new function each render can't restart the load.
  const tellStudio = useRef(onStudio);
  tellStudio.current = onStudio;
  const load = useCallback(() => api.get("/portal/photography/sessions")
    .then(({ data: d }) => { setData(d || { upcoming: [], past: [] }); setFailed(false); tellStudio.current(d?.studio || null); })
    .catch(() => { setFailed(true); }), []);
  useEffect(() => { load(); }, [load, refreshKey]);

  if (failed && !data) {
    return (
      <SectionCard accent="orange" intensity="subtle" data-testid="my-sessions-error">
        <p className="text-[14px] text-shText"><i className="fas fa-circle-exclamation text-shOrange mr-2" />We couldn&apos;t load your photography sessions just now. Refresh the page to try again.</p>
      </SectionCard>
    );
  }
  const upcoming = data?.upcoming || [];
  const past = data?.past || [];
  if (!upcoming.length && !past.length) return null;
  const shown = allPast ? past : past.slice(0, PAST_SHOWN);
  return (
    <div className="space-y-5" data-testid="my-photo-sessions">
      {upcoming.length > 0 && (
        <div data-testid="my-sessions-upcoming">
          <p className="text-[12px] font-bold uppercase tracking-[0.3em] text-shAccent mb-3"><i className="fas fa-calendar-check mr-1.5" />My Upcoming Sessions</p>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {upcoming.map((s) => <SessionCard key={s.session_key} session={s} onReload={load} onManage={onManage} />)}
          </div>
        </div>
      )}
      {past.length > 0 && (
        <div data-testid="my-sessions-past">
          <p className="text-[12px] font-bold uppercase tracking-[0.3em] text-shAccent mb-3"><i className="fas fa-camera mr-1.5" />My Past Sessions</p>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {shown.map((s) => <SessionCard key={s.session_key} session={s} onReload={load} onManage={onManage} />)}
          </div>
          {past.length > PAST_SHOWN && !allPast && (
            <button type="button" className="mt-3 text-[14px] font-bold underline text-shText min-h-[44px]" onClick={() => setAllPast(true)} data-testid="my-sessions-more">
              Show all {past.length} past sessions
            </button>
          )}
        </div>
      )}
    </div>
  );
}
