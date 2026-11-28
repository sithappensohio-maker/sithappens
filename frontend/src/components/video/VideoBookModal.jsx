import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { addDaysISO, todayISO } from "../../lib/date";
import { leaveTo } from "../../lib/leavePage";
import { isCheckoutRestart } from "../../lib/shopPolish";
import { formatTime12 } from "../../lib/videoSessions";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";
import VideoSlotPicker from "./VideoSlotPicker";

const money = (n) => `$${Number(n || 0).toFixed(2)}`;
const newKey = () => ((typeof crypto !== "undefined" && crypto.randomUUID)
  ? crypto.randomUUID() : `video-${Date.now()}-${Math.random().toString(36).slice(2)}`);

/**
 * Send the client to the card page for a video session that is booked but
 * not paid for. The same key resumes the same checkout unless the server
 * says that one is finished for good. Shared by "Book & pay" and "Finish
 * paying".
 */
export async function payForVideoSession(pay, keyRef) {
  if (!keyRef.current) keyRef.current = newKey();
  try {
    const { data } = await api.post("/shop/checkout", {
      items: [{ kind: pay.kind, ref_id: pay.ref_id, quantity: 1 }],
      idempotency_key: keyRef.current,
    });
    leaveTo(data.url); // the Stripe card page
  } catch (e) {
    if (isCheckoutRestart(e)) keyRef.current = null;
    throw e;
  }
}

/**
 * A client books a video session: dog, day, an open start time, then pay.
 * The booking is saved first (it holds the time for a few minutes), then
 * the card page opens. Nothing is confirmed until the payment lands.
 */
export default function VideoBookModal({ info, dogs = [], defaultDogId = "", onClose, onBooked }) {
  const [dogId, setDogId] = useState(
    dogs.some((d) => d.id === defaultDogId) ? defaultDogId : (dogs.length === 1 ? dogs[0].id : ""));
  const [when, setWhen] = useState({ date: "", time: "" });
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  const payKey = useRef(null);
  const held = useRef(null); // the booking already saved by an earlier press

  useEffect(() => { if (!dogId && dogs.length === 1) setDogId(dogs[0].id); }, [dogs, dogId]);
  // A different dog, day or time is a different booking.
  useEffect(() => { held.current = null; payKey.current = null; }, [dogId, when.date, when.time]);

  const price = Number(info?.price || 0);
  const ready = dogId && when.date && when.time && !busy;
  const maxDate = info?.max_advance_days ? addDaysISO(todayISO(), Number(info.max_advance_days)) : "";

  const submit = async () => {
    if (!ready || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      if (!held.current) {
        const { data } = await api.post("/portal/video-sessions", {
          dog_id: dogId, date: when.date, time: when.time, notes: notes.trim(),
        });
        held.current = data;
        onBooked?.(data);
      }
      const booked = held.current;
      if (!booked.pay) {
        toast.success(`You're booked for ${booked.date_label} at ${formatTime12(booked.time)}.`);
        onClose?.();
        return;
      }
      await payForVideoSession(booked.pay, payKey); // leaves the page; stay "busy" while it does
    } catch (e) {
      const status = e?.response?.status;
      setError(formatErr(e?.response?.data?.detail) || "That didn't go through. Please try again.");
      if (!held.current && status === 409) setWhen((w) => ({ ...w, time: "" })); // the time went: pick again
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <ModalSurface
      title="Book a video help session"
      onClose={busy ? undefined : onClose}
      maxWidth="max-w-lg"
      testId="video-book-modal"
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <PremiumButton variant="ghost" type="button" disabled={busy} onClick={onClose} data-testid="video-book-cancel">Not now</PremiumButton>
          <PremiumButton type="button" disabled={!ready} onClick={submit} data-testid="video-book-submit">
            <i className="fas fa-video" />
            {busy ? (price > 0 ? "Opening the card page…" : "Booking…") : (price > 0 ? `Book & pay ${money(price)}` : "Book session")}
          </PremiumButton>
        </div>
      )}
    >
      <div className="space-y-4">
        <p className="text-[15px] text-shText">
          A {info?.duration_minutes || 60}-minute video call with your trainer, from home. Your dog stays with you.
          {price > 0 ? ` ${money(price)}, paid by card when you book.` : ""}
        </p>

        <div>
          <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest" htmlFor="video-book-dog">Which dog is this about?</label>
          {dogs.length === 0 ? (
            <p className="text-[14px] text-shTextMuted mt-1" data-testid="video-book-no-dogs">Add your dog to your account first, then come back to book.</p>
          ) : (
            <select
              id="video-book-dog"
              value={dogId}
              onChange={(e) => setDogId(e.target.value)}
              data-testid="video-book-dog"
              className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none"
            >
              <option value="">Choose a dog…</option>
              {dogs.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          )}
        </div>

        <VideoSlotPicker date={when.date} time={when.time} onChange={setWhen} testid="video-book-slots" maxDate={maxDate} />

        <div>
          <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest" htmlFor="video-book-notes">
            What do you need help with? (optional)
          </label>
          <textarea
            id="video-book-notes"
            rows={3}
            maxLength={1000}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            data-testid="video-book-notes"
            className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none"
          />
        </div>

        {when.date && when.time && (
          <p className="text-[14px] text-shTextMuted" data-testid="video-book-summary">
            {price > 0
              ? `Your time is held for a few minutes while you pay. It is confirmed once the ${money(price)} payment goes through.`
              : "Nothing to pay. You'll get a confirmation email with how to join."}
          </p>
        )}
        {error && <p className="text-[14px] text-red-400" role="alert" data-testid="video-book-error">{error}</p>}
      </div>
    </ModalSurface>
  );
}
