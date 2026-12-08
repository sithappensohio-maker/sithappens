import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api";
import { bookingFailure, shortDate } from "../../lib/bookingBlocks";
import { addDaysISO, todayISO } from "../../lib/date";
import { changeTermsLines, feeSummary, maxPetsFor, money, paysOnline, rememberSessionBeingPaid, sessionFeeFor } from "../../lib/photoSessionFee";
import { formatTime12 } from "../../lib/videoSessions";
import BookingBlockNotice from "../BookingBlockNotice";
import PremiumButton from "../premium/PremiumButton";
import { payForVideoSession as payAtShopCheckout } from "../video/VideoBookModal";

/**
 * A client books a photography session that has a session fee.
 *
 *   pets -> day & time -> a few questions -> the agreement (when one is still
 *   unsigned) -> review -> pay
 *
 * The booking is saved first; for a "pay online to book" session it holds its
 * time for a few minutes and the card page opens. Nothing here decides a
 * price or whether the booking is allowed: the server prices the session
 * (GET .../fee), refuses what it must, and this screen says so.
 */
const LABELS = { pets: "Who is coming", time: "Day & time", questions: "A few questions", agreement: "Agreement", review: "Review" };
const FIELD = "w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none";
const LABEL = "text-[13px] font-black text-shTextMuted uppercase tracking-widest";

