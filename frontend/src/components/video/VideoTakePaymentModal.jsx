import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { formatTime12 } from "../../lib/videoSessions";
import { useStripeTerminalCharge } from "../../lib/useStripeTerminalCharge";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";
import { accentRgb } from "../premium/tokens";
import VideoPayFields, { READER, afterDeskMoney, emptyPay, payBody, payReady, payWord, readerAmount } from "./VideoPayFields";

const money = (n) => `$${Number(n || 0).toFixed(2)}`;

/**
 * Money at the desk for ONE video session, in either direction:
 *
 *   mode "take"       a session that is booked and not paid for: take its
 *                     price in person, which confirms it;
 *   mode "give_back"  a cancelled session that was paid in person: record
 *                     that the money has been handed back.
 *
 * The amount is the session's own (its price, or what was paid): it is
 * shown, never typed.
 *
 * The card reader. Choosing "Card reader" charges the reader with the
 * Register's own routes (lib/useStripeTerminalCharge). The moment the card
 * goes through, the charge is sent to the server, which proves it with
 * Stripe and marks the session paid. If the server can't accept it (the
 * session was paid another way meanwhile, say) it refunds the card itself
 * and says so; that message is shown as it is. `autoCharge` starts the
 * reader as soon as this opens (the schedule form uses it: book, then
 * straight to the reader). In a split, the reader is charged for its part
 * only, and the other part is recorded with it when the card goes through.
 * `presetPay` is the "how they paid" the schedule form already collected.
 */
