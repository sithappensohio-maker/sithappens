import { emitRegisterChanged } from "../../lib/registerBus";
import { openDrawer as posOpenDrawer, printReceipt as posPrintReceipt } from "../../lib/posAgent";

// How money changes hands at the desk for a video session. The server's
// list is domains/video_sessions/in_person.py METHODS. "stripe_terminal" is
// the card reader (charged from VideoTakePaymentModal); "card" is a card
// taken some other way, which is only recorded.
export const READER = "stripe_terminal";
export const PAY_METHODS = [
  ["cash", "Cash"], [READER, "Card reader"], ["check", "Check"], ["venmo", "Venmo"], ["paypal", "PayPal"],
  ["card", "Card (taken another way)"], ["other", "Other"],
];
const WORDS = { cash: "cash", [READER]: "card reader", check: "check", venmo: "Venmo", paypal: "PayPal", card: "card",
                other: "another way", online: "card online", split: "more than one way" };
export const payWord = (method) => WORDS[method] || "";

const money = (n) => `$${Number(n || 0).toFixed(2)}`;
const cents = (n) => Math.round(Number(n) * 100) / 100;

// A blank "how they paid": one way, or (split) two ways whose amounts make up the price.
export const emptyPay = (over = {}) => ({ method: "", tendered: "", split: false, amount: "", method2: "", ...over });

// The parts the payment is made of: one, or two when split (the second is
// whatever is left of the price). [{ method, amount }]
export function payParts(value, total) {
  if (!value?.method) return [];
  if (!value.split) return [{ method: value.method, amount: cents(total) }];
  const first = cents(value.amount);
  return [{ method: value.method, amount: first }, { method: value.method2 || "", amount: cents(Number(total) - first) }];
}

// How much of it goes on the card reader (0 when none does).
export function readerAmount(value, total, { givingBack = false } = {}) {
  if (givingBack) return 0;
  return payParts(value, total).filter((p) => p.method === READER).reduce((sum, p) => sum + p.amount, 0);
}

// Whether the desk has said enough to take `total`: a way of paying; for
// cash on its own the amount handed over (at least what is due); for a
// split, two different ways and an amount that leaves something for both.
// The card reader needs nothing typed: the charge itself is the next step.
export function payReady(value, total, { givingBack = false } = {}) {
  if (!value?.method) return false;
  if (givingBack) return true;
  if (value.split) {
    const [a, b] = payParts(value, total);
    return !!b.method && b.method !== a.method && String(value.amount ?? "").trim() !== ""
      && Number.isFinite(a.amount) && a.amount > 0.004 && b.amount > 0.004;
  }
  if (value.method !== "cash") return true;
  const handed = Number(value.tendered);
  return String(value.tendered ?? "").trim() !== "" && Number.isFinite(handed) && handed >= Number(total || 0) - 0.005;
}

// What is sent to the server. `providerRef` is Stripe's id for a card-reader
// charge that has gone through. Paid one way: never an amount (the server
// uses the session's price). Split: the parts, with their amounts.
export function payBody(value, { givingBack = false, providerRef = null, total = 0 } = {}) {
  const ref = (method) => (method === READER && providerRef ? { provider_ref: providerRef } : {});
  if (value.split && !givingBack) {
    return { tenders: payParts(value, total).map((p) => ({ method: p.method, amount: p.amount, ...ref(p.method) })) };
  }
  const cash = value.method === "cash" && !givingBack;
  return { method: value.method, tendered_amount: cash ? Number(value.tendered) : null, ...ref(value.method) };
}

// After the server has recorded money at the desk: tell the Register
// screens their numbers changed, pop the cash drawer and print the receipt
// where a register computer is set up (the server only sends a print token
// when Receipts is set to print by itself). Best-effort: the payment is
// already recorded.
export function afterDeskMoney(taken) {
  emitRegisterChanged();
  if (taken?.pos_open_drawer_token) posOpenDrawer(taken.pos_open_drawer_token).catch(() => {});
  if (taken?.pos_print_receipt_token) posPrintReceipt(taken.pos_print_receipt_token).catch(() => {});
}

const inputClass = "w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none disabled:opacity-50";
const labelClass = "text-[13px] font-black text-shTextMuted uppercase tracking-widest block";

/**
 * "How did they pay?" for a video session taken at the desk — or, with
 * `givingBack`, "how did you give it back?" (never the card reader: a
 * reader payment is refunded to its card by the app, and never split).
 *
 * The total is never typed: it is the session's price. Paid one way, cash
 * asks for what was handed over and shows the change, like every other cash
 * screen here. "Split between two ways" asks how much goes the first way
 * and puts the rest on the second.
 */
