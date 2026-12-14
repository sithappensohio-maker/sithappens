/* Photo orders — ring up a photo package for a customer, record who is in
   the shot and how to find the file, take payment through the real register,
   then fulfil afterwards (mark ready, send the digitals, track framed prints).
   Nothing is handed over on the spot; every order is a delivery promise.

   `PhotoOrdersPanel` is shared by anything that sells photos — an event's
   photo booth (Trunk or Treat) and every Photo Special (Howl-O-Ween,
   Christmas, ...). `base` is the owner's admin API path; the server side is
   the one shared engine in backend/domains/photo_orders. `EventPhotosPanel`
   (default export) is the event flavour: it searches registrations. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, formatErr } from "../lib/api";
import { PHOTO_USE_TEXT, photoUseKind } from "../lib/photoUse";
import { toast } from "sonner";
import SharedEventGallery from "./photography/SharedEventGallery";
import { afterDeskMoney } from "./video/VideoPayFields";
import { useStripeTerminalCharge } from "../lib/useStripeTerminalCharge";
import TerminalChargeControl from "./TerminalChargeControl";

export const money = (n) => `$${Number(n || 0).toFixed(2)}`;
// "stripe_terminal" charges the card reader. "card" only records a card that
// was taken some other way; it charges nothing.
export const READER = "stripe_terminal";
export const TENDER_METHODS = [["cash", "Cash"], [READER, "Card reader"], ["check", "Check"], ["venmo", "Venmo"], ["paypal", "PayPal"], ["card", "Card (other)"], ["other", "Other"]];
export const STATUS_META = {
  ordered: { label: "Unpaid", tone: "orange" },
  paid: { label: "Paid", tone: "blue" },
  ready: { label: "Ready", tone: "green" },
  sent: { label: "Sent", tone: "muted" },
  refunded: { label: "Refunded", tone: "red" },  // its register sale was voided, returned or refunded in full
};
export const PRINT_STATUS = [["none", "No print"], ["pending", "Print pending"], ["ready", "Print ready"], ["picked_up", "Picked up"], ["mailed", "Mailed"]];
// Photos are paid for before they are taken. "Waiting for photos" is the
// server's own list of paid orders with no photo numbers yet, oldest first:
// the line for the camera. The server decides who is on it (`waiting_for_photos`).
export const WAITING = "waiting_photos";
const FILTERS = [["all", "All"], ["ordered", "Unpaid"], [WAITING, "Waiting for photos"], ["paid", "Paid"], ["ready", "Ready"], ["sent", "Sent"], ["refunded", "Refunded"]];
const WAITING_REFRESH_MS = 15000;

function newKey() {
  try { return crypto.randomUUID(); } catch { return `k-${Date.now()}-${Math.random().toString(36).slice(2)}`; }
}
export function packageLabel(p) {
  if (!p) return "";
  const parts = [];
  if (p.digitals) parts.push(`${p.digitals} digital${p.digitals === 1 ? "" : "s"}`);
  if (p.print) parts.push(`${p.print} framed print`);
  return parts.join(" + ") || p.name;
}
function fmtWhen(iso) {
  if (!iso) return "";
  try { const d = new Date(iso); return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + " · " + d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }); } catch { return iso; }
}

const inputCls = "w-full mt-1 bg-bgBase border border-bgHover rounded-xl px-3 py-3 text-white text-[16px] focus:border-shGreen outline-none";
const labelCls = "text-[11px] font-black text-shTextMuted uppercase tracking-widest";

function Pill({ tone = "muted", children, testid }) {
  const cls = {
    green: "bg-shGreen/15 text-shGreen ring-1 ring-shGreen/40", orange: "bg-shOrange/15 text-shOrange ring-1 ring-shOrange/40",
    blue: "bg-shBlue/15 text-shBlue ring-1 ring-shBlue/40", red: "bg-red-500/15 text-red-300 ring-1 ring-red-500/40", muted: "bg-shSurfaceRaised text-shTextMuted",
  }[tone];
  return <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-black uppercase tracking-wide whitespace-nowrap ${cls}`} data-testid={testid}>{children}</span>;
}

function Sheet({ title, icon, onClose, children, testid, wide = false }) {
  useEffect(() => { const onKey = (e) => { if (e.key === "Escape") onClose(); }; window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey); }, [onClose]);
  // Drawn on the page itself, not inside whatever holds the order list. Front
  // Desk's Sell Photos is a scrolling window with a blurred backdrop, and a
  // blurred (or framed) parent pins a "fixed" child to itself: scrolled down a
  // long list, this window opened off the top of the screen. Layer 130 keeps
  // it above that window (120) and under the confirm dialogs (200); the layer
  // numbers are spelled plainly here because lib/confirmOnTop.test.js reads
  // every z-class in the source, comments included.
  return createPortal(
    <div className="fixed inset-0 z-[130] flex items-end sm:items-center justify-center bg-black/70 p-0 sm:p-4" onClick={onClose} data-testid={testid}>
      <div className={`bg-bgPanel border border-bgHover rounded-t-2xl sm:rounded-2xl w-full ${wide ? "max-w-2xl" : "max-w-lg"} p-4 sm:p-6 shadow-2xl max-h-[calc(var(--app-height,100vh)_-_1rem)] overflow-y-auto sh-modal-surface`} onClick={(e) => e.stopPropagation()}>
        <div className="flex justify-between items-start mb-3">
          <h3 className="text-lg font-black text-white uppercase italic tracking-tight pr-2"><i className={`fas ${icon} text-shGreen mr-2`} />{title}</h3>
          <button type="button" onClick={onClose} aria-label="Close" data-testid={`${testid}-close`} className="text-gray-400 hover:text-white text-xl min-w-[44px] min-h-[44px]"><i className="fas fa-times" /></button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

/* ---------------- Photo use ----------------
   May we post their photos? Optional: staff ask, and tick only on a yes. A
   linked registration or reservation brings its own answer in already ticked. */
function PhotoUseTick({ kind, checked, onChange, testid }) {
  return (
    <label className="flex items-start gap-3 min-h-[44px] rounded-xl border border-bgHover bg-bgBase p-3 cursor-pointer" data-testid={testid}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="w-5 h-5 mt-0.5 accent-shGreen shrink-0" data-testid={`${testid}-box`} />
      <span className="text-[13px] text-shText leading-relaxed">
        <span className="font-black text-white">OK to post their photos?</span> Ask them, and tick only if they say yes.
        <span className="block text-shTextMuted text-[12px]">&ldquo;{PHOTO_USE_TEXT[kind]}&rdquo;</span>
      </span>
    </label>
  );
}

/* ---------------- New order ---------------- */
const emptyOrder = () => ({ registration_id: null, booking_id: null, client_id: null, primary_contact: "", phone: "", email: "", dogs: "", contestant_numbers: [], shot_ref: "", picked: {}, notes: "", photo_use: false });

