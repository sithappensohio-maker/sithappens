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
// The two endings the server gives a refusal AFTER it took hold of the card
// (domains/video_sessions/in_person.py, undo_cards): only then is the card
// dealt with. Any other failure leaves the card charged.
const CARD_SETTLED = /card charge has been refunded|could not be refunded automatically/i;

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
  // The same window takes a photography session's fee (components/photography):
  // only where the money is sent, and the two sentences that say what it is
  // for, differ. Left out, this is the video session's own window, unchanged.
  endpoints = null,   // { take, giveBack } — full API paths
  copy = null,        // { take, giveBack } — the sentence under the heading; { paid } — the words once it is taken
}) {
  const givingBack = mode === "give_back";
  const amount = givingBack ? session.owed_back : session.price;
  // Giving back: start on the way they paid, which is nearly always how it goes
  // back (except the reader, which the app refunds itself and is not offered).
  const paidHow = session.paid_how && !["online", READER].includes(session.paid_how) ? session.paid_how : "";
  const [pay, setPay] = useState(() => (givingBack ? emptyPay({ method: paidHow }) : emptyPay({ method: presetMethod, ...(presetPay || {}) })));
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState("");       // the server's word after a card went through but couldn't be used
  const [held, setHeld] = useState("");             // why a card that went through is not saved yet (it is still charged)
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
      const url = (givingBack ? endpoints?.giveBack : endpoints?.take) || `/admin/video-sessions/${session.id}/${path}`;
      const { data } = await api.post(url, payBody(pay, { givingBack, providerRef, total: amount }));
      afterDeskMoney(data.taken);
      if (givingBack) toast.success(`Recorded: ${money(data.taken?.amount)} given back.`);
      else {
        const change = Number(data.taken?.change || 0);
        toast.success(`${copy?.paid || "Paid. The session is confirmed."}${change > 0.005 ? ` Change to give: ${money(change)}.` : ""}`);
      }
      onDone?.(data);
    } catch (e) {
      const said = e.response ? (formatErr(e.response.data?.detail) || "That couldn't be recorded. Please try again.")
        : "The connection dropped before the answer came back.";
      if (!providerRef) toast.error(said);
      else if (e.response && CARD_SETTLED.test(said)) {
        // The server dealt with the card itself (refunded it, or says to refund it in Stripe).
        setHeld(""); setRefused(said); reader.reset();
      } else {
        // Anything else — no answer at all, or a refusal that never touched the
        // card — leaves the card CHARGED and NOT refunded. Keep the charge:
        // saving it again is safe (the server takes the same charge once), and
        // it can be refunded from here. Never offer the reader a second time.
        setRefused(""); setHeld(said);
      }
    } finally {
      sending.current = false;
      setSaving(false);
    }
  };

  // A card that went through but isn't saved yet: save it again, or give it back.
  const saveAgain = () => { if (reader.charge?.paymentIntentId) { setHeld(""); submit(reader.charge.paymentIntentId); } };
  const [refunding, setRefunding] = useState(false);
  const refundHeld = async () => {
    const id = reader.charge?.paymentIntentId;
    if (!id || refunding) return;
    setRefunding(true);
    try {
      await api.post(`/pos/terminal/charges/${id}/refund-unused`);
      toast.success(`${money(toReader)} refunded to the card.`);
      setHeld(""); reader.reset();
    } catch (e) {
      setHeld(formatErr(e.response?.data?.detail) || "Could not refund the card. Try again in a moment.");
    } finally { setRefunding(false); }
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
              {phase === "waiting" ? "Waiting for the card…" : held && !saving ? "Card charged" : phase === "succeeded" || saving ? "Saving…"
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
          ? (copy?.giveBack || `They paid ${money(amount)} by ${payWord(session.paid_how) || "hand"} and the session was cancelled. Hand it back, then record it here: it comes off today's income.`)
          : (copy?.take || `A video session is ${money(amount)}. Taking it here confirms the session and emails them the call link.`)}
      </p>
      <VideoPayFields amount={amount} value={pay} onChange={setPay} givingBack={givingBack} locked={busyOnReader}
                      readerNote="Press the button below, then have them tap, insert or swipe their card on the reader."
                      testid="video-take-payment" />
      {onReader && phase === "waiting" && (
        <p className="text-[15px] font-bold mt-4" style={{ color: `rgb(${orange})` }} data-testid="video-take-payment-reader-status">
          <i className="fas fa-circle-notch fa-spin mr-2" />Waiting for the card on the reader… {money(toReader)}
        </p>
      )}
      {held && phase === "succeeded" && !saving && (
        <div className="rounded-md p-3 mt-4 text-[14px] text-shText space-y-2" role="alert" data-testid="video-take-payment-held"
             style={{ border: `1px solid rgba(${orange},0.5)`, background: `rgba(${orange},0.12)` }}>
          <p className="font-bold">The card was charged {money(toReader)}, but the payment isn't saved yet.</p>
          <p>{held}</p>
          <p>The card has not been refunded. Don't charge it again: save the payment, or refund the card.</p>
          <div className="flex flex-wrap gap-2">
            <PremiumButton type="button" onClick={saveAgain} disabled={refunding} data-testid="video-take-payment-save-again">Save the payment again</PremiumButton>
            <PremiumButton variant="ghost" type="button" onClick={refundHeld} disabled={refunding} data-testid="video-take-payment-refund-held">
              {refunding ? "Refunding…" : `Refund ${money(toReader)} to the card`}
            </PremiumButton>
          </div>
        </div>
      )}
      {onReader && !held && (phase === "succeeded" || (saving && !refused)) && (
        <p className="text-[15px] font-bold text-shPrimary mt-4" data-testid="video-take-payment-reader-status">
          <i className="fas fa-circle-check mr-2" />Card approved. Confirming the session…
        </p>
      )}
      {onReader && phase === "error" && (
        <p className="text-[14px] text-red-400 mt-4" role="alert" data-testid="video-take-payment-reader-status">
          {reader.charge?.error || "The card didn't go through."}{reader.charge?.uncertain ? "" : " Nothing was charged."}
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