export default function VideoPayFields({ amount, value, onChange, givingBack = false, locked = false, readerNote = "", testid = "video-pay" }) {
  const handed = Number(value.tendered);
  const change = value.method === "cash" && Number.isFinite(handed) ? handed - Number(amount || 0) : null;
  const methods = givingBack ? PAY_METHODS.filter(([key]) => key !== READER) : PAY_METHODS;
  const split = !!value.split && !givingBack;
  const [first, second] = split ? payParts(value, amount) : [];
  const typedAmount = String(value.amount ?? "").trim() !== "";
  const badAmount = split && typedAmount && !(first && first.amount > 0.004 && second.amount > 0.004);
  const usesReader = readerAmount(value, amount, { givingBack }) > 0;
  return (
    <div className="space-y-3" data-testid={testid}>
      <div>
        <label className={labelClass} htmlFor={`${testid}-method`}>
          {givingBack ? "How you gave it back" : split ? "First way they paid" : "How they paid"}
        </label>
        <select id={`${testid}-method`} value={value.method} data-testid={`${testid}-method`} className={inputClass} disabled={locked}
                onChange={(e) => onChange({ ...value, method: e.target.value, method2: value.method2 === e.target.value ? "" : value.method2 })}>
          <option value="">Choose…</option>
          {methods.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div>
      {split && (
        <>
          <div>
            <label className={labelClass} htmlFor={`${testid}-amount`}>Amount that way</label>
            <input id={`${testid}-amount`} type="number" inputMode="decimal" min={0} step="0.01" value={value.amount ?? ""} disabled={locked}
                   data-testid={`${testid}-amount`} className={inputClass} placeholder="0.00"
                   onChange={(e) => onChange({ ...value, amount: e.target.value })} />
            {badAmount && (
              <p className="text-[14px] mt-1 text-red-400" data-testid={`${testid}-amount-error`}>
                Enter an amount between $0.01 and {money(Number(amount) - 0.01)}, so there is something left for the second way.
              </p>
            )}
          </div>
          <div>
            <label className={labelClass} htmlFor={`${testid}-method2`}>
              The rest{typedAmount && !badAmount ? ` (${money(second.amount)})` : ""} by
            </label>
            <select id={`${testid}-method2`} value={value.method2 || ""} data-testid={`${testid}-method2`} className={inputClass} disabled={locked}
                    onChange={(e) => onChange({ ...value, method2: e.target.value })}>
              <option value="">Choose…</option>
              {PAY_METHODS.filter(([key]) => key !== value.method).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </div>
          {[value.method, value.method2].includes("cash") && (
            <p className="text-[13px] text-shTextMuted" data-testid={`${testid}-split-cash-note`}>
              The cash amount is the cash you keep. If they hand over more, give the change by hand.
            </p>
          )}
        </>
      )}
      {!split && value.method === "cash" && !givingBack && (
        <div>
          <label className={labelClass} htmlFor={`${testid}-tendered`}>Cash handed over</label>
          <input id={`${testid}-tendered`} type="number" inputMode="decimal" min={0} step="0.01" value={value.tendered ?? ""}
                 data-testid={`${testid}-tendered`} className={inputClass} placeholder={Number(amount || 0).toFixed(2)}
                 onChange={(e) => onChange({ ...value, tendered: e.target.value })} />
          {change !== null && String(value.tendered ?? "").trim() !== "" && (
            <p className="text-[14px] mt-1" data-testid={`${testid}-change`}
               style={{ color: change < -0.005 ? "#f87171" : "var(--sh-text-muted)" }}>
              {change < -0.005 ? `That is ${money(-change)} short of ${money(amount)}.` : `Change to give: ${money(change)}`}
            </p>
          )}
        </div>
      )}
      {usesReader && readerNote && (
        <p className="text-[13px] text-shTextMuted" data-testid={`${testid}-reader-note`}>{readerNote}</p>
      )}
      {[value.method, split ? value.method2 : ""].includes("card") && !givingBack && (
        <p className="text-[13px] text-shTextMuted" data-testid={`${testid}-card-note`}>
          This records a card payment you have already taken. It does not charge the card reader: choose "Card reader" for that.
        </p>
      )}
      {!givingBack && (
        <button type="button" disabled={locked} data-testid={`${testid}-split-toggle`}
                onClick={() => onChange(split ? { ...value, split: false, amount: "", method2: "" } : { ...value, split: true, tendered: "" })}
                className="text-[14px] font-bold underline text-shText disabled:opacity-50 min-h-[44px]">
          {split ? "Pay it all one way" : "Split between two ways"}
        </button>
      )}
    </div>
  );
}
