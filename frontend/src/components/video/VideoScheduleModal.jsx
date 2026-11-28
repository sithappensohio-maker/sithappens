import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";
import { accentRgb } from "../premium/tokens";
import EntitySearchPicker from "../EntitySearchPicker";
import VideoSlotPicker from "./VideoSlotPicker";
import VideoPayFields, { afterDeskMoney, emptyPay, payBody, payReady, readerAmount } from "./VideoPayFields";
import { formatTime12 } from "../../lib/videoSessions";

const money = (n) => `$${Number(n || 0).toFixed(2)}`;

/**
 * Staff schedule a video session for a client, settled one of two ways:
 *
 *   free            it takes the `pricing` permission to give one away;
 *   paid, right now the client is paying at the desk (cash, check, Venmo…),
 *                   which takes the `take_payments` permission. On the card
 *                   reader the session is BOOKED first (its time held,
 *                   unpaid) and `onCreated(session, { chargeReader: true })`
 *                   sends the parent straight to the reader for it: a card
 *                   is never charged for a time that turns out to be taken.
 *
 * There is no "charge later": a session nobody has paid for is the
 * client's to book and pay for in their portal.
 */
export default function VideoScheduleModal({
  canMakeFree, canTakePayments = false, price, presetClientId = "", presetDogId = "", defaultSettle = "", onClose, onCreated,
}) {
  const [clients, setClients] = useState([]);
  const [dogs, setDogs] = useState([]);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(true);
  const [clientId, setClientId] = useState(presetClientId);
  const [dogId, setDogId] = useState(presetDogId);
  const [when, setWhen] = useState({ date: "", time: "" });
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  // "free" or "pay". Starts on whichever this login may do (free first, as before).
  const [settle, setSettle] = useState(defaultSettle || (canMakeFree ? "free" : canTakePayments ? "pay" : ""));
  const [pay, setPay] = useState(emptyPay);
  const [saving, setSaving] = useState(false);
  const sending = useRef(false); // a double tap must not book two sessions

  useEffect(() => {
    let live = true;
    Promise.all([api.get("/clients/options"), api.get("/dogs/options")])
      .then(([c, d]) => { if (live) { setClients(c.data || []); setDogs(d.data || []); } })
      .catch((e) => { if (live) setLoadError(formatErr(e.response?.data?.detail) || "Couldn't load clients. Close this and try again."); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, []);

  const clientItems = useMemo(() => clients.map((c) => ({
    id: c.id, primaryLabel: c.name, secondaryLabel: c.email || c.phone || "",
    searchText: `${c.name || ""} ${c.email || ""} ${c.phone || ""}`,
  })), [clients]);
  const clientDogs = useMemo(() => dogs.filter((d) => d.owner_id === clientId), [dogs, clientId]);

  // One dog: pick it for them. A different client: start the dog over.
  useEffect(() => {
    setDogId(clientDogs.some((d) => d.id === presetDogId) ? presetDogId : (clientDogs.length === 1 ? clientDogs[0].id : ""));
  }, [clientId, clientDogs, presetDogId]);

  const paying = settle === "pay";
  const onReader = paying && readerAmount(pay, price) > 0;   // all of it, or one part of a split
  const settled = paying ? canTakePayments && payReady(pay, price) : settle === "free" && canMakeFree;
  const ready = settled && clientId && dogId && when.date && when.time && !saving;

  const submit = async () => {
    if (!ready || sending.current) return;
    sending.current = true;
    setSaving(true);
    try {
      const { data } = await api.post("/admin/video-sessions", {
        client_id: clientId, dog_id: dogId, date: when.date, time: when.time, notes: notes.trim(),
        ...(onReader ? { free: false, hold_for_payment: true }
          : paying ? { free: false, payment: payBody(pay, { total: price }) } : { free: true, free_reason: reason.trim() }),
      });
      if (onReader) {   // booked and holding its time: the reader is next
        toast.success(`Time held for ${data.date_label} at ${formatTime12(data.time)}. Now the card reader.`);
        onCreated?.(data, { chargeReader: true, pay });   // the reader step keeps what was chosen here (a split too)
        return;
      }
      const change = Number(data.taken?.change || 0);
      if (paying) afterDeskMoney(data.taken);
      toast.success(`Video session booked for ${data.date_label} at ${formatTime12(data.time)}`
        + (paying ? `. ${money(data.taken?.amount)} taken.${change > 0.005 ? ` Change to give: ${money(change)}.` : ""}` : ""));
      onCreated?.(data);
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "Couldn't book that session.");
      if (e.response?.status === 409) setWhen((w) => ({ ...w, time: "" })); // the time went: pick again
    } finally {
      sending.current = false;
      setSaving(false);
    }
  };

  return (
    <ModalSurface
      title="Schedule a video session"
      onClose={onClose}
      maxWidth="max-w-lg"
      testId="video-schedule-modal"
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <PremiumButton variant="ghost" type="button" onClick={onClose} data-testid="video-schedule-cancel">Cancel</PremiumButton>
          <PremiumButton type="button" disabled={!ready} onClick={submit} data-testid="video-schedule-save">
            <i className="fas fa-video" />{saving ? "Booking…" : onReader ? "Book, then charge the card reader" : paying ? `Book and take ${money(price)}` : "Book free session"}
          </PremiumButton>
        </div>
      )}
    >
      {loadError && <p className="text-[14px] text-red-400 mb-3" data-testid="video-schedule-load-error">{loadError}</p>}

      {!canMakeFree && !canTakePayments && (
        <div className="rounded-md p-3 mb-4 text-[14px] text-shText" data-testid="video-schedule-no-pricing"
             style={{ border: `1px solid rgba(${accentRgb("orange")},0.4)`, background: `rgba(${accentRgb("orange")},0.1)` }}>
          Your login can't schedule a session: making one free needs the <strong>pricing</strong> permission, and taking
          payment for one needs <strong>take payments</strong>. A client can book and pay for one ({money(price)}) in their portal.
        </div>
      )}

      <div className="space-y-4">
        <div>
          <p className="text-[13px] font-black text-shTextMuted uppercase tracking-widest mb-1">Client</p>
          <EntitySearchPicker
            testid="video-schedule-client"
            items={clientItems}
            selectedId={clientId}
            onSelect={setClientId}
            searchPlaceholder="Search by name, email or phone…"
            noItemsLabel={loading ? "Loading clients…" : "No clients on file"}
            changeLabel="Change client"
          />
        </div>

        {clientId && (
          <div>
            <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest" htmlFor="video-schedule-dog">Dog</label>
            {clientDogs.length === 0 ? (
              <p className="text-[14px] text-shTextMuted mt-1" data-testid="video-schedule-no-dogs">
                This client has no dog on file. Add the dog to their record first.
              </p>
            ) : (
              <select
                id="video-schedule-dog"
                value={dogId}
                onChange={(e) => setDogId(e.target.value)}
                data-testid="video-schedule-dog"
                className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none"
              >
                <option value="">Choose a dog…</option>
                {clientDogs.map((d) => <option key={d.id} value={d.id}>{d.name}{d.breed ? ` · ${d.breed}` : ""}</option>)}
              </select>
            )}
          </div>
        )}

        <VideoSlotPicker date={when.date} time={when.time} onChange={setWhen} testid="video-schedule-slots" />

        {canMakeFree && canTakePayments && (
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="How this session is settled">
            {[["free", "fa-gift", "Free"], ["pay", "fa-cash-register", `Paid now · ${money(price)}`]].map(([key, icon, label]) => {
              const on = settle === key;
              return (
                <button key={key} type="button" role="radio" aria-checked={on} onClick={() => setSettle(key)}
                        data-testid={`video-schedule-settle-${key}`}
                        className="rounded-md border px-3 py-3 min-h-[44px] text-[15px] font-bold text-shText text-left"
                        style={on ? { borderColor: "var(--sh-primary)", background: `rgba(${accentRgb("lime")},0.12)` }
                                  : { borderColor: "var(--sh-border)" }}>
                  <i className={`fas ${icon} mr-2`} />{label}
                </button>
              );
            })}
          </div>
        )}

        {settle === "free" && canMakeFree && (
          <div className="rounded-md border border-shBorder p-3" data-testid="video-schedule-free">
            <p className="text-[15px] font-bold text-shText"><i className="fas fa-gift text-shPrimary mr-2" />Free session</p>
            <p className="text-[13px] text-shTextMuted mt-1">Nothing is charged and no bill is made.</p>
            <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest block mt-3" htmlFor="video-schedule-reason">
              Reason (optional, for your records)
            </label>
            <input
              id="video-schedule-reason"
              type="text"
              maxLength={300}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Long-time client"
              data-testid="video-schedule-reason"
              className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none"
            />
          </div>
        )}

        {paying && canTakePayments && (
          <div className="rounded-md border border-shBorder p-3" data-testid="video-schedule-paid">
            <p className="text-[15px] font-bold text-shText">
              <i className="fas fa-cash-register text-shPrimary mr-2" />Paid now: {money(price)}
            </p>
            <p className="text-[13px] text-shTextMuted mt-1 mb-3">
              They are paying you in person. It counts as today's income, and the session is confirmed straight away.
            </p>
            <VideoPayFields amount={price} value={pay} onChange={setPay} testid="video-schedule-pay"
                            readerNote="The session is booked first, holding its time. The card reader comes straight after." />
          </div>
        )}

        <div>
          <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest" htmlFor="video-schedule-notes">
            What to work on (optional)
          </label>
          <textarea
            id="video-schedule-notes"
            rows={3}
            maxLength={1000}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            data-testid="video-schedule-notes"
            className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none"
          />
        </div>
      </div>
    </ModalSurface>
  );
}
