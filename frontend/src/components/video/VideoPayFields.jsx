import { emitRegisterChanged } from "../../lib/registerBus";
import { openDrawer as posOpenDrawer } from "../../lib/posAgent";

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
                other: "another way", online: "card online" };
export const payWord = (method) => WORDS[method] || "";

const money = (n) => `$${Number(n || 0).toFixed(2)}`;

// Whether the desk has said enough to take `amount`: a way of paying, and
// for cash the amount handed over (at least what is due). The card reader
// needs nothing typed: the charge itself is the next step.
export function payReady(value, amount, { givingBack = false } = {}) {
  if (!value?.method) return false;
  if (value.method !== "cash" || givingBack) return true;
  const handed = Number(value.tendered);
  return String(value.tendered ?? "").trim() !== "" && Number.isFinite(handed) && handed >= Number(amount || 0) - 0.005;
}

// `providerRef` is Stripe's id for a card-reader charge that has gone through.
export function payBody(value, { givingBack = false, providerRef = null } = {}) {
  const cash = value.method === "cash" && !givingBack;
  return {
    method: value.method, tendered_amount: cash ? Number(value.tendered) : null,
    ...(value.method === READER && providerRef ? { provider_ref: providerRef } : {}),
  };
}

// After the server has recorded money at the desk: tell the Register
// screens their numbers changed, and pop the cash drawer where a register
// computer is set up. Best-effort: the payment is already recorded.
export function afterDeskMoney(taken) {
  emitRegisterChanged();
  if (taken?.pos_open_drawer_token) posOpenDrawer(taken.pos_open_drawer_token).catch(() => {});
}

const inputClass = "w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none disabled:opacity-50";
const labelClass = "text-[13px] font-black text-shTextMuted uppercase tracking-widest block";

/**
 * "How did they pay?" for a video session taken at the desk — or, with
 * `givingBack`, "how did you give it back?" (never the card reader: a
 * reader payment is refunded to its card by the app). The amount is never
 * typed: it is the session's price. Cash asks for what was handed over and
 * shows the change, like every other cash screen here.
 */
export default function VideoPayFields({ amount, value, onChange, givingBack = false, locked = false, readerNote = "", testid = "video-pay" }) {
  const handed = Number(value.tendered);
  const change = value.method === "cash" && Number.isFinite(handed) ? handed - Number(amount || 0) : null;
  const methods = givingBack ? PAY_METHODS.filter(([key]) => key !== READER) : PAY_METHODS;
  return (
    <div className="space-y-3" data-testid={testid}>
      <div>
        <label className={labelClass} htmlFor={`${testid}-method`}>{givingBack ? "How you gave it back" : "How they paid"}</label>
        <select id={`${testid}-method`} value={value.method} data-testid={`${testid}-method`} className={inputClass} disabled={locked}
                onChange={(e) => onChange({ ...value, method: e.target.value })}>
          <option value="">Choose…</option>
          {methods.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </div>
      {value.method === "cash" && !givingBack && (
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
      {value.method === READER && !givingBack && readerNote && (
        <p className="text-[13px] text-shTextMuted" data-testid={`${testid}-reader-note`}>{readerNote}</p>
      )}
      {value.method === "card" && !givingBack && (
        <p className="text-[13px] text-shTextMuted" data-testid={`${testid}-card-note`}>
          This records a card payment you have already taken. It does not charge the card reader: choose "Card reader" for that.
        </p>
      )}
    </div>
  );
}
