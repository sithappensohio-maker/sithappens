import { useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { formatTime12 } from "../../lib/videoSessions";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";
import VideoPayFields, { afterDeskMoney, payBody, payReady, payWord } from "./VideoPayFields";

const money = (n) => `$${Number(n || 0).toFixed(2)}`;

/**
 * Money at the desk for ONE video session, in either direction:
 *
 *   mode "take"       a session a client booked and hasn't paid for: take
 *                     its price in person, which confirms it;
 *   mode "give_back"  a cancelled session that was paid in person: record
 *                     that the money has been handed back.
 *
 * The amount is the session's own (its price, or what was paid): it is
 * shown, never typed.
 */
export default function VideoTakePaymentModal({ session, mode = "take", onClose, onDone }) {
  const givingBack = mode === "give_back";
  const amount = givingBack ? session.owed_back : session.price;
  // Giving back: start on the way they paid, which is nearly always how it goes back.
  const [pay, setPay] = useState({ method: givingBack && session.paid_how !== "online" ? session.paid_how || "" : "", tendered: "" });
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);   // a double tap must not take (or give back) twice
  const ready = payReady(pay, amount, { givingBack }) && !saving;

  const submit = async () => {
    if (!ready || sending.current) return;
    sending.current = true;
    setSaving(true);
    try {
      const path = givingBack ? "money-given-back" : "pay";
      const { data } = await api.post(`/admin/video-sessions/${session.id}/${path}`, payBody(pay, { givingBack }));
      afterDeskMoney(data.taken);
      if (givingBack) toast.success(`Recorded: ${money(data.taken?.amount)} given back.`);
      else {
        const change = Number(data.taken?.change || 0);
        toast.success(`Paid. The session is confirmed.${change > 0.005 ? ` Change to give: ${money(change)}.` : ""}`);
      }
      onDone?.(data);
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "That couldn't be recorded. Please try again.");
    } finally {
      sending.current = false;
      setSaving(false);
    }
  };

  return (
    <ModalSurface
      title={givingBack ? "Money given back" : "Take payment"}
      onClose={onClose}
      maxWidth="max-w-md"
      testId="video-take-payment-modal"
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <PremiumButton variant="ghost" type="button" onClick={onClose} data-testid="video-take-payment-cancel">Cancel</PremiumButton>
          <PremiumButton type="button" disabled={!ready} onClick={submit} data-testid="video-take-payment-save">
            {saving ? "Saving…" : givingBack ? `I gave back ${money(amount)}` : `Take ${money(amount)}`}
          </PremiumButton>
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
      <VideoPayFields amount={amount} value={pay} onChange={setPay} givingBack={givingBack} testid="video-take-payment" />
    </ModalSurface>
  );
}
