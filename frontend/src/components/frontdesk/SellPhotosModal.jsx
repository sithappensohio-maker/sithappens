/* Front Desk → "Sell photos".
 *
 * A shortcut, not a second way to sell: on a day with a Photo Special or an
 * event, this opens that day's list with the SAME photo-order panel the Photo
 * Specials and Events screens use (components/EventPhotosPanel), talking to
 * the same routes, so the sale rings through the register exactly as it does
 * from there.
 *
 *   - a Photo Special shows today's appointments; "Sell photos" on a row
 *     starts an order already filled in from that reservation;
 *   - an event searches the households registered for it;
 *   - "New photo order" in the panel is the walk-up with no reservation.
 *
 * `places` is lib/photoDesk.loadPhotoSalesToday()'s list.
 */
import { useCallback, useEffect, useState } from "react";
import { api, formatErr } from "../../lib/api";
import { PhotoOrdersPanel, EventPhotoOrders, STATUS_META } from "../EventPhotosPanel";
import { fmtTime, orderFillFromReservation, searchSpecialReservations } from "../../lib/photoDesk";

const NO_PACKAGES = "has no photo packages yet, so there is nothing to ring up. Add them under";

function Loading({ err }) {
  return err
    ? <p className="text-[14px] text-red-300 bg-red-500/10 rounded-xl p-3 font-black" data-testid="sell-photos-error">{err}</p>
    : <p className="text-shTextMuted text-sm py-6 text-center">Loading…</p>;
}