export default function VideoTakePaymentModal({
  session, mode = "take", presetMethod = "", presetPay = null, autoCharge = false, onClose, onDone,
}) {
  const givingBack = mode === "give_back";
  const amount = givingBack ? session.owed_back : session.price;
  // Giving back: start on the way they paid, which is nearly always how it goes
  // back (except the reader, which the app refunds itself and is not offered).
  const paidHow = session.paid_how && !["online", READER].includes(session.paid_how) ? session.paid_how : "";
  const [pay, setPay] = useState(() => (givingBack ? emptyPay({ method: paidHow }) : emptyPay({ method: presetMethod, ...(presetPay || {}) })));
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState("");       // the server's word after a card went through but couldn't be used
  const sending = useRef(false);   // a double tap must not take (or give back) twice
  const sentCharge = useRef("");   // the reader charge already sent to the server
  const reader = useStripeTerminalCharge();
  const phase = reader.charge?.phase || "";
  const toReader = readerAmount(pay, amount, { givingBack });   // the part of it that goes on the card reader
  const onReader = toReader > 0 || (pay.method === READER && !givingBack);
  const ready = payReady(pay, amount, { givingBack }) && !saving;

  const submit = async (providerRef = null) => {
    if (sending.current) return;
    sending.current = true;
    setSaving(true);
    try {
      const path = givingBack ? "money-given-back" : "pay";
      const { data } = await api.post(`/admin/video-sessions/${session.id}/${path}`, payBody(pay, { givingBack, providerRef, total: amount }));
      afterDeskMoney(data.taken);
      if (givingBack) toast.success(`Recorded: ${money(data.taken?.amount)} given back.`);
      else {
        const change = Number(data.taken?.change || 0);
        toast.success(`Paid. The session is confirmed.${change > 0.005 ? ` Change to give: ${money(change)}.` : ""}`);
      }
      onDone?.(data);
    } catch (e) {
      const said = formatErr(e.response?.data?.detail) || "That couldn't be recorded. Please try again.";
      if (providerRef) { setRefused(said); reader.reset(); }   // a card was charged: keep what happened to it on screen
      else toast.error(said);
    } finally {
      sending.current = false;
      setSaving(false);
    }
  };

  // The card went through: hand the charge to the server, once.
  const chargeId = reader.charge?.paymentIntentId || "";
  useEffect(() => {
    if (phase !== "succeeded" || !chargeId || sentCharge.current === chargeId) return;
    sentCharge.current = chargeId;
    submit(chargeId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per charge that succeeds
  }, [phase, chargeId]);

  const startReader = () => {
    if (!payReady(pay, amount) || !(toReader > 0)) return;   // a split still missing its other half
    setRefused("");
    reader.start(toReader);
  };
  const started = useRef(false);
  useEffect(() => {
    if (!autoCharge || started.current || !onReader) return;
    started.current = true;
    startReader();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when opened straight onto the reader
  }, []);

  // Closing must never walk away from a card that is mid-charge.
  const close = async () => {
    if (saving || phase === "succeeded") return;
    if (phase === "waiting" && (await reader.cancel()) === "already_succeeded") return;   // it went through after all: it is saved above
    onClose?.();
  };

  const busyOnReader = onReader && (phase === "waiting" || phase === "succeeded" || saving);
  const orange = accentRgb("orange");

  return (
    <ModalSurface
      title={givingBack ? "Money given back" : "Take payment"}
      onClose={close}
      maxWidth="max-w-md"
      testId="video-take-payment-modal"
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <PremiumButton variant="ghost" type="button" onClick={close} disabled={saving || phase === "succeeded"}
                         data-testid="video-take-payment-cancel">
            {phase === "waiting" ? "Cancel the charge" : refused ? "Close" : "Cancel"}
          </PremiumButton>
          {onReader ? (
            <PremiumButton type="button" disabled={busyOnReader || !ready} onClick={startReader} data-testid="video-take-payment-charge">
              <i className="fas fa-credit-card" />
              {phase === "waiting" ? "Waiting for the card…" : phase === "succeeded" || saving ? "Saving…"
                : phase === "error" || refused ? `Try the reader again (${money(toReader)})` : `Charge ${money(toReader)} on the reader`}
            </PremiumButton>
          ) : (
            <PremiumButton type="button" disabled={!ready} onClick={() => submit()} data-testid="video-take-payment-save">
              {saving ? "Saving…" : givingBack ? `I gave back ${money(amount)}` : `Take ${money(amount)}`}
            </PremiumButton>
          )}
        </div>
      )}
    >
      <p className="text-[15px] text-shText" data-testid="video-take-payment-about">
        {session.dog_name} · {session.client_name}, {session.date_label} at {formatTime12(session.time)}.
      </p>
      <p className="text-[14px] text-shTextMuted mt-1 mb-4">
        {givingBack
          ? `They paid ${money(amount)} by ${payWord(session.paid_how) || "hand"} and the session was cancelled. Hand it back, then record it here: it comes off today's income.`
          : `A video session is ${money(amount)}. Taking it here confirms the session and emails them the call link.`}
      </p>
      <VideoPayFields amount={amount} value={pay} onChange={setPay} givingBack={givingBack} locked={busyOnReader}
                      readerNote="Press the button below, then have them tap, insert or swipe their card on the reader."
                      testid="video-take-payment" />
      {onReader && phase === "waiting" && (
        <p className="text-[15px] font-bold mt-4" style={{ color: `rgb(${orange})` }} data-testid="video-take-payment-reader-status">
          <i className="fas fa-circle-notch fa-spin mr-2" />Waiting for the card on the reader… {money(toReader)}
        </p>
      )}
      {onReader && (phase === "succeeded" || (saving && !refused)) && (
        <p className="text-[15px] font-bold text-shPrimary mt-4" data-testid="video-take-payment-reader-status">
          <i className="fas fa-circle-check mr-2" />Card approved. Confirming the session…
        </p>
      )}
      {onReader && phase === "error" && (
        <p className="text-[14px] text-red-400 mt-4" role="alert" data-testid="video-take-payment-reader-status">
          {reader.charge?.error || "The card didn't go through."} Nothing was charged.
        </p>
      )}
      {refused && (
        <div className="rounded-md p-3 mt-4 text-[14px] text-shText" role="alert" data-testid="video-take-payment-refused"
             style={{ border: `1px solid rgba(${orange},0.5)`, background: `rgba(${orange},0.12)` }}>
          <p className="font-bold">The card went through, but the session couldn't take the payment.</p>
          <p className="mt-1">{refused}</p>
        </div>
      )}
    </ModalSurface>
  );
}