function NewOrderSheet({ base, owner, search, searchLabel, searchPlaceholder, linkedLabel, initial, onClose, onCreated }) {
  const [f, setF] = useState(() => ({ ...emptyOrder(), ...(initial || {}) }));
  const [q, setQ] = useState("");
  const [matches, setMatches] = useState([]);
  const [searching, setSearching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const packages = owner.photo_packages || [];
  const set = (k) => (v) => setF((p) => ({ ...p, [k]: v }));

  useEffect(() => {
    if (!search || !q.trim()) { setMatches([]); return undefined; }
    let alive = true; setSearching(true);
    const t = setTimeout(async () => {
      try { const found = await search(q.trim()); if (alive) setMatches((found || []).slice(0, 8)); }
      catch { if (alive) setMatches([]); }
      if (alive) setSearching(false);
    }, 200);
    return () => { alive = false; clearTimeout(t); };
  }, [q, search]);

  // A match is { id, title, tag, sub, fill } — `fill` is merged into the form.
  const pick = (m) => { setF((p) => ({ ...p, ...m.fill })); setQ(""); setMatches([]); };
  // Several packages can go on one order (e.g. digitals plus a print add-on).
  // `picked` is { key: qty }; tapping a card adds or removes it.
  const picked = packages.filter((p) => f.picked[p.key]);
  const total = picked.reduce((sum, p) => sum + p.price * f.picked[p.key], 0);
  const toggle = (key) => setF((p) => { const next = { ...p.picked }; if (next[key]) delete next[key]; else next[key] = 1; return { ...p, picked: next }; });
  const setQty = (key, n) => setF((p) => ({ ...p, picked: { ...p.picked, [key]: Math.max(1, Math.min(10, n)) } }));

  const submit = async (e) => {
    e.preventDefault(); setErr("");
    if (!picked.length) { setErr("Pick a package."); return; }
    if (!f.primary_contact.trim()) { setErr("Who is this for?"); return; }
    if (!f.email.trim()) { setErr("An email is needed to deliver the photos."); return; }
    setBusy(true);
    try {
      const { picked: _picked, ...rest } = f;
      const { data } = await api.post(`${base}/photo-orders`, {
        ...rest, packages: picked.map((p) => ({ key: p.key, qty: f.picked[p.key] })), primary_contact: f.primary_contact.trim(), email: f.email.trim(), phone: f.phone.trim(),
        dogs: f.dogs.split(",").map((s) => s.trim()).filter(Boolean), shot_ref: f.shot_ref.trim(), notes: f.notes.trim(),
      });
      toast.success(`Order ${data.order.order_number} created`);
      onCreated(data);
    } catch (ex) { setErr(formatErr(ex.response?.data?.detail) || "Couldn't create the order."); }
    setBusy(false);
  };

  return (
    <Sheet title="New photo order" icon="fa-camera-retro" onClose={onClose} testid="photo-order-new" wide>
      <form onSubmit={submit} className="space-y-4">
        <div>
          {search && <>
          <p className={labelCls}>{searchLabel} <span className="normal-case font-normal">(or fill in a walk-up below)</span></p>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={searchPlaceholder} className={inputCls} inputMode="search" data-testid="photo-order-search" />
          {(matches.length > 0 || searching) && (
            <div className="mt-1 rounded-xl border border-bgHover bg-bgBase divide-y divide-bgHover" data-testid="photo-order-matches">
              {searching && matches.length === 0 && <p className="px-3 py-2 text-[13px] text-shTextMuted">Searching…</p>}
              {matches.map((m) => (
                <button key={m.id} type="button" onClick={() => pick(m)} data-testid={`photo-order-match-${m.id}`} className="w-full text-left px-3 py-2.5 min-h-[44px] hover:bg-bgHover/40">
                  <span className="font-black text-white">{m.title}</span> {m.tag && <span className="font-mono text-shBlue text-[12px]">{m.tag}</span>}
                  {m.sub && <span className="text-shTextMuted text-[12px]"> · {m.sub}</span>}
                </button>
              ))}
            </div>
          )}
          </>}
          {(f.registration_id || f.booking_id) && <p className="text-[12px] text-shGreen font-black mt-1" data-testid="photo-order-linked"><i className="fas fa-link mr-1" />{linkedLabel}</p>}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div><label className={labelCls}>Name</label><input required value={f.primary_contact} onChange={(e) => set("primary_contact")(e.target.value)} className={inputCls} data-testid="photo-order-name" /></div>
          <div><label className={labelCls}>Email <span className="normal-case font-normal">(for delivery)</span></label><input required type="email" value={f.email} onChange={(e) => set("email")(e.target.value)} className={inputCls} data-testid="photo-order-email" /></div>
          <div><label className={labelCls}>Phone</label><input type="tel" value={f.phone} onChange={(e) => set("phone")(e.target.value)} className={inputCls} data-testid="photo-order-phone" /></div>
          <div><label className={labelCls}>Dogs in the shot <span className="normal-case font-normal">(comma separated)</span></label><input value={f.dogs} onChange={(e) => set("dogs")(e.target.value)} className={inputCls} data-testid="photo-order-dogs" placeholder="Waffles, Pickles" /></div>
          <div><label className={labelCls}>Photo numbers <span className="normal-case font-normal">(leave empty if the photos aren't taken yet)</span></label><input value={f.shot_ref} onChange={(e) => set("shot_ref")(e.target.value)} className={inputCls} data-testid="photo-order-shot" placeholder="e.g. IMG_0412–0418" /></div>
          <div><label className={labelCls}>Notes</label><input value={f.notes} onChange={(e) => set("notes")(e.target.value)} className={inputCls} data-testid="photo-order-notes" placeholder="Family in the shot, costume, anything for editing" /></div>
        </div>
        <div>
          <p className={labelCls}>Packages <span className="normal-case font-normal">(tap every one they want)</span></p>
          <div className="mt-1 grid grid-cols-1 sm:grid-cols-2 gap-2" data-testid="photo-order-packages">
            {packages.map((p) => {
              const on = !!f.picked[p.key];
              return (
              <div key={p.key} className={`rounded-xl border ${on ? "border-shGreen bg-shGreen/10" : "border-bgHover bg-bgBase"}`}>
                <button type="button" onClick={() => toggle(p.key)} aria-pressed={on} data-testid={`photo-order-package-${p.key}`}
                        className="w-full text-left px-3 py-3 min-h-[56px]">
                  <span className="flex items-center justify-between gap-2">
                    <span className="font-black text-white text-[15px]"><i className={`fas ${on ? "fa-square-check text-shGreen" : "fa-square text-shTextMuted"} mr-2`} />{p.name}</span>
                    <span className="font-black text-shGreen tabular-nums">{money(p.price)}</span>
                  </span>
                  <span className="block text-[12px] text-shTextMuted">{packageLabel(p)}{p.popular ? " · Most popular" : ""}</span>
                </button>
                {on && (
                  <div className="flex items-center gap-2 px-3 pb-3">
                    <span className="text-[12px] text-shTextMuted font-black uppercase">Qty</span>
                    <button type="button" onClick={() => setQty(p.key, f.picked[p.key] - 1)} aria-label={`One fewer ${p.name}`} className="w-11 h-11 rounded-xl bg-bgBase border border-bgHover text-white font-black" data-testid={`photo-order-qty-minus-${p.key}`}>−</button>
                    <span className="w-8 text-center text-white font-black tabular-nums" data-testid={`photo-order-qty-${p.key}`}>{f.picked[p.key]}</span>
                    <button type="button" onClick={() => setQty(p.key, f.picked[p.key] + 1)} aria-label={`One more ${p.name}`} className="w-11 h-11 rounded-xl bg-bgBase border border-bgHover text-white font-black" data-testid={`photo-order-qty-plus-${p.key}`}>+</button>
                  </div>
                )}
              </div>
              );
            })}
            {packages.length === 0 && <p className="text-[13px] text-shTextMuted">No packages yet. Add them in the editor under photo packages.</p>}
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className="ml-auto text-[13px] text-shTextMuted">Total <span className="text-white font-black text-[18px] tabular-nums" data-testid="photo-order-total">{money(total)}</span> <span className="text-[11px]">+ tax</span></span>
        </div>
        <PhotoUseTick kind={photoUseKind(base)} checked={!!f.photo_use} onChange={set("photo_use")} testid="photo-order-photo-use" />
        {err && <div className="text-[14px] text-red-300 bg-red-500/10 rounded-xl p-3 font-black" data-testid="photo-order-error">{err}</div>}
        <button type="submit" disabled={busy} data-testid="photo-order-create" className="w-full min-h-[56px] rounded-xl bg-shGreen text-bgHeader font-black text-[15px] uppercase tracking-widest disabled:opacity-50">{busy ? "Saving…" : "Save order & take payment"}</button>
      </form>
    </Sheet>
  );
}

/* ---------------- Payment ----------------
   The card reader. Choosing "Card reader" charges the reader with the
   Register's own routes (lib/useStripeTerminalCharge + TerminalChargeControl,
   the same pair a dog's checkout uses). The moment the card goes through, the
   charge is handed to the order's checkout, where the register sale re-checks
   it with Stripe and uses it once. If the order can't be saved, the card is
   STILL CHARGED: the sheet says so, stays open, and offers to save it again or
   refund it. It never offers the reader a second time for the same order. */
function PaymentSheet({ base, order, onClose, onPaid }) {
  const [method, setMethod] = useState("cash");
  const [tendered, setTendered] = useState("");
  const [note, setNote] = useState("");
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [held, setHeld] = useState("");   // why a card that went through is not saved yet
  const keyRef = useRef(newKey());
  const sending = useRef(false);          // a double tap must not send the same payment twice
  const sentCharge = useRef("");          // the reader charge already handed to the server
  const reader = useStripeTerminalCharge();
  const phase = reader.charge?.phase || "";
  const chargeId = reader.charge?.paymentIntentId || "";
  useEffect(() => {
    let alive = true;
    api.post(`${base}/photo-orders/${order.id}/preview`).then((r) => { if (alive) setPreview(r.data); }).catch((e) => { if (alive) setErr(formatErr(e.response?.data?.detail) || "Couldn't price this order."); });
    return () => { alive = false; };
  }, [base, order.id]);
  const total = preview?.total ?? 0;
  const onReader = method === READER;
  const received = method === "cash" ? Number(tendered || 0) : total;
  const change = method === "cash" && received > total ? Math.round((received - total) * 100) / 100 : 0;

  const checkout = async (tender, idempotencyKey) => {
    const { data } = await api.post(`${base}/photo-orders/${order.id}/checkout`, { tenders: [tender], idempotency_key: idempotencyKey });
    toast.success(`Paid · receipt ${data.order.receipt_number}`);
    // The same after-payment step as every other desk payment: the Register's
    // numbers refresh, and where a register computer is set up the cash
    // drawer opens (and the receipt prints, if Receipts is set to).
    afterDeskMoney(data.pos);
    return data;
  };

  const pay = async () => {
    setErr("");
    if (method === "cash" && received + 0.005 < total) { setErr("Cash received is less than the total."); return; }
    if (method === "other" && !note.trim()) { setErr("Say what the other payment was."); return; }
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const data = await checkout({ method, amount: total, tendered_amount: method === "cash" ? received : null, notes: note.trim() || null }, keyRef.current);
      onPaid(data, change);
    } catch (ex) { setErr(formatErr(ex.response?.data?.detail) || "Payment didn't go through."); }
    sending.current = false;
    setBusy(false);
  };

  // A card that went through on the reader. The key is the charge's own id, so
  // saving the same charge again can never make a second sale.
  const saveCard = async (paymentIntentId) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true); setHeld("");
    try {
      const data = await checkout({ method: READER, amount: total, tendered_amount: null, notes: null, provider_ref: paymentIntentId }, `reader-${paymentIntentId}`);
      reader.reset();
      onPaid(data, 0);
    } catch (ex) {
      setHeld(ex.response ? (formatErr(ex.response.data?.detail) || "The order couldn't be marked paid.") : "The connection dropped before the answer came back.");
    }
    sending.current = false;
    setBusy(false);
  };
  useEffect(() => {
    if (phase !== "succeeded" || !chargeId || sentCharge.current === chargeId) return;
    if (Math.abs(Number(reader.charge?.amount || 0) - total) > 0.005) return;   // the control asks to refund and charge the right amount
    sentCharge.current = chargeId;
    saveCard(chargeId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per charge that goes through
  }, [phase, chargeId]);

  // Closing must never walk away from a card that is mid-charge or charged.
  const locked = phase === "waiting" || phase === "succeeded" || busy;
  const close = async () => {
    if (busy || phase === "succeeded") return;
    if (phase === "waiting" && (await reader.cancel()) === "already_succeeded") return;   // it went through after all: it is saved above
    onClose();
  };

  return (
    <Sheet title={`Take payment · ${order.order_number}`} icon="fa-cash-register" onClose={close} testid="photo-order-pay">
      <p className="text-[14px] text-shText">{order.primary_contact} · {order.package_name}{order.qty > 1 ? ` × ${order.qty}` : ""}</p>
      <div className="mt-3 bg-bgBase border border-bgHover rounded-xl p-3 space-y-1 text-[14px]" data-testid="photo-order-pay-breakdown">
        {preview ? (
          <>
            <p className="flex justify-between"><span className="text-shTextMuted">Subtotal</span><span className="tabular-nums">{money(preview.subtotal)}</span></p>
            {preview.tax_amount > 0 && <p className="flex justify-between"><span className="text-shTextMuted">Sales tax</span><span className="tabular-nums">{money(preview.tax_amount)}</span></p>}
            <p className="flex justify-between text-[20px] font-black text-white"><span>Total</span><span className="tabular-nums" data-testid="photo-order-pay-total">{money(preview.total)}</span></p>
          </>
        ) : <p className="text-shTextMuted">Pricing…</p>}
      </div>
      <div className="mt-4 grid grid-cols-2 sm:grid-cols-3 gap-2" data-testid="photo-order-methods">
        {TENDER_METHODS.map(([k, label]) => (
          <button key={k} type="button" onClick={() => { setMethod(k); setErr(""); }} aria-pressed={method === k} disabled={locked} data-testid={`photo-order-method-${k}`}
                  className={`min-h-[48px] rounded-xl text-[13px] font-black uppercase tracking-widest border disabled:opacity-50 ${method === k ? "bg-shGreen text-bgHeader border-shGreen" : "bg-bgBase border-bgHover text-gray-300"}`}>{label}</button>
        ))}
      </div>
      {method === "cash" && (
        <div className="mt-3">
          <label className={labelCls} htmlFor="po-tendered">Cash received</label>
          <div className="flex gap-2 items-center">
            <input id="po-tendered" type="number" inputMode="decimal" step="0.01" min="0" value={tendered} onChange={(e) => setTendered(e.target.value)} className={inputCls} data-testid="photo-order-tendered" placeholder={money(total)} />
            <button type="button" onClick={() => setTendered(String(total))} className="mt-1 min-h-[48px] px-3 rounded-xl bg-shSurfaceRaised text-shText font-black text-[12px] uppercase tracking-widest border border-bgHover whitespace-nowrap">Exact</button>
          </div>
          {change > 0 && <p className="mt-2 text-[15px] font-black text-shGreen" data-testid="photo-order-change">Change due {money(change)}</p>}
        </div>
      )}
      {method === "card" && (
        <p className="mt-3 text-[13px] text-shTextMuted" data-testid="photo-order-card-note">
          This records a card payment you have already taken. It does not charge the card reader: choose Card reader for that.
        </p>
      )}
      {method === "other" && <div className="mt-3"><label className={labelCls} htmlFor="po-note">What was it?</label><input id="po-note" value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} data-testid="photo-order-pay-note" /></div>}
      {err && <div className="mt-3 text-[14px] text-red-300 bg-red-500/10 rounded-xl p-3 font-black" data-testid="photo-order-pay-error">{err}</div>}
      {onReader ? (
        <div className="mt-4 space-y-3" data-testid="photo-order-reader">
          {preview && total > 0
            ? <TerminalChargeControl label="Charge the card" amount={total} charge={reader} testIdSuffix="photo"
                                     notUsedWord="Not going ahead? Refund this to the card" />
            : <p className="text-[13px] text-shTextMuted">{preview ? "Nothing is due on this order." : "Pricing…"}</p>}
          {phase === "succeeded" && busy && (
            <p className="text-[14px] font-black text-shGreen" data-testid="photo-order-reader-saving"><i className="fas fa-circle-notch fa-spin mr-1.5" />Card approved. Marking the order paid…</p>
          )}
          {held && phase === "succeeded" && !busy && (
            <div className="rounded-xl border border-shOrange/50 bg-shOrange/10 p-3 text-[14px] text-shText space-y-2" role="alert" data-testid="photo-order-held">
              <p className="font-black">The card was charged {money(total)}, but the order isn't marked paid yet.</p>
              <p>{held}</p>
              <p>The card has not been refunded. Don't charge it again: save the payment, or refund it with the link above.</p>
              <button type="button" onClick={() => saveCard(chargeId)} data-testid="photo-order-save-again" className="min-h-[44px] px-4 rounded-xl bg-shGreen text-bgHeader font-black text-[12px] uppercase tracking-widest">Save the payment again</button>
            </div>
          )}
          {phase !== "succeeded" && <p className="text-[12px] text-shTextMuted">Press the button, then have them tap, insert or swipe their card on the reader.</p>}
        </div>
      ) : (
        <button type="button" onClick={pay} disabled={busy || !preview} data-testid="photo-order-pay-submit" className="mt-4 w-full min-h-[56px] rounded-xl bg-shGreen text-bgHeader font-black text-[15px] uppercase tracking-widest disabled:opacity-50">
          {busy ? "Charging…" : method === "card" ? `Record ${money(total)}` : `Charge ${money(total)}`}
        </button>
      )}
      <p className="mt-2 text-[12px] text-shTextMuted text-center">Rings through the register like any sale: receipt, drawer, tax and P&L.</p>
    </Sheet>
  );
}