function SpecialDesk({ place, can }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const [startOrder, setStartOrder] = useState(null);
  const clearStartOrder = useCallback(() => setStartOrder(null), []);
  const load = useCallback(async () => {
    try {
      const r = await api.get(`/admin/photo-specials/${place.id}/reservations`, { params: { date: place.date } });
      setData(r.data); setErr("");
    } catch (e) { setErr(formatErr(e.response?.data?.detail) || "Couldn't load today's appointments."); }
  }, [place.id, place.date]);
  useEffect(() => { load(); }, [load]);
  const search = useCallback((q) => searchSpecialReservations(place.id, q), [place.id]);

  if (!data) return <Loading err={err} />;
  const special = data.special;
  const today = (data.reservations || []).filter((r) => r.status !== "cancelled");
  return (
    <div className="space-y-4">
      {(special.photo_packages || []).length === 0 && (
        <p className="text-[13px] text-shAccent" data-testid="sell-photos-no-packages">
          {special.name} {NO_PACKAGES} Photo Specials → Edit → Photo packages.
        </p>
      )}
      <div data-testid="sell-photos-today">
        <p className="text-[11px] font-black uppercase tracking-widest text-shTextMuted mb-1.5">Today's appointments ({today.length})</p>
        {today.length === 0 ? (
          <p className="text-[13px] text-shTextMuted" data-testid="sell-photos-none-today">
            Nobody is booked today. For someone who walked up, use New photo order below.
          </p>
        ) : (
          <div className="space-y-1.5">
            {today.map((r) => (
              <div key={r.booking_id} data-testid={`sell-photos-row-${r.booking_id}`}
                   className="rounded-xl border border-shBorder p-2.5 flex items-center gap-3">
                <span className="w-[68px] shrink-0 text-center text-[14px] font-black text-shText">{fmtTime(r.time)}</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[14px] font-black text-shText break-words">
                    {r.dog_name}{r.other_dogs ? <span className="font-bold text-shTextMuted"> + {r.other_dogs}</span> : null}
                  </span>
                  <span className="block text-[12px] text-shTextMuted truncate">{r.client_name}</span>
                  {(r.photo_orders || []).map((o) => (
                    <span key={o.id} data-testid={`sell-photos-row-order-${o.id}`} className="block text-[11px] font-black text-shSecondary truncate">
                      <i className="fas fa-camera-retro mr-1"/>{o.order_number} · {o.package_name}{o.qty > 1 ? ` × ${o.qty}` : ""} · {STATUS_META[o.status]?.label || o.status}
                    </span>
                  ))}
                </span>
                <button type="button" onClick={() => setStartOrder(orderFillFromReservation(r))}
                        data-testid={`sell-photos-order-${r.booking_id}`}
                        className="min-h-[44px] px-3 rounded-lg bg-shPrimary text-bgHeader font-black text-[11px] uppercase tracking-widest shrink-0">
                  <i className="fas fa-camera-retro mr-1"/>Sell photos
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
      <PhotoOrdersPanel owner={special} base={`/admin/photo-specials/${place.id}`} can={can}
                        search={search} searchLabel="Find a reservation" searchPlaceholder="Owner, dog, email or phone"
                        linkedLabel="Linked to their reservation" subtitle="Ring up the package after the session, deliver within the week."
                        startOrder={startOrder} onStartOrderUsed={clearStartOrder} onOrdersChanged={load}/>
    </div>
  );
}

function EventDesk({ place, can }) {
  const [event, setEvent] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    api.get(`/admin/events/${place.id}`)
      .then((r) => { if (alive) setEvent(r.data.event); })
      .catch((e) => { if (alive) setErr(formatErr(e.response?.data?.detail) || "Couldn't load the event."); });
    return () => { alive = false; };
  }, [place.id]);
  if (!event) return <Loading err={err} />;
  return (
    <div className="space-y-4">
      {(event.photo_packages || []).length === 0 && (
        <p className="text-[13px] text-shAccent" data-testid="sell-photos-no-packages">
          {event.name} {NO_PACKAGES} Events → the event → Edit.
        </p>
      )}
      <EventPhotoOrders event={event} can={can} />
    </div>
  );
}

export default function SellPhotosModal({ places, can, onClose }) {
  const [pickedKey, setPickedKey] = useState(null);
  const keyOf = (p) => `${p.kind}:${p.id}`;
  const place = places.find((p) => keyOf(p) === pickedKey) || places[0];
  if (!place) return null;
  return (
    <div className="fixed inset-0 bg-black/70 flex items-start justify-center p-2 sm:p-4 z-[120] overflow-y-auto"
         onClick={onClose} data-testid="sell-photos">
      <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-3 sm:p-5 w-full max-w-4xl my-4 sm:my-8 min-w-0" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-2 mb-3">
          <h4 className="text-lg font-black text-shText uppercase italic min-w-0" data-testid="sell-photos-title">Sell photos — {place.name}</h4>
          <button type="button" onClick={onClose} aria-label="Close" data-testid="sell-photos-close"
                  className="min-w-[44px] min-h-[44px] text-shTextMuted hover:text-shText text-xl shrink-0"><i className="fas fa-times"/></button>
        </div>
        {places.length > 1 && (
          <div className="flex flex-wrap gap-1.5 mb-3" data-testid="sell-photos-places">
            {places.map((p) => (
              <button key={keyOf(p)} type="button" onClick={() => setPickedKey(keyOf(p))} aria-pressed={keyOf(p) === keyOf(place)}
                      data-testid={`sell-photos-place-${p.id}`}
                      className={`min-h-[40px] px-3 rounded-lg border text-[11px] font-black uppercase tracking-widest ${keyOf(p) === keyOf(place) ? "border-shPrimary bg-shPrimary/15 text-shPrimary" : "border-shBorder text-shTextMuted"}`}>
                <i className={`fas ${p.kind === "event" ? "fa-calendar-day" : "fa-camera-retro"} mr-1.5`}/>{p.name}
              </button>
            ))}
          </div>
        )}
        {/* keyed so switching places starts from that place's own data */}
        {place.kind === "event"
          ? <EventDesk key={keyOf(place)} place={place} can={can} />
          : <SpecialDesk key={keyOf(place)} place={place} can={can} />}
      </div>
    </div>
  );
}
