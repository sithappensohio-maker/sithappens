/* One card-reader charge, as a control: the Charge button, waiting for the
   card, the card going through, a decline or timeout with Try again, and
   "Card already charged? Find that payment". Driven by
   lib/useStripeTerminalCharge (pass its return value as `charge`); the
   server routes are the Register's own (/pos/terminal/charges...).

   Moved out of CheckoutModal.jsx unchanged so a photo order's payment can
   use the same control instead of a second copy. `notUsedWord` is the one
   thing a caller may say differently: the link that gives a charged card
   back when the payment is not going ahead. */
import { useEffect, useState } from "react";
import { api } from "../lib/api";

// One card-reader charge: idle "Charge $X" button → waiting-for-the-reader
// status (with Cancel) → succeeded confirmation, or a declined/timed-out
// error with Retry. Two of these render side by side when a checkout owes
// money for both the stay and pickup merchandise — see CheckoutModal's
// stripe_terminal branch for why that's two separate real charges, not one.
export default function TerminalChargeControl({ label, amount, charge, testIdSuffix, bookingId, notUsedWord = "Not checking out? Refund this to the card" }) {
  const c = charge.charge;
  // A card that was already charged for this exact amount but never used (the
  // screen was closed, or the checkout was refused): find it and use it,
  // rather than charging the customer a second time.
  const [found, setFound] = useState(null);   // null = not looked yet; "loading"; "error"; or a list
  const findPaid = async () => {
    setFound("loading");
    try {
      const { data } = await api.get("/pos/terminal/unapplied-charges", { params: { amount: Math.round(amount * 100) / 100, ...(bookingId ? { booking_id: bookingId } : {}) } });
      setFound(data?.charges || []);
    } catch { setFound("error"); }
  };
  useEffect(() => { setFound(null); }, [amount]);
  const [swapping, setSwapping] = useState(false);
  const [swapErr, setSwapErr] = useState("");
  const swap = async (thenCharge = true) => {
    if (swapping || !c?.paymentIntentId) return;
    setSwapping(true); setSwapErr("");
    try {
      await api.post(`/pos/terminal/charges/${c.paymentIntentId}/refund-unused`);
      charge.reset();
      if (thenCharge !== false && amount > 0) charge.start(amount);
    } catch (e) {
      setSwapErr(e?.response?.data?.detail || "Could not refund the card. Try again in a moment.");
    }
    setSwapping(false);
  };
  if (!c) {
    return (
      <div className="space-y-1.5">
        <button type="button" onClick={() => charge.start(amount)} data-testid={`checkout-terminal-charge-${testIdSuffix}`}
                className="w-full min-h-[44px] rounded-xl border border-shGreen/50 text-shGreen text-[12px] font-black uppercase tracking-widest">
          <i className="fas fa-credit-card mr-1.5"/>{label} · ${amount.toFixed(2)} on the reader
        </button>
        {found === null && (
          <button type="button" onClick={findPaid} data-testid={`checkout-terminal-find-${testIdSuffix}`}
                  className="text-[12px] text-gray-400 underline hover:text-white">
            Card already charged? Find that payment
          </button>
        )}
        {found === "loading" && <p className="text-[12px] text-gray-400"><i className="fas fa-circle-notch fa-spin mr-1.5"/>Looking for the payment…</p>}
        {found === "error" && <p className="text-[12px] text-red-400">Couldn't look up card payments. Try again in a moment.</p>}
        {Array.isArray(found) && found.length === 0 && (
          <p className="text-[12px] text-gray-400" data-testid={`checkout-terminal-find-none-${testIdSuffix}`}>
            No unused card payment of ${amount.toFixed(2)} in the last day and a half.
          </p>
        )}
        {Array.isArray(found) && found.map((p) => (
          <div key={p.payment_intent_id} className="flex items-center justify-between gap-2 rounded-lg border border-shGreen/40 bg-shGreen/5 p-2.5">
            <p className="text-[13px] text-gray-200">
              ${Number(p.amount).toFixed(2)} paid {new Date(p.created_at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}
              {p.card ? ` · ${p.card}` : ""} — not used yet
              <span className="block text-[12px] text-gray-400" data-testid={`checkout-terminal-from-${p.payment_intent_id}`}>
                {p.started_from === "this_family" ? "Taken on this family's checkout."
                  : p.started_from === "other_checkout" ? "Taken on a DIFFERENT family's checkout. Only use it if you are sure it is this customer's."
                  : p.started_from === "register" ? "Taken at the Register. Only use it if you are sure it is this customer's."
                  : "Check the time and card are this customer's before using it."}
              </span>
            </p>
            <button type="button" onClick={() => charge.adopt(p.payment_intent_id, amount)}
                    data-testid={`checkout-terminal-use-${p.payment_intent_id}`}
                    className="shrink-0 text-[11px] font-black uppercase tracking-widest text-shGreen">
              Use this payment
            </button>
          </div>
        ))}
      </div>
    );
  }
  if (c.phase === "succeeded" && Math.abs(c.amount - amount) > 0.005) {
    // The total changed after the card was charged. The charge is the
    // customer's money: it is given back before the right amount is charged.
    const was = `$${c.amount.toFixed(2)}`;
    const now = `$${amount.toFixed(2)}`;
    return (
      <div className="rounded-lg border border-shOrange/50 bg-shOrange/5 p-2.5 space-y-1.5" data-testid={`checkout-terminal-mismatch-${testIdSuffix}`}>
        <p className="text-[13px] text-shOrange font-black">
          The card was charged {was}, but {amount > 0 ? `the amount due is now ${now}` : "nothing is due on the card now"}.
        </p>
        <p className="text-[12px] text-gray-300">
          {amount > 0
            ? `Refund the ${was} to the card, then charge ${now}. Or change the checkout back so ${was} is due.`
            : `Refund the ${was} to the card, or change the checkout back so it is due.`}
        </p>
        {swapErr && <p className="text-[12px] text-red-400 font-black">{swapErr}</p>}
        <button type="button" onClick={() => swap(true)} disabled={swapping} data-testid={`checkout-terminal-swap-${testIdSuffix}`}
                className="text-[11px] font-black uppercase tracking-widest text-shGreen disabled:opacity-50">
          {swapping ? "Refunding…" : amount > 0 ? `Refund ${was} and charge ${now}` : `Refund ${was} to the card`}
        </button>
      </div>
    );
  }
  if (c.phase === "succeeded") {
    return (
      <div>
        <p className="text-[13px] font-black text-shGreen" data-testid={`checkout-terminal-status-${testIdSuffix}`}>
          <i className="fas fa-check-circle mr-1.5"/>{label} — ${c.amount.toFixed(2)} charged
        </p>
        {/* Not going ahead after all: the money goes back to the card, never just dropped. */}
        <button type="button" onClick={() => swap(false)} disabled={swapping} data-testid={`checkout-terminal-refund-${testIdSuffix}`}
                className="text-[12px] text-gray-400 underline hover:text-white disabled:opacity-50">
          {swapping ? "Refunding…" : notUsedWord}
        </button>
        {swapErr && <p className="text-[12px] text-red-400 font-black">{swapErr}</p>}
      </div>
    );
  }
  if (c.phase === "error") {
    return (
      <div className="rounded-lg border border-red-500/40 bg-red-500/5 p-2.5" data-testid={`checkout-terminal-status-${testIdSuffix}`}>
        <p className="text-[13px] text-red-400 font-black">{c.error}</p>
        <button type="button" onClick={() => charge.start(amount)} data-testid={`checkout-terminal-retry-${testIdSuffix}`}
                className="mt-1.5 text-[11px] font-black uppercase tracking-widest text-shGreen">
          Try again
        </button>
        {c.uncertain && (
          <button type="button" onClick={() => { charge.reset(); findPaid(); }} data-testid={`checkout-terminal-check-${testIdSuffix}`}
                  className="mt-1.5 ml-4 text-[11px] font-black uppercase tracking-widest text-shOrange">
            Check for the payment first
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="flex items-center justify-between rounded-lg border border-shOrange/40 bg-shOrange/5 p-2.5" data-testid={`checkout-terminal-status-${testIdSuffix}`}>
      <p className="text-[13px] text-shOrange font-black"><i className="fas fa-circle-notch fa-spin mr-1.5"/>Waiting for the card — ${c.amount.toFixed(2)}</p>
      <button type="button" onClick={() => charge.cancel()} data-testid={`checkout-terminal-cancel-${testIdSuffix}`}
              className="text-[11px] font-black uppercase tracking-widest text-gray-400">
        Cancel
      </button>
    </div>
  );
}