/* ---------------- Send digitals ---------------- */
function SendSheet({ base, order, onClose, onSent }) {
  const [link, setLink] = useState(order.delivery_link || "");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const send = async () => {
    setErr("");
    if (!/^https?:\/\//i.test(link.trim())) { setErr("Paste the download link (starts with http)."); return; }
    setBusy(true);
    try { const { data } = await api.post(`${base}/photo-orders/${order.id}/send`, { delivery_link: link.trim(), message: message.trim() }); toast.success(`Sent to ${order.email}`); onSent(data); }
    catch (ex) { setErr(formatErr(ex.response?.data?.detail) || "Couldn't send."); }
    setBusy(false);
  };
  return (
    <Sheet title="Send the photos" icon="fa-paper-plane" onClose={onClose} testid="photo-order-send">
      <p className="text-[14px] text-shText">Emails <span className="font-black text-white">{order.email}</span> a "your photos are ready" note with the link below, and marks the order Sent.</p>
      <label className={`${labelCls} block mt-3`} htmlFor="po-link">Download link</label>
      <input id="po-link" value={link} onChange={(e) => setLink(e.target.value)} className={inputCls} placeholder="https://… (Drive, Dropbox, gallery)" data-testid="photo-order-link" />
      {order.shootproof?.client_url && link.trim() === order.shootproof.client_url && (
        <p className="mt-1 text-[12px] text-shTextMuted" data-testid="photo-order-link-shootproof">
          <i className="fas fa-wand-magic-sparkles mr-1.5" />This is the order&apos;s own ShootProof gallery. Sending switches it on there first; an empty gallery is not sent.
        </p>
      )}
      <label className={`${labelCls} block mt-3`} htmlFor="po-msg">Personal note <span className="normal-case font-normal">(optional)</span></label>
      <textarea id="po-msg" rows={2} value={message} onChange={(e) => setMessage(e.target.value)} className={inputCls} data-testid="photo-order-message" />
      {err && <div className="mt-3 text-[14px] text-red-300 bg-red-500/10 rounded-xl p-3 font-black" data-testid="photo-order-send-error">{err}</div>}
      <button type="button" onClick={send} disabled={busy} data-testid="photo-order-send-submit" className="mt-4 w-full min-h-[52px] rounded-xl bg-shGreen text-bgHeader font-black text-[14px] uppercase tracking-widest disabled:opacity-50">{busy ? "Sending…" : "Send & mark sent"}</button>
    </Sheet>
  );
}

/* ---------------- Photo numbers ----------------
   Written on the order after the pictures are taken (the sale comes first).
   Saving them takes the order off "Waiting for photos"; clearing them puts a
   paid order back on it. Only the order's own note changes: no money moves. */
function ShotSheet({ base, order, onClose, onSaved }) {
  const [value, setValue] = useState(order.shot_ref || "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const save = async (e) => {
    e.preventDefault();
    if (busy) return;
    setErr(""); setBusy(true);
    const numbers = value.trim();
    try {
      const { data } = await api.patch(`${base}/photo-orders/${order.id}`, { shot_ref: numbers });
      toast.success(numbers ? `Photo numbers saved for ${order.order_number}` : `Photo numbers cleared for ${order.order_number}`);
      onSaved(data);
    } catch (ex) { setErr(formatErr(ex.response?.data?.detail) || "That didn't save. Try again."); setBusy(false); }
  };
  return (
    <Sheet title={`Photo numbers · ${order.order_number}`} icon="fa-camera" onClose={onClose} testid="photo-order-numbers">
      <p className="text-[15px] text-shText"><span className="font-black text-white">{order.primary_contact}</span>{order.dogs?.length ? ` · ${order.dogs.join(", ")}` : ""}</p>
      <p className="text-[13px] text-shTextMuted">{order.package_name}{order.qty > 1 ? ` × ${order.qty}` : ""}</p>
      <form onSubmit={save}>
        <label className={`${labelCls} block mt-3`} htmlFor="po-numbers">Which photos are theirs?</label>
        <input id="po-numbers" autoFocus value={value} onChange={(e) => setValue(e.target.value)} maxLength={120} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
               className={`${inputCls} text-[20px] font-black tracking-wide`} placeholder="e.g. 0412-0418" data-testid="photo-order-numbers-input" />
        <p className="mt-1 text-[12px] text-shTextMuted">The first and last number on the camera is enough. You can change this later.</p>
        {err && <div className="mt-3 text-[14px] text-red-300 bg-red-500/10 rounded-xl p-3 font-black" data-testid="photo-order-numbers-error">{err}</div>}
        <button type="submit" disabled={busy} data-testid="photo-order-numbers-save" className="mt-4 w-full min-h-[56px] rounded-xl bg-shGreen text-bgHeader font-black text-[15px] uppercase tracking-widest disabled:opacity-50">{busy ? "Saving…" : "Save photo numbers"}</button>
      </form>
    </Sheet>
  );
}

/* ---------------- Edit the customer's details ----------------
   A mistyped email would send the photos to the wrong address, and a paid
   order can't be deleted and made again. Only what changed is sent: the
   package, the price and the payment are never touched here. */
const dogsText = (dogs) => (dogs || []).join(", ");
const dogsList = (text) => String(text || "").split(",").map((d) => d.trim()).filter(Boolean);

/** The fields that really changed, in the shape the server takes. */
export function orderDetailChanges(order, form) {
  const before = { primary_contact: order.primary_contact || "", email: order.email || "", phone: order.phone || "", notes: order.notes || "" };
  const after = { primary_contact: form.primary_contact.trim(), email: form.email.trim().toLowerCase(), phone: form.phone.trim(), notes: form.notes.trim() };
  const out = Object.fromEntries(Object.entries(after).filter(([k, v]) => v !== (k === "email" ? before[k].toLowerCase() : before[k])));
  const dogs = dogsList(form.dogs);
  if (dogs.join("|") !== (order.dogs || []).join("|")) out.dogs = dogs;
  if (typeof form.photo_use === "boolean" && form.photo_use !== !!order.photo_use_ok) out.photo_use = form.photo_use;
  return out;
}

function EditSheet({ base, order, onClose, onSaved }) {
  const [f, setF] = useState(() => ({ primary_contact: order.primary_contact || "", email: order.email || "", phone: order.phone || "",
    dogs: dogsText(order.dogs), notes: order.notes || "", photo_use: !!order.photo_use_ok }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const save = async (e) => {
    e.preventDefault();
    if (busy) return;
    setErr("");
    if (f.primary_contact.trim().length < 2) { setErr("Who is this for?"); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email.trim())) { setErr("An email is needed to deliver the photos."); return; }
    const changes = orderDetailChanges(order, f);
    if (!Object.keys(changes).length) { onClose(); return; }
    setBusy(true);
    try {
      const { data } = await api.patch(`${base}/photo-orders/${order.id}`, changes);
      toast.success(`Saved ${order.order_number}`);
      onSaved(data);
    } catch (ex) { setErr(formatErr(ex.response?.data?.detail) || "That didn't save. Try again."); setBusy(false); }
  };
  return (
    <Sheet title={`Edit · ${order.order_number}`} icon="fa-pen" onClose={onClose} testid="photo-order-edit">
      <p className="text-[13px] text-shTextMuted">{order.package_name}{order.qty > 1 ? ` × ${order.qty}` : ""}. The package and payment don&apos;t change here.</p>
      <form onSubmit={save} noValidate>   {/* the checks below say what's wrong in our words */}
        <label className={`${labelCls} block mt-3`} htmlFor="po-edit-name">Name</label>
        <input id="po-edit-name" value={f.primary_contact} onChange={set("primary_contact")} maxLength={120} className={inputCls} data-testid="photo-order-edit-name" />
        <label className={`${labelCls} block mt-3`} htmlFor="po-edit-email">Email <span className="normal-case font-normal">(the photos are sent here)</span></label>
        <input id="po-edit-email" type="email" inputMode="email" autoComplete="off" value={f.email} onChange={set("email")} className={inputCls} data-testid="photo-order-edit-email" />
        {order.status === "sent" && f.email.trim().toLowerCase() !== (order.email || "").toLowerCase() && (
          <p className="mt-1 text-[12px] text-shOrange font-black" data-testid="photo-order-edit-resend-note">The photos already went to the old address. After saving, press Send photos again to send them here.</p>
        )}
        <label className={`${labelCls} block mt-3`} htmlFor="po-edit-phone">Phone</label>
        <input id="po-edit-phone" value={f.phone} onChange={set("phone")} maxLength={40} className={inputCls} data-testid="photo-order-edit-phone" />
        <label className={`${labelCls} block mt-3`} htmlFor="po-edit-dogs">Dogs in the shot <span className="normal-case font-normal">(comma separated)</span></label>
        <input id="po-edit-dogs" value={f.dogs} onChange={set("dogs")} className={inputCls} data-testid="photo-order-edit-dogs" />
        <label className={`${labelCls} block mt-3`} htmlFor="po-edit-notes">Notes</label>
        <textarea id="po-edit-notes" rows={2} maxLength={500} value={f.notes} onChange={set("notes")} className={inputCls} data-testid="photo-order-edit-notes" />
        <div className="mt-3"><PhotoUseTick kind={photoUseKind(base)} checked={f.photo_use} onChange={(v) => setF((x) => ({ ...x, photo_use: v }))} testid="photo-order-edit-photo-use" /></div>
        {err && <div className="mt-3 text-[14px] text-red-300 bg-red-500/10 rounded-xl p-3 font-black" data-testid="photo-order-edit-error">{err}</div>}
        <button type="submit" disabled={busy} data-testid="photo-order-edit-save" className="mt-4 w-full min-h-[52px] rounded-xl bg-shGreen text-bgHeader font-black text-[14px] uppercase tracking-widest disabled:opacity-50">{busy ? "Saving…" : "Save changes"}</button>
      </form>
    </Sheet>
  );
}

/* ---------------- Panel ---------------- */
export function PhotoOrdersPanel({ owner, base, can, search = null, searchLabel = "Find a customer", searchPlaceholder = "Name or dog",
  linkedLabel = "Linked to their booking", subtitle = "Ring up the package, deliver within the week.",
  startOrder = null, onStartOrderUsed, onOrdersChanged }) {
  const [orders, setOrders] = useState([]);
  const [summary, setSummary] = useState(null);
  const [filter, setFilter] = useState("all");
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [creating, setCreating] = useState(false);
  const [paying, setPaying] = useState(null);
  const [sending, setSending] = useState(null);
  const [numbering, setNumbering] = useState(null);
  const [editingOrder, setEditingOrder] = useState(null);
  const [busy, setBusy] = useState("");
  const [lastChange, setLastChange] = useState(0);
  const [sp, setSp] = useState({});   // whether the app can make a ShootProof gallery for an order, and what it would sell from
  const making = useRef(false);       // a second press while the first is still going does nothing
  const loadSeq = useRef(0);   // an answer that was asked for before a save must not put the old list back
  const canPay = !!can?.("take_payments");
  // Opened with a customer already in hand (a reservation): go straight to a
  // prefilled new order.
  useEffect(() => {
    if (startOrder) { setCreating(startOrder); onStartOrderUsed?.(); }
  }, [startOrder, onStartOrderUsed]);

  // `quiet` is the waiting list keeping itself up to date: no "Loading…"
  // flicker, and a missed beat (wifi blip) says nothing.
  const load = useCallback(async (quiet = false) => {
    const mine = ++loadSeq.current;
    if (!quiet) setLoading(true);
    try {
      const [o, s] = await Promise.all([
        api.get(`${base}/photo-orders`, { params: { q: q.trim(), status: filter } }),
        api.get(`${base}/photo-orders/summary`),
      ]);
      if (mine !== loadSeq.current) return;
      setOrders(o.data.orders || []); setSummary(s.data); setSp(o.data.shootproof || {}); setErr("");
    } catch (e) {
      if (mine !== loadSeq.current) return;
      if (!quiet) setErr(formatErr(e.response?.data?.detail) || "Couldn't load photo orders.");
    }
    setLoading(false);
  }, [base, q, filter]);
  useEffect(() => { const t = setTimeout(() => load(), q ? 200 : 0); return () => clearTimeout(t); }, [load, q]);

  // The studio's screen and the front desk's are two devices: someone who
  // pays out front must turn up on the waiting list in the studio by itself.
  const sheetOpen = !!(creating || paying || sending || numbering || editingOrder);
  useEffect(() => {
    if (filter !== WAITING || sheetOpen) return undefined;
    const t = setInterval(() => { if (!document.hidden) load(true); }, WAITING_REFRESH_MS);
    return () => clearInterval(t);
  }, [filter, sheetOpen, load]);

  const apply = (data) => {
    loadSeq.current += 1;   // what was just saved is newer than any list still on its way
    setLoading(false);
    if (data.order) setOrders((os) => {
      const next = os.some((o) => o.id === data.order.id) ? os.map((o) => (o.id === data.order.id ? data.order : o)) : [data.order, ...os];
      // On the waiting list an order leaves the moment it stops waiting.
      return filter === WAITING ? next.filter((o) => o.waiting_for_photos) : next;
    });
    if (data.summary) setSummary(data.summary);
  };
  const patch = async (order, body, msg) => {
    setBusy(order.id);
    try { const { data } = await api.patch(`${base}/photo-orders/${order.id}`, body); apply(data); if (msg) toast.success(msg); }
    catch (e) { toast.error(formatErr(e.response?.data?.detail) || "That didn't save."); }
    setBusy("");
  };
  /* The order's own ShootProof gallery: this customer's photos, free to download. Made switched
     off; staff upload what was bought, and Send switches it on and emails its link. */
  const makeGallery = async (order) => {
    if (making.current) return;
    const prints = sp.for_sale ? `They can also order prints from your "${sp.price_sheet_name}" price sheet.`
      : "No price sheet is chosen in Photography settings, so it is downloads only.";
    if (!window.confirm(`Make a ShootProof gallery for ${order.primary_contact} (${order.order_number})?

It is private, with free downloads of every photo you put in it, so upload only the photos they bought. ${prints}

It stays switched off, and they are told nothing, until you press Send photos.`)) return;
    making.current = true;
    setBusy(order.id);
    try {
      const { data } = await api.post(`${base}/photo-orders/${order.id}/shootproof-gallery`);
      apply(data);
      toast.success(data.made?.again ? "This order already has its gallery." : "Gallery made in ShootProof. Upload their photos there, then Send photos.");
    } catch (e) { toast.error(formatErr(e.response?.data?.detail) || "The gallery wasn't made. Please try again."); }
    making.current = false;
    setBusy("");
  };
  /* The photos reached them some other way: mark the order sent without emailing anyone. */
  const markSent = async (order) => {
    const off = order.shootproof?.event_id && order.shootproof.status !== "active"
      ? "\n\nIts ShootProof gallery stays as it is (switched off). Switch it on in ShootProof yourself if they need it." : "";
    if (!window.confirm(`Mark ${order.order_number} (${order.primary_contact}) as sent?
Use this when they already have their photos. No email goes out.${off}`)) return;
    setBusy(order.id);
    try { const { data } = await api.post(`${base}/photo-orders/${order.id}/mark-sent`); apply(data); toast.success(`${order.order_number} marked sent`); }
    catch (e) { toast.error(formatErr(e.response?.data?.detail) || "That didn't save."); }
    setBusy("");
  };
  const remove = async (order) => {
    if (!window.confirm(`Delete order ${order.order_number}? Only unpaid orders can be deleted.`)) return;
    setBusy(order.id);
    try { await api.delete(`${base}/photo-orders/${order.id}`); setOrders((os) => os.filter((o) => o.id !== order.id)); load(); toast.success("Order deleted"); }
    catch (e) { toast.error(formatErr(e.response?.data?.detail) || "Couldn't delete."); }
    setBusy("");
  };
  const exportCsv = async () => {
    try {
      const r = await api.get(`${base}/photo-orders.csv`, { responseType: "blob" });
      const href = URL.createObjectURL(new Blob([r.data], { type: "text/csv" }));
      const a = document.createElement("a"); a.href = href; a.download = `${owner.slug || "photo"}-photo-orders.csv`; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(href);
    } catch (e) { toast.error(formatErr(e.response?.data?.detail) || "Export failed."); }
  };

  const cards = useMemo(() => summary ? [
    ["orders", "Photo orders", summary.orders], ["revenue", "Revenue", money(summary.revenue)], ["unpaid", "Unpaid", summary.unpaid],
    ["to_send", "Waiting to send", summary.to_send], ["sent", "Sent", summary.sent], ["prints", "Prints pending", summary.prints_pending],
  ] : [], [summary]);

  return (
    <div className="space-y-3" data-testid="event-photos">
      <div className="flex flex-col sm:flex-row sm:items-center gap-2">
        <div className="min-w-0 sm:flex-1">
          <p className="text-[15px] font-black uppercase italic tracking-tight text-white">{owner.photos_title || owner.name || "Event photos"}</p>
          <p className="text-[12px] text-shTextMuted">{subtitle}</p>
        </div>
        <div className="flex gap-2">
        <button type="button" onClick={exportCsv} data-testid="photo-orders-export" className="min-h-[44px] px-3 rounded-xl bg-shSurfaceRaised text-shText font-black text-[12px] uppercase tracking-widest border border-bgHover"><i className="fas fa-file-csv mr-1.5" />CSV</button>
        <button type="button" onClick={() => setCreating(true)} data-testid="photo-order-add" className="min-h-[48px] px-4 rounded-xl bg-shGreen text-bgHeader font-black text-[13px] uppercase tracking-widest"><i className="fas fa-camera-retro mr-1.5" />New photo order</button>
        </div>
      </div>
      {lastChange > 0 && <div className="rounded-xl border border-shGreen/50 bg-shGreen/10 p-3 text-center" data-testid="photo-change-due"><span className="text-[12px] font-black uppercase tracking-widest text-shTextMuted">Change due</span><p className="text-3xl font-black text-shGreen tabular-nums">{money(lastChange)}</p><button type="button" onClick={() => setLastChange(0)} className="text-[11px] font-black uppercase tracking-widest text-shTextMuted mt-1">Done</button></div>}
      {err && <div className="text-[14px] text-red-300 bg-red-500/10 rounded-xl p-3 font-black" data-testid="photo-orders-error">{err}</div>}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2" data-testid="photo-summary">
        {cards.map(([k, label, v]) => (
          <div key={k} className="bg-bgPanel border border-bgHover rounded-2xl p-3" data-testid={`photo-stat-${k}`}>
            <p className="text-[10px] font-black uppercase tracking-widest text-shTextMuted">{label}</p>
            <p className="text-[24px] font-black text-white leading-none mt-1 tabular-nums" data-testid={`photo-stat-${k}-value`}>{v}</p>
          </div>
        ))}
      </div>
      <div className="relative">
        <i className="fas fa-magnifying-glass absolute left-4 top-1/2 -translate-y-1/2 text-shTextMuted" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, email, order #, dog or photo number" inputMode="search" data-testid="photo-orders-search"
               className="w-full bg-bgPanel border border-bgHover rounded-2xl pl-11 pr-4 py-3.5 text-white text-[16px] focus:border-shGreen outline-none" />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {FILTERS.map(([k, label]) => <button key={k} type="button" onClick={() => setFilter(k)} aria-pressed={filter === k} data-testid={`photo-filter-${k}`} className={`min-h-[36px] px-3 rounded-lg text-[11px] font-black uppercase tracking-widest ${filter === k ? "bg-shSurfaceRaised text-shText ring-1 ring-bgHover" : "text-shTextMuted"}`}>{label}{k === WAITING && summary?.waiting_photos > 0 && <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-shOrange text-bgHeader tabular-nums" data-testid="photo-waiting-count">{summary.waiting_photos}</span>}</button>)}
        <span className="ml-auto text-[12px] text-shTextMuted">{loading ? "Loading…" : `${orders.length} shown`}</span>
      </div>
      {filter === WAITING && <p className="text-[12px] text-shTextMuted" data-testid="photo-waiting-hint">Paid and not photographed yet, whoever paid first at the top. Type in their photo numbers after the shoot and they leave this list. It keeps itself up to date.</p>}
      {!loading && orders.length === 0 && <p className="text-shTextMuted text-[14px] py-6 text-center" data-testid="photo-orders-empty">{filter === WAITING ? (q.trim() ? "Nobody waiting for photos matches that." : "Nobody is waiting for photos.") : "No photo orders yet."}</p>}
      <div className="space-y-2">
        {orders.map((o) => {
          const st = STATUS_META[o.status] || STATUS_META.ordered;
          return (
            <div key={o.id} className={`bg-bgPanel border rounded-2xl p-3 sm:p-4 ${o.status === "ordered" ? "border-shOrange/50" : "border-bgHover"}`} data-testid={`photo-order-${o.id}`} data-status={o.status}>
              <div className="flex flex-col sm:flex-row sm:items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-[16px] font-black text-white leading-tight">{o.primary_contact} <span className="font-mono text-shBlue text-[12px] ml-1">{o.order_number}</span></p>
                  <p className="text-[13px] text-shText mt-0.5">{o.package_name}{o.qty > 1 ? ` × ${o.qty}` : ""} · <span className="tabular-nums">{money(o.total ?? o.list_total)}</span>{o.receipt_number ? <span className="text-shTextMuted"> · receipt {o.receipt_number}</span> : null}{o.refunded_amount > 0 ? <span className="text-red-300" data-testid={`photo-order-given-back-${o.id}`}> · {money(o.refunded_amount)} given back</span> : null}</p>
                  <p className="text-[12px] text-shTextMuted mt-0.5 truncate">{o.email}{o.phone ? ` · ${o.phone}` : ""}{o.dogs?.length ? ` · ${o.dogs.join(", ")}` : ""}</p>
                  {o.shot_ref && <p className="text-[13px] font-black text-shGreen mt-0.5 break-words" data-testid={`photo-order-shot-${o.id}`}><i className="fas fa-camera mr-1.5" />Photos {o.shot_ref}</p>}
                  {o.shootproof?.event_id && (
                    <p className="text-[13px] text-shText mt-0.5" data-testid={`photo-order-gallery-${o.id}`}>
                      <i className="fas fa-wand-magic-sparkles mr-1.5" />ShootProof gallery · {o.shootproof.status === "active" ? "switched on" : "switched off until you send"}
                      {o.shootproof.admin_url && <> · <a href={o.shootproof.admin_url} target="_blank" rel="noopener noreferrer" className="underline font-black" data-testid={`photo-order-gallery-upload-${o.id}`}>Upload photos in ShootProof</a></>}
                    </p>
                  )}
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    <Pill tone={st.tone} testid={`photo-order-status-${o.id}`}>{st.label}</Pill>
                    {o.waiting_for_photos && <Pill tone="orange" testid={`photo-order-waiting-${o.id}`}><i className="fas fa-camera" />Waiting for photos</Pill>}
                    {o.contestant_numbers?.length > 0 && <Pill tone="orange"><i className="fas fa-hat-wizard" />{o.contestant_numbers.map((n) => `#${String(n).padStart(3, "0")}`).join(" ")}</Pill>}
                    {o.print_status && o.print_status !== "none" && !(o.status === "refunded" && ["pending", "ready"].includes(o.print_status)) && <Pill>{PRINT_STATUS.find(([k]) => k === o.print_status)?.[1]}</Pill>}
                    {o.sent_at && <Pill tone="green"><i className="fas fa-check" />Sent {fmtWhen(o.sent_at)}{o.sent_manually ? " · no email" : ""}</Pill>}
                    {o.photo_use_ok
                      ? <Pill tone="green" testid={`photo-order-photo-use-${o.id}`}><i className="fas fa-share-nodes" />OK to post photos</Pill>
                      : <Pill testid={`photo-order-photo-use-${o.id}`}><i className="fas fa-ban" />Don&apos;t post photos</Pill>}
                  </div>
                </div>
                <div className="flex flex-wrap sm:flex-col gap-1.5 shrink-0 sm:w-[150px]">
                  {o.status === "ordered" && canPay && <button type="button" onClick={() => setPaying(o)} data-testid={`photo-order-pay-${o.id}`} className="min-h-[44px] px-3 rounded-xl bg-shGreen text-bgHeader font-black text-[12px] uppercase tracking-widest">Take payment</button>}
                  {o.status !== "refunded" && <button type="button" onClick={() => setNumbering(o)} disabled={busy === o.id} data-testid={`photo-order-numbers-${o.id}`}
                                                      className={`min-h-[44px] px-3 rounded-xl font-black text-[12px] uppercase tracking-widest ${o.waiting_for_photos ? "bg-shGreen text-bgHeader" : "bg-shSurfaceRaised text-shText border border-bgHover"}`}>{o.shot_ref ? "Change photo numbers" : "Add photo numbers"}</button>}
                  {(o.status === "paid" || o.status === "ready") && sp.ready && !o.shootproof?.event_id && (
                    <button type="button" onClick={() => makeGallery(o)} disabled={busy === o.id} data-testid={`photo-order-gallery-make-${o.id}`}
                            className="min-h-[44px] px-3 rounded-xl bg-shSurfaceRaised text-shText font-black text-[12px] uppercase tracking-widest border border-bgHover">
                      {busy === o.id ? "Working…" : "Create ShootProof gallery"}
                    </button>
                  )}
                  {o.status === "paid" && <button type="button" onClick={() => patch(o, { status: "ready" }, "Marked ready")} disabled={busy === o.id} data-testid={`photo-order-ready-${o.id}`} className="min-h-[44px] px-3 rounded-xl bg-shSurfaceRaised text-shText font-black text-[12px] uppercase tracking-widest border border-bgHover">Mark ready</button>}
                  {(o.status === "paid" || o.status === "ready") && <button type="button" onClick={() => setSending(o)} data-testid={`photo-order-send-${o.id}`} className="min-h-[44px] px-3 rounded-xl bg-shBlue text-white font-black text-[12px] uppercase tracking-widest">Send photos</button>}
                  {(o.status === "paid" || o.status === "ready") && <button type="button" onClick={() => markSent(o)} disabled={busy === o.id} data-testid={`photo-order-mark-sent-${o.id}`} className="min-h-[40px] px-3 rounded-xl text-shText font-black text-[11px] uppercase tracking-widest border border-bgHover"><i className="fas fa-check mr-1" />Mark sent</button>}
                  {o.status === "sent" && o.sent_manually && <button type="button" onClick={() => patch(o, { status: "ready" }, "Back to ready")} disabled={busy === o.id} data-testid={`photo-order-unsend-${o.id}`} className="min-h-[40px] px-3 rounded-xl text-shTextMuted font-black text-[11px] uppercase tracking-widest border border-bgHover"><i className="fas fa-rotate-left mr-1" />Not sent yet</button>}
                  {o.print && o.status !== "refunded" && (
                    <select value={o.print_status || "pending"} onChange={(e) => patch(o, { print_status: e.target.value }, "Print status saved")} data-testid={`photo-order-print-${o.id}`} className="min-h-[40px] bg-bgBase border border-bgHover rounded-xl px-2 text-white text-[12px]">
                      {PRINT_STATUS.filter(([k]) => k !== "none").map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>
                  )}
                  {o.status !== "refunded" && <button type="button" onClick={() => setEditingOrder(o)} disabled={busy === o.id} data-testid={`photo-order-edit-${o.id}`} className="min-h-[40px] px-3 rounded-xl text-shText font-black text-[11px] uppercase tracking-widest border border-bgHover"><i className="fas fa-pen mr-1" />Edit</button>}
                  {o.status === "ordered" && <button type="button" onClick={() => remove(o)} disabled={busy === o.id} data-testid={`photo-order-delete-${o.id}`} className="min-h-[36px] px-3 rounded-xl text-red-300 font-black text-[11px] uppercase tracking-widest">Delete</button>}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {creating && <NewOrderSheet base={base} owner={owner} search={search} searchLabel={searchLabel} searchPlaceholder={searchPlaceholder} linkedLabel={linkedLabel}
                                  initial={creating === true ? null : creating} onClose={() => setCreating(false)}
                                  onCreated={(data) => { setCreating(false); apply(data); onOrdersChanged?.(); if (canPay) setPaying(data.order); }} />}
      {paying && <PaymentSheet base={base} order={paying} onClose={() => setPaying(null)} onPaid={(data, change) => { setPaying(null); apply(data); onOrdersChanged?.(); if (change > 0) setLastChange(change); }} />}
      {sending && <SendSheet base={base} order={sending} onClose={() => setSending(null)} onSent={(data) => { setSending(null); apply(data); }} />}
      {numbering && <ShotSheet base={base} order={numbering} onClose={() => setNumbering(null)} onSaved={(data) => { setNumbering(null); apply(data); }} />}
      {editingOrder && <EditSheet base={base} order={editingOrder} onClose={() => setEditingOrder(null)} onSaved={(data) => { setEditingOrder(null); apply(data); }} />}
    </div>
  );
}

/* The event flavour: search the event's registrations to link the order.
   `EventPhotoOrders` is the orders on their own (Front Desk's "Sell photos"
   uses it); `EventPhotosPanel` adds the event's shared gallery beneath. */
export function EventPhotoOrders({ event, can }) {
  const search = useCallback(async (q) => {
    const { data } = await api.get(`/admin/events/${event.id}/registrations`, { params: { q, status: "registered" } });
    return (data.registrations || []).map((r) => ({
      id: r.id, title: r.primary_contact, tag: r.confirmation_number, sub: r.dog_names,
      fill: { registration_id: r.id, client_id: r.client_id || null, primary_contact: r.primary_contact || "", phone: r.phone || "", email: r.email || "",
        dogs: (r.dogs || []).map((d) => d.name).join(", "), contestant_numbers: (r.dogs || []).map((d) => d.contestant_number).filter(Boolean),
        photo_use: !!r.photo_use_ok },
    }));
  }, [event.id]);
  return (
    <PhotoOrdersPanel owner={event} base={`/admin/events/${event.id}`} can={can} search={search}
                      searchLabel="Find a registered household" searchPlaceholder="Name, phone, confirmation # or dog"
                      linkedLabel="Linked to their registration" subtitle="Ring up at the booth, deliver within the week." />
  );
}

export default function EventPhotosPanel({ event, can }) {
  return (
    <div className="space-y-4">
      <EventPhotoOrders event={event} can={can} />
      <SharedEventGallery base={`/admin/events/${event.id}`} comeWord="were checked in" />
    </div>
  );
}