export default function PhotoSessionBooking({ service, dogs = [], onClose, onBooked, onFixBlock, fixActions = [] }) {
  const maxPets = maxPetsFor(service);
  const [step, setStep] = useState("pets");
  const [petIds, setPetIds] = useState(dogs.length === 1 ? [dogs[0].id] : []);
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [slots, setSlots] = useState(null);
  const [slotState, setSlotState] = useState("idle"); // idle | loading | failed
  const [questions, setQuestions] = useState([]);
  const [consentText, setConsentText] = useState("");
  const [answers, setAnswers] = useState({});
  const [consent, setConsent] = useState(false);
  const [agreements, setAgreements] = useState([]); // required, still unsigned
  const [typedName, setTypedName] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(null);
  const [done, setDone] = useState(null); // { status, fee } once there is nothing left to pay here
  const sending = useRef(false);
  const payKey = useRef(null);
  const held = useRef(null); // { bookingId, status, answered } saved by an earlier press

  const steps = useMemo(() => ["pets", "time", "questions", ...(agreements.length ? ["agreement"] : []), "review"], [agreements.length]);
  const at = steps.indexOf(step);
  const fee = sessionFeeFor(service, petIds.length || 1);
  // A prepaid photo session credit can pay for this session type (the server says how many are left).
  // It pays the session for the pets the fee covers; each extra pet still pays its fee.
  const creditsLeft = service.session_fee?.accepts_credit ? Math.floor(Number(service.photo_session_credits || 0)) : 0;
  const [wantCredit, setWantCredit] = useState(creditsLeft >= 1);
  const withCredit = creditsLeft >= 1 && wantCredit;
  const stillDue = withCredit ? Math.max(0, Math.round((fee - Number(service.session_fee?.credit_covers || 0)) * 100) / 100) : fee;
  const online = paysOnline(service) && stillDue > 0;
  const pets = dogs.filter((d) => petIds.includes(d.id));
  const petNames = pets.map((d) => d.name).join(", ");
  // In a sentence: "Bella", "Bella and Arlo", "Bella, Arlo and Coco".
  const petsInWords = pets.length <= 1 ? petNames
    : `${pets.slice(0, -1).map((d) => d.name).join(", ")} and ${pets[pets.length - 1].name}`;
  const farthest = service?.booking_flow?.max_advance_days ? addDaysISO(todayISO(), Number(service.booking_flow.max_advance_days)) : "";
  // A seasonal session type is only offered between its own two days (the server refuses any other).
  const season = service?.session_fee || {};
  const minDate = season.available_from && season.available_from > todayISO() ? season.available_from : todayISO();
  const maxDate = [farthest, season.available_until].filter(Boolean).sort()[0] || "";

  const loadAgreements = () => api.get("/portal/agreements")
    .then(({ data }) => setAgreements((data?.agreements || []).filter((a) => a.required && !a.signed
      && (a.scope_type === "general" || (a.scope_type === "service_type" && a.scope_value === "photography")))))
    .catch(() => setAgreements([]));

  useEffect(() => {
    api.get("/photography/questionnaire")
      .then(({ data }) => { setQuestions(data?.questions || []); setConsentText(data?.consent_text || ""); })
      .catch(() => setQuestions([]));
    loadAgreements();
  }, []);

  // A different set of pets, day or time is a different booking.
  useEffect(() => { held.current = null; payKey.current = null; }, [petIds.join(","), date, time]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!date) { setSlots(null); return undefined; }
    let stale = false;
    setSlotState("loading");
    api.get("/bookings/time-slots", { params: { date_str: date, service_type: "photography", service_id: service.id } })
      .then(({ data }) => { if (!stale) { setSlots(data); setSlotState("idle"); } })
      .catch(() => { if (!stale) { setSlots(null); setSlotState("failed"); } });
    return () => { stale = true; };
  }, [date, service.id]);

  const go = (name) => { setFailure(null); setStep(name); };
  const next = () => go(steps[at + 1]);
  const back = () => go(steps[at - 1]);

  const togglePet = (id) => setPetIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : (cur.length >= maxPets ? cur : [...cur, id])));

  const sign = async () => {
    if (typedName.trim().length < 2 || sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailure(null);
    try {
      for (const a of agreements) await api.post(`/portal/agreements/${a.id}/sign`, { typed_name: typedName.trim() });
      setAgreements([]);
      setStep("review");
    } catch (e) {
      setFailure(bookingFailure(e, "We couldn't save your signature. Please try again."));
    }
    sending.current = false;
    setBusy(false);
  };

  const submit = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailure(null);
    try {
      if (!held.current) {
        const base = { date, service_type: "photography", service_id: service.id, time };
        if (petIds.length > 1) {
          const { data } = await api.post("/bookings/group", { ...base, dogs: petIds.map((id) => ({ dog_id: id })) });
          held.current = { bookingId: data.bookings[0].id, status: data.bookings[0].status };
        } else {
          const { data } = await api.post("/bookings", { ...base, dog_id: petIds[0] });
          held.current = { bookingId: data.id, status: data.status };
        }
        onBooked?.();
      }
      const id = held.current.bookingId;
      if (!held.current.answered) {
        // Consent is only ever sent as a yes: an unticked box says nothing at all.
        await api.put(`/portal/photography/sessions/${id}/questionnaire`, { ...answers, ...(consent ? { marketing_consent: true } : {}) });
        held.current.answered = true;
      }
      let { data: owed } = await api.get(`/portal/photography/sessions/${id}/fee`);
      if (withCredit && owed.state === "unpaid" && owed.use_credit) {
        // The credit goes on first. If it pays all of it, the session is booked here and now.
        owed = (await api.post(`/portal/photography/sessions/${id}/fee/credit`)).data;
        onBooked?.();
      }
      if (owed.state === "unpaid" && owed.pay && owed.pay_when === "online") {
        rememberSessionBeingPaid(id);
        await payAtShopCheckout(owed.pay, payKey); // leaves for the card page; stay "busy" while it does
        return;
      }
      setDone({ status: held.current.status, fee: owed });
    } catch (e) {
      setFailure(bookingFailure(e, "We couldn't complete that booking."));
      if (!held.current && e?.response?.status === 409) setTime(""); // the time went: pick again
    }
    sending.current = false;
    setBusy(false);
  };

  const fixBlock = (action, block) => {
    if (action === "pick_time" || action === "pick_date") return go("time");
    if (action === "sign_agreements") return loadAgreements().then(() => go("agreement"));
    if (action === "pick_service") return onClose?.();
    return onFixBlock?.(action, block);
  };

  const notice = (
    <BookingBlockNotice failure={failure} onFix={fixBlock} testid="photo-book-error"
                        actions={["pick_time", "pick_date", "sign_agreements", "pick_service", ...fixActions]} />
  );
  const footer = (primary) => (
    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
      {at > 0 ? <PremiumButton variant="ghost" type="button" disabled={busy} onClick={back} data-testid="photo-book-back"><i className="fas fa-arrow-left" /> Back</PremiumButton> : <span />}
      {primary}
    </div>
  );

  return (
    <div className="fixed inset-0 z-[80] bg-black/80 flex items-center justify-center p-2 sm:p-4" onClick={busy ? undefined : onClose} data-testid="photo-session-booking">
      <div className="border border-shBorder shadow-sh rounded-xl max-w-2xl w-full max-h-[calc(var(--app-height)_-_1.5rem)] overflow-y-auto overflow-x-hidden p-4 sm:p-6 space-y-5"
           style={{ background: "var(--sh-card-base)" }} onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-xl font-bold text-shText tracking-tight break-words"><i className="fas fa-camera-retro text-shAccent mr-2" />{service.name}</h3>
            <p className="text-[13px] font-semibold text-shTextMuted uppercase tracking-widest mt-1" data-testid="photo-book-step">
              {done ? "Done" : `Step ${at + 1} of ${steps.length} · ${LABELS[step]}`}
            </p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="min-w-[44px] min-h-[44px] text-shTextMuted hover:text-shText text-xl"><i className="fas fa-times" /></button>
        </div>
        {!done && (
          <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}>
            {steps.map((s, i) => <div key={s} className={`h-1 rounded-full ${i <= at ? "bg-shAccent" : "bg-shBorder"}`} />)}
          </div>
        )}

        {!done && step === "pets" && (
          <div className="space-y-4">
            <p className="text-[15px] text-shText" data-testid="photo-book-fee-line">
              <span className="font-black">{feeSummary(service)}</span>
              {service.duration_minutes ? ` · ${service.duration_minutes}-minute session` : ""}
              {service.session_fee?.location ? ` · ${service.session_fee.location}` : ""}
            </p>
            {service.session_fee?.eligibility_note && (
              <p className="text-[14px] font-bold text-shAccent" data-testid="photo-book-eligibility"><i className="fas fa-graduation-cap mr-2" />{service.session_fee.eligibility_note}</p>
            )}
            {dogs.length === 0 ? (
              <p className="text-[14px] text-shTextMuted" data-testid="photo-book-no-dogs">
                {service.session_fee?.eligibility === "training_graduates"
                  ? "None of your dogs has graduated from a training program yet. Once one has, you can book this session here."
                  : "Add your pet to your account first, then come back to book."}
              </p>
            ) : (
              <div>
                <p className={LABEL}>{maxPets > 1 ? `Who is coming? (up to ${maxPets})` : "Who is coming?"}</p>
                <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-2" role="group" aria-label="Pets in this session">
                  {dogs.map((d) => {
                    const on = petIds.includes(d.id);
                    const full = !on && petIds.length >= maxPets;
                    return (
                      <button key={d.id} type="button" aria-pressed={on} disabled={full} onClick={() => togglePet(d.id)} data-testid={`photo-book-pet-${d.id}`}
                              className={`min-h-[52px] flex items-center gap-3 p-3 rounded-lg border-2 text-left transition ${on ? "border-shAccent bg-shAccent/10" : "border-shBorder hover:border-shAccent/60"} ${full ? "opacity-40 cursor-not-allowed" : ""}`}>
                        <i className={`${on ? "fas fa-square-check text-shAccent" : "far fa-square text-shTextMuted"} text-lg shrink-0`} />
                        <span className="min-w-0 flex-1 text-[15px] font-black text-shText break-words">{d.name}</span>
                      </button>
                    );
                  })}
                </div>
                {petIds.length >= maxPets && dogs.length > maxPets && (
                  <p className="text-[13px] text-shTextMuted mt-2" data-testid="photo-book-pet-limit">This session takes up to {maxPets} pet{maxPets === 1 ? "" : "s"}.</p>
                )}
              </div>
            )}
            {petIds.length > 0 && <p className="text-[15px] font-black text-shAccent" data-testid="photo-book-fee">Session fee: {money(fee)}</p>}
            {footer(<PremiumButton variant="orange" type="button" disabled={petIds.length === 0} onClick={next} data-testid="photo-book-next">Next <i className="fas fa-arrow-right" /></PremiumButton>)}
          </div>
        )}

        {!done && step === "time" && (
          <div className="space-y-4">
            <div>
              <label className={LABEL} htmlFor="photo-book-date">Pick a day</label>
              <input id="photo-book-date" type="date" value={date} min={minDate} max={maxDate || undefined}
                     onChange={(e) => { setDate(e.target.value); setTime(""); }} data-testid="photo-book-date" className={FIELD} />
              {season.available_words && <p className="text-[13px] text-shTextMuted mt-1" data-testid="photo-book-season">This session is offered {season.available_words}.</p>}
            </div>
            {date && (
              <div>
                <p className={LABEL}>Open times</p>
                {slotState === "loading" && <p className="text-[14px] text-shTextMuted mt-2"><i className="fas fa-spinner fa-spin mr-1" />Checking openings…</p>}
                {slotState === "failed" && <p className="text-[14px] text-shOrange mt-2" data-testid="photo-book-slots-failed">We couldn't load the times for that day. Pick the day again to retry.</p>}
                {slotState === "idle" && slots?.closed && <p className="text-[14px] text-shOrange mt-2" data-testid="photo-book-closed">We're closed for photography that day. Please pick another day.</p>}
                {slotState === "idle" && slots && !slots.closed && (
                  <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 mt-2 max-h-56 overflow-y-auto p-1">
                    {slots.slots.length === 0 && <p className="col-span-full text-[14px] text-shTextMuted text-center py-3">No times that day. Please pick another day.</p>}
                    {slots.slots.map((s) => (
                      <button key={s.time} type="button" disabled={!s.available} onClick={() => setTime(s.time)} data-testid={`photo-book-slot-${s.time}`}
                              className={`min-h-[44px] rounded text-[14px] font-black border ${time === s.time ? "bg-shAccent text-black border-shAccent" : s.available ? "border-shBorder text-shText hover:border-shAccent" : "border-shBorder/40 text-shTextMuted line-through cursor-not-allowed opacity-50"}`}>
                        {formatTime12(s.time)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {notice}
            {footer(<PremiumButton variant="orange" type="button" disabled={!date || !time} onClick={next} data-testid="photo-book-next">Next <i className="fas fa-arrow-right" /></PremiumButton>)}
          </div>
        )}

        {!done && step === "questions" && (
          <div className="space-y-4">
            <p className="text-[14px] text-shTextMuted">These help us photograph {petsInWords || "your pet"} safely and get the pictures you want. Answer what you can.</p>
            {questions.map((q) => (
              <div key={q.key}>
                <label className="text-[14px] font-bold text-shText" htmlFor={`photo-q-${q.key}`}>{q.label}</label>
                {q.kind === "yes_no" ? (
                  <div className="flex gap-2 mt-1" role="group" aria-label={q.label}>
                    {[[true, "Yes"], [false, "No"]].map(([value, word]) => (
                      <button key={word} type="button" aria-pressed={answers[q.key] === value} data-testid={`photo-q-${q.key}-${word.toLowerCase()}`}
                              onClick={() => setAnswers((a) => ({ ...a, [q.key]: a[q.key] === value ? null : value }))}
                              className={`min-h-[44px] px-5 rounded border-2 text-[14px] font-black ${answers[q.key] === value ? "border-shAccent bg-shAccent/10 text-shText" : "border-shBorder text-shTextMuted"}`}>{word}</button>
                    ))}
                  </div>
                ) : (
                  <textarea id={`photo-q-${q.key}`} rows={2} maxLength={600} value={answers[q.key] || ""} data-testid={`photo-q-${q.key}`}
                            onChange={(e) => setAnswers((a) => ({ ...a, [q.key]: e.target.value }))} className={FIELD} />
                )}
              </div>
            ))}
            {consentText && (
              <label className="flex items-start gap-3 p-3 rounded-lg border border-shBorder cursor-pointer" data-testid="photo-book-consent">
                <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-1 w-5 h-5 shrink-0" data-testid="photo-book-consent-box" />
                <span className="text-[14px] text-shText"><span className="font-black">Optional. </span>{consentText}</span>
              </label>
            )}
            {footer(<PremiumButton variant="orange" type="button" onClick={next} data-testid="photo-book-next">Next <i className="fas fa-arrow-right" /></PremiumButton>)}
          </div>
        )}

        {!done && step === "agreement" && (
          <div className="space-y-4">
            <p className="text-[14px] text-shTextMuted">Please read and sign before booking. The signed copy stays on file exactly as you signed it.</p>
            {agreements.map((a) => (
              <div key={a.id} data-testid={`photo-book-agreement-${a.id}`}>
                <p className="text-[15px] font-black text-shText">{a.title}</p>
                <div className="mt-1 max-h-[32vh] overflow-y-auto whitespace-pre-wrap border border-shBorder rounded-lg p-3 text-[14px] text-shText leading-relaxed">{a.body}</div>
              </div>
            ))}
            <div>
              <label className={LABEL} htmlFor="photo-book-sign">Type your full name to sign</label>
              <input id="photo-book-sign" value={typedName} onChange={(e) => setTypedName(e.target.value)} className={FIELD} data-testid="photo-book-sign-name" autoComplete="name" />
            </div>
            {notice}
            {footer(<PremiumButton variant="orange" type="button" disabled={busy || typedName.trim().length < 2} onClick={sign} data-testid="photo-book-sign">{busy ? "Signing…" : "Sign & continue"}</PremiumButton>)}
          </div>
        )}

        {!done && step === "review" && (
          <div className="space-y-4">
            <dl className="rounded-lg border border-shBorder divide-y divide-shBorder text-[15px]" data-testid="photo-book-summary">
              {[["Session", service.name], [pets.length === 1 ? "Pet" : "Pets", petNames], ["When", `${shortDate(date)} at ${formatTime12(time)}`],
                ...(service.session_fee?.location ? [["Where", service.session_fee.location]] : [])].map(([k, v]) => (
                <div key={k} className="flex justify-between gap-3 p-3"><dt className="text-shTextMuted">{k}</dt><dd className="text-shText font-bold text-right break-words min-w-0">{v}</dd></div>
              ))}
              <div className="flex justify-between gap-3 p-3"><dt className="text-shTextMuted">Session fee</dt><dd className="text-shAccent font-black text-right" data-testid="photo-book-total">{money(fee)}</dd></div>
              {withCredit && (
                <div className="flex justify-between gap-3 p-3" data-testid="photo-book-credit-line"><dt className="text-shTextMuted">1 photo session credit</dt><dd className="text-shText font-bold text-right">-{money(fee - stillDue)}</dd></div>
              )}
              {withCredit && (
                <div className="flex justify-between gap-3 p-3"><dt className="text-shTextMuted">To pay now</dt><dd className="text-shAccent font-black text-right" data-testid="photo-book-due">{money(stillDue)}</dd></div>
              )}
            </dl>
            {creditsLeft >= 1 && (
              <label className="flex items-start gap-3 min-h-[44px] cursor-pointer text-[15px] text-shText rounded-lg border border-shBorder p-3" data-testid="photo-book-credit">
                <input type="checkbox" className="w-5 h-5 mt-0.5 shrink-0" checked={wantCredit} disabled={busy || !!held.current} onChange={(e) => setWantCredit(e.target.checked)} data-testid="photo-book-use-credit" />
                <span>Use 1 of my {creditsLeft} photo session credit{creditsLeft === 1 ? "" : "s"}
                  <span className="block text-[13px] text-shTextMuted mt-0.5">
                    {stillDue > 0 && withCredit ? `It pays for the session. ${money(stillDue)} for the extra pets is paid by card.` : "It pays for the session."} If you cancel, the credit goes back on your account.
                  </span>
                </span>
              </label>
            )}
            <p className="text-[14px] text-shText rounded-lg border border-shAccent/40 bg-shAccent/5 p-3" data-testid="photo-book-fee-notice">
              <i className="fas fa-circle-info text-shAccent mr-2" />{service.session_fee?.notice}
            </p>
            {service.session_fee?.cancellation_policy && (
              <p className="text-[13px] text-shTextMuted whitespace-pre-wrap" data-testid="photo-book-policy"><span className="font-black text-shText">Cancelling: </span>{service.session_fee.cancellation_policy}</p>
            )}
            {changeTermsLines(service).length > 0 && (
              <ul className="text-[13px] text-shText space-y-1" data-testid="photo-book-change-terms">
                {changeTermsLines(service).map((line) => <li key={line}><i className="fas fa-circle-check text-shAccent mr-2" />{line}</li>)}
              </ul>
            )}
            <p className="text-[14px] text-shTextMuted" data-testid="photo-book-payment-line">
              {online ? `Your time is held for a few minutes while you pay. It is confirmed once the ${money(stillDue)} payment goes through.`
                : withCredit ? "Your session is booked as soon as you confirm. Nothing to pay by card." : service.payment?.detail}
            </p>
            {notice}
            {footer(
              <PremiumButton variant="orange" type="button" disabled={busy} onClick={submit} data-testid="photo-book-confirm">
                {busy ? (online ? "Opening the card page…" : "Booking…") : (online ? `Book & pay ${money(stillDue)}` : withCredit ? "Book with my credit" : "Confirm booking")}
              </PremiumButton>,
            )}
          </div>
        )}

        {done && (
          <div className="space-y-4 text-center" data-testid="photo-book-done">
            <i className="fas fa-circle-check text-shPrimary text-4xl" />
            <p className="text-xl font-bold text-shText">{done.status === "pending" ? "Request sent" : "You're booked!"}</p>
            <p className="text-[15px] text-shTextMuted">
              {petsInWords} · {shortDate(date)} at {formatTime12(time)}.{" "}
              {done.status === "pending" ? "We'll confirm it shortly and email you." : "We've emailed you the details."}
              {done.fee?.state === "unpaid" ? ` The ${money(done.fee.price)} session fee is paid when you arrive.` : ""}
              {done.fee?.paid_how === "credit" ? " Paid with a photo session credit." : ""}
            </p>
            <PremiumButton variant="orange" type="button" onClick={onClose} data-testid="photo-book-done-close">Done</PremiumButton>
          </div>
        )}
      </div>
    </div>
  );
}
