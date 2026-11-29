import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";

const METHODS = ["cash", "check", "venmo", "paypal", "card", "transfer", "other"];
const METHOD_LABELS = {
  cash: "Cash", check: "Check", venmo: "Venmo", paypal: "PayPal", card: "Card (record only)",
  transfer: "Transfer", other: "Other", stripe_terminal: "Back to the card (card reader)",
};

// How the visit's money was really taken: on a credits visit the money part
// is on cash_payment_method.
function paidWith(booking) {
  return (booking?.payment_method === "credits" ? booking?.cash_payment_method : booking?.payment_method) || "";
}

function money(value) {
  return `$${(Number(value) || 0).toFixed(2)}`;
}

function clock(iso) {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
}

export default function FinancialCorrectionModal({ booking, onClose, onSaved }) {
  const [action, setAction] = useState("charge");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  // A visit paid on the card reader can be refunded straight back to that card.
  // That choice is only offered for such a visit, and the list always contains
  // whatever is selected: a selection the list didn't have used to show as
  // "cash" while still refunding the card.
  const readerPaid = paidWith(booking) === "stripe_terminal";
  const methodChoices = readerPaid ? ["stripe_terminal", ...METHODS] : METHODS;
  const [method, setMethod] = useState(() => (methodChoices.includes(paidWith(booking)) ? paidWith(booking) : "card"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Reopen: the next checkout prices late pickup / daycare hours from when
  // the dog really left — the recorded checkout time, unless staff say it
  // was a mistake and the dog hasn't gone yet (audit #14).
  const [notLeftYet, setNotLeftYet] = useState(false);
  // Payment rebuild Phase 1 — one stable key per modal-open, so a double-
  // click or network retry of the same refund resolves to the original
  // result instead of creating a second real refund. Not regenerated on
  // every submit attempt within this same modal session.
  const [refundIdempotencyKey] = useState(() => (
    window.crypto?.randomUUID ? window.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`
  ));
  // Same idea for charge / discount / write-off.
  const [adjustmentKey] = useState(() => (
    window.crypto?.randomUUID ? window.crypto.randomUUID() : `adj-${Date.now()}-${Math.random().toString(36).slice(2)}`
  ));
  // What's still owed lives on the bill — the visit's own "due" isn't updated
  // when the bill is paid later, so show (and let the server cap by) the bill.
  const [bill, setBill] = useState(null);
  useEffect(() => {
    if (!booking?.id) return;
    api.get(`/bookings/${booking.id}/invoice`).then(({ data }) => setBill(data || null)).catch(() => setBill(null));
  }, [booking?.id]);

  const paidCash = Number(booking?.amount_paid || 0) > 0
    ? Number(booking.amount_paid)
    : Number(booking?.cash_revenue || 0);
  const maxRefund = Math.max(0, paidCash - (Number(booking?.financial_refund_total || 0) || 0));
  const balanceDue = bill ? (Number(bill.balance || 0) || 0) : (Number(booking?.balance_due || 0) || 0);
  const needsAmount = action !== "reopen";
  const canSubmit = useMemo(() => {
    if (reason.trim().length < (action === "reopen" ? 5 : 3)) return false;
    if (!needsAmount) return true;
    return Number(amount) > 0;
  }, [action, amount, needsAmount, reason]);

  const submit = async () => {
    if (!canSubmit || busy) return;
    setBusy(true);
    setError("");
    try {
      let response;
      if (action === "refund") {
        response = await api.post(`/bookings/${booking.id}/refund`, {
          amount: Number(amount), payment_method: method, reason: reason.trim(),
          refund_idempotency_key: refundIdempotencyKey,
        });
      } else if (action === "reopen") {
        response = await api.post(`/bookings/${booking.id}/reopen-checkout`, { reason: reason.trim(), departure_stands: !notLeftYet });
      } else {
        response = await api.post(`/bookings/${booking.id}/financial-adjustment`, {
          kind: action, amount: Number(amount), reason: reason.trim(), idempotency_key: adjustmentKey,
        });
      }
      onSaved?.(response.data);
      onClose();
    } catch (e) {
      setError(e?.response?.data?.detail || e.message || "Correction failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[80] bg-black/75 backdrop-blur-sm overflow-y-auto p-4 grid place-items-start sm:place-items-center" onMouseDown={(e)=>{ if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-xl my-8 bg-bgCard border border-shBorder rounded-2xl shadow-2xl sh-modal-surface" onMouseDown={(e)=>e.stopPropagation()} data-testid="financial-correction-modal">
        <div className="p-5 border-b border-shBorder flex items-start justify-between gap-4">
          <div>
            <p className="text-[11px] uppercase tracking-[0.3em] font-black text-shAccent">Locked financial record</p>
            <h2 className="text-xl font-black text-shText mt-1">{booking.dog_name} · {booking.service_name || booking.service_type}</h2>
            <p className="text-sm text-shTextMuted mt-1">Charged {money(booking.actual_price)} · Paid {money(paidCash)} · Due {money(balanceDue)}{Number(booking.financial_refund_total || 0) > 0 ? ` · Refunded ${money(booking.financial_refund_total)}` : ""}</p>
          </div>
          <button onClick={onClose} className="text-shTextMuted hover:text-shText"><i className="fas fa-times"/></button>
        </div>

        <div className="p-5 space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {[
              ["charge", "Add charge", "fa-plus-circle"],
              ["discount", "Discount", "fa-tag"],
              ["writeoff", "Write off", "fa-eraser"],
              ["refund", "Refund", "fa-rotate-left"],
            ].map(([key,label,icon]) => (
              <button key={key} onClick={()=>setAction(key)} className={`rounded-lg border p-3 text-left ${action===key ? "border-shAccent bg-shAccent/10 text-shText" : "border-shBorder bg-[var(--sh-card-base)] text-shTextMuted hover:border-shAccent/50"}`}>
                <i className={`fas ${icon} mr-1`}/><span className="text-[12px] uppercase tracking-widest font-black">{label}</span>
              </button>
            ))}
          </div>

          <button onClick={()=>setAction("reopen")} className={`w-full rounded-lg border p-3 text-left ${action==="reopen" ? "border-shSecondary bg-shSecondary/10 text-shText" : "border-shBorder bg-[var(--sh-card-base)] text-shTextMuted hover:border-shSecondary/50"}`}>
            <i className="fas fa-lock-open mr-2"/><span className="text-[12px] uppercase tracking-widest font-black">Reopen checkout only when no money or credits were used</span>
          </button>

          {needsAmount && (
            <div>
              <label className="text-[11px] uppercase tracking-widest text-shTextMuted font-black">Amount</label>
              <input type="number" min="0.01" step="0.01" value={amount} onChange={(e)=>setAmount(e.target.value)} autoFocus
                     className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-lg p-3 text-shText text-xl font-black focus:border-shAccent focus:outline-none" />
              {action === "refund" && <p className="text-xs text-shTextMuted mt-1">Maximum cash refund: {money(maxRefund)}</p>}
              {(action === "discount" || action === "writeoff") && <p className="text-xs text-shTextMuted mt-1" data-testid="correction-owed-note">These can only reduce what's still owed{bill ? ` on the bill (${money(balanceDue)})` : ""}. Refund money already collected instead.</p>}
            </div>
          )}

          {action === "reopen" && (
            <label className="flex items-start gap-2 text-sm text-shText" data-testid="reopen-not-left-label">
              <input type="checkbox" className="mt-1" checked={notLeftYet} onChange={(e)=>setNotLeftYet(e.target.checked)} data-testid="reopen-not-left"/>
              <span>
                The dog hasn't actually left yet — it was checked out by mistake.
                <span className="block text-xs text-shTextMuted mt-0.5">
                  {notLeftYet
                    ? "The next checkout works out late pickup and daycare hours from when you check the dog out again."
                    : `Late pickup and daycare hours stay based on when the dog left${clock(booking.reopen_departure_at || booking.checked_out_at) ? ` (${clock(booking.reopen_departure_at || booking.checked_out_at)})` : ""}.`}
                </span>
              </span>
            </label>
          )}

          {action === "refund" && (
            <div>
              <label className="text-[11px] uppercase tracking-widest text-shTextMuted font-black">Refund method</label>
              <select value={method} onChange={(e)=>setMethod(e.target.value)} data-testid="correction-refund-method" className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-lg p-3 text-shText">
                {methodChoices.map((m)=><option value={m} key={m}>{METHOD_LABELS[m] || m}</option>)}
              </select>
              {readerPaid && (
                <p className="text-xs text-shTextMuted mt-1" data-testid="correction-refund-method-note">
                  {method === "stripe_terminal"
                    ? "This sends the money back to the customer's card. Don't hand over cash as well."
                    : "This only records the refund. Nothing goes back to the customer's card."}
                </p>
              )}
            </div>
          )}

          <div>
            <label className="text-[11px] uppercase tracking-widest text-shTextMuted font-black">Required reason</label>
            <textarea rows={3} value={reason} onChange={(e)=>setReason(e.target.value)} placeholder="Explain exactly why this correction is needed."
                      className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-lg p-3 text-shText resize-none focus:border-shAccent focus:outline-none" />
          </div>

          {error && <div className="bg-red-500/10 border border-red-500/40 text-red-300 rounded-lg p-3 text-sm font-bold">{error}</div>}

          <div className="bg-shSecondary/5 border border-shSecondary/25 rounded-lg p-3 text-xs text-shTextMuted">
            <i className="fas fa-shield-halved text-shSecondary mr-2"/>The original checkout remains in history. This action creates a separate audit event instead of rewriting or deleting the old record.
          </div>

          <div className="flex justify-end gap-2">
            <button onClick={onClose} className="px-4 py-2 rounded border border-shBorder text-shTextMuted font-black uppercase tracking-widest text-xs">Cancel</button>
            <button onClick={submit} disabled={!canSubmit || busy} className="px-5 py-2 rounded bg-shAccent text-black font-black uppercase tracking-widest text-xs disabled:opacity-40">
              {busy ? "Saving…" : action === "refund" ? "Record refund" : action === "reopen" ? "Reopen safely" : "Record adjustment"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
