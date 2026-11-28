import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { printReceipt as posPrintReceipt } from "../../lib/posAgent";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";

const money = (n) => `${Number(n) < 0 ? "-" : ""}$${Math.abs(Number(n || 0)).toFixed(2)}`;

/**
 * The receipt for a video session paid at the desk: see it, print it on the
 * front-desk printer, or email it to the client.
 *
 * It is the same kind of receipt as an account payment's, so it is read
 * and emailed through the app's ordinary receipt routes
 * (`/receipts/tab_payment/<receipt id>`). Printing asks the server for a
 * one-use token and hands it to the front-desk printer program, which
 * fetches the receipt itself: this screen never sends receipt contents to
 * a printer. Nothing here moves money.
 */
export default function VideoReceiptModal({ session, onClose }) {
  const [receipt, setReceipt] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");   // "print" | "email"
  const acting = useRef(false);
  const path = `/receipts/tab_payment/${session.receipt_id}`;

  useEffect(() => {
    let live = true;
    api.get(path)
      .then((r) => { if (live) setReceipt(r.data); })
      .catch((e) => { if (live) setError(formatErr(e?.response?.data?.detail) || "Couldn't load the receipt. Please try again."); });
    return () => { live = false; };
  }, [path]);

  const run = async (what, work) => {
    if (acting.current) return;
    acting.current = true;
    setBusy(what);
    try { await work(); } finally { acting.current = false; setBusy(""); }
  };

  const print = () => run("print", async () => {
    try {
      const { data } = await api.post(`/admin/video-sessions/${session.id}/receipt/print-token`);
      const out = await posPrintReceipt(data.print_receipt_token);
      if (out?.ok) toast.success("Sent to the front-desk printer.");
      else toast.error(out?.error || "The receipt didn't print. Is the front-desk printer on?");
    } catch (e) {
      toast.error(formatErr(e?.response?.data?.detail) || "The receipt couldn't be printed.");
    }
  });

  const email = () => run("email", async () => {
    try {
      await api.post(`${path}/email`, {});
      toast.success("Receipt emailed to the client.");
    } catch (e) {
      toast.error(formatErr(e?.response?.data?.detail) || "The receipt couldn't be emailed.");
    }
  });

  return (
    <ModalSurface
      title="Receipt"
      onClose={onClose}
      maxWidth="max-w-md"
      testId="video-receipt-modal"
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <PremiumButton variant="ghost" type="button" onClick={onClose} data-testid="video-receipt-close">Close</PremiumButton>
          <PremiumButton variant="secondary" type="button" disabled={!receipt || !!busy} onClick={email} data-testid="video-receipt-email">
            <i className="fas fa-envelope" />{busy === "email" ? "Sending…" : "Email to client"}
          </PremiumButton>
          <PremiumButton type="button" disabled={!receipt || !!busy} onClick={print} data-testid="video-receipt-print">
            <i className="fas fa-print" />{busy === "print" ? "Printing…" : "Print"}
          </PremiumButton>
        </div>
      )}
    >
      {error && <p className="text-[14px] text-red-400" role="alert" data-testid="video-receipt-error">{error}</p>}
      {!receipt && !error && <p className="text-[14px] text-shTextMuted">Loading the receipt…</p>}
      {receipt && (
        <div className="rounded-md border border-shBorder p-4 text-[15px] text-shText" data-testid="video-receipt-body">
          {receipt.business_name && <p className="text-center font-black">{receipt.business_name}</p>}
          <p className="text-center text-[13px] text-shTextMuted">
            Receipt #{receipt.receipt_number}{receipt.date_time ? ` · ${new Date(receipt.date_time).toLocaleString()}` : ""}
          </p>
          <p className="text-[14px] text-shTextMuted mt-3">
            {receipt.client_name}{receipt.staff_name ? ` · taken by ${receipt.staff_name}` : ""}
          </p>
          <div className="mt-2 border-t border-shBorder">
            {(receipt.line_items || []).map((li, i) => (
              <div key={i} className="flex items-start justify-between gap-3 py-2 border-b border-shBorder" data-testid={`video-receipt-line-${i}`}>
                <span className="min-w-0">{li.description}</span>
                <span className="font-bold whitespace-nowrap">{money(li.amount)}</span>
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between gap-3 py-2 font-black" data-testid="video-receipt-paid">
            <span>Paid</span><span>{money(receipt.payment_amount)}</span>
          </div>
          <p className="text-[14px] text-shTextMuted" data-testid="video-receipt-how">Payment: {receipt.payment_method}</p>
          {receipt.tendered_amount != null && (
            <p className="text-[14px] text-shTextMuted" data-testid="video-receipt-cash">
              Cash received {money(receipt.tendered_amount)} · change {money(receipt.change_given)}
            </p>
          )}
        </div>
      )}
    </ModalSurface>
  );
}
