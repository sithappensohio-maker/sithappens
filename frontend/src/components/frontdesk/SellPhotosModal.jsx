/* Front Desk → "Sell photos". Always available.
 *
 * A shortcut, not a second way to sell: it opens a Photo Special's or an
 * event's photo orders with the SAME panel the Photo Specials and Events
 * screens use (components/EventPhotosPanel), talking to the same routes, so
 * the sale rings through the register exactly as it does from there.
 *
 *   - On a day one is running, it opens straight on it. A Photo Special shows
 *     today's appointments; "Sell photos" on a row starts an order already
 *     filled in from that reservation.
 *   - On any other day it asks which photos are being bought: someone coming
 *     back the week after is as ordinary as someone buying on the day.
 *   - An event searches the households registered for it; "New photo order"
 *     in the panel is the walk-up with no reservation.
 *
 * `places` is lib/photoDesk.loadPhotoSales()'s list (today's first), null
 * while it is being read, false if it could not be.
 */
import { useCallback, useEffect, useState } from "react";
import { api, formatErr } from "../../lib/api";
import { PhotoOrdersPanel, EventPhotoOrders, STATUS_META } from "../EventPhotosPanel";
import { fmtTime, orderFillFromReservation, searchSpecialReservations, whenWords } from "../../lib/photoDesk";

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
  // Running today: today's appointments (and the special with them). Any other
  // day there is no day's list to show, only the special and its orders.
  const load = useCallback(async () => {
    try {
      if (place.today) {
        const r = await api.get(`/admin/photo-specials/${place.id}/reservations`, { params: { date: place.date } });
        setData(r.data);
      } else {
        const r = await api.get(`/admin/photo-specials/${place.id}`);
        setData({ special: r.data, reservations: [] });
      }
      setErr("");
    } catch (e) { setErr(formatErr(e.response?.data?.detail) || "Couldn't load this Photo Special."); }
  }, [place.id, place.date, place.today]);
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
      {!place.today && (
        <p className="text-[13px] text-shTextMuted" data-testid="sell-photos-not-today">
          {special.name} is not on today{whenWords(place) ? ` (${whenWords(place)})` : ""}. Use New photo order below: search for their reservation, or fill in their details.
        </p>
      )}
      {place.today && <div data-testid="sell-photos-today">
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
                  {r.photo_use_ok && <span className="block text-[11px] font-black text-shPrimary" data-testid={`sell-photos-photo-use-${r.booking_id}`}><i className="fas fa-share-nodes mr-1"/>OK to post photos</span>}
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
      </div>}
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

function PlaceIcon({ place }) {
  return <i className={`fas ${place.kind === "event" ? "fa-calendar-day" : "fa-camera-retro"} mr-1.5`}/>;
}

export default function SellPhotosModal({ places, can, onClose, onRetry }) {
  const [pickedKey, setPickedKey] = useState(null);
  const keyOf = (p) => `${p.kind}:${p.id}`;
  const list = Array.isArray(places) ? places : [];
  const todays = list.filter((p) => p.today);
  const others = list.filter((p) => !p.today);
  // What is on today is what the desk is almost always selling: open on it.
  // With nothing on, nothing is assumed: the desk says which photos.
  const place = list.find((p) => keyOf(p) === pickedKey) || todays[0] || null;
  const tabs = place && !todays.some((p) => keyOf(p) === keyOf(place)) ? [...todays, place] : todays;
  const rest = others.filter((p) => !place || keyOf(p) !== keyOf(place));
  return (
    <div className="fixed inset-0 bg-black/70 flex items-start justify-center p-2 sm:p-4 z-[120] overflow-y-auto"
         onClick={onClose} data-testid="sell-photos">
      <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-3 sm:p-5 w-full max-w-4xl my-4 sm:my-8 min-w-0" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-2 mb-3">
          <h4 className="text-lg font-black text-shText uppercase italic min-w-0" data-testid="sell-photos-title">Sell photos{place ? ` — ${place.name}` : ""}</h4>
          <button type="button" onClick={onClose} aria-label="Close" data-testid="sell-photos-close"
                  className="min-w-[44px] min-h-[44px] text-shTextMuted hover:text-shText text-xl shrink-0"><i className="fas fa-times"/></button>
        </div>

        {places === null && <Loading />}
        {places === false && (
          <div className="space-y-2" data-testid="sell-photos-failed">
            <Loading err="Couldn't load your Photo Specials and events. Nothing was changed." />
            {onRetry && <button type="button" onClick={onRetry} data-testid="sell-photos-retry"
                                className="min-h-[44px] px-4 rounded-lg border border-shBorder text-shText font-black text-[12px] uppercase tracking-widest">Try again</button>}
          </div>
        )}
        {Array.isArray(places) && list.length === 0 && (
          <p className="text-[14px] text-shTextMuted py-4" data-testid="sell-photos-nothing">
            There is nothing to sell photos for yet. Photo packages are set up on a Photo Special (Photo Specials → Edit → Photo packages) or on an event.
          </p>
        )}

        {/* What is on today, plus whichever other one was picked, as buttons; the rest in one list. */}
        {place && (tabs.length > 1 || rest.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 mb-3" data-testid="sell-photos-places">
            {tabs.map((p) => (
              <button key={keyOf(p)} type="button" onClick={() => setPickedKey(keyOf(p))} aria-pressed={keyOf(p) === keyOf(place)}
                      data-testid={`sell-photos-place-${p.id}`}
                      className={`min-h-[40px] px-3 rounded-lg border text-[11px] font-black uppercase tracking-widest ${keyOf(p) === keyOf(place) ? "border-shPrimary bg-shPrimary/15 text-shPrimary" : "border-shBorder text-shTextMuted"}`}>
                <PlaceIcon place={p}/>{p.name}{p.today ? " · today" : ""}
              </button>
            ))}
            {rest.length > 0 && (
              <select value="" onChange={(e) => { if (e.target.value) setPickedKey(e.target.value); }} aria-label="Another special or event"
                      data-testid="sell-photos-other"
                      className="min-h-[40px] max-w-full rounded-lg border border-shBorder bg-[var(--sh-card-base)] px-2 text-[13px] text-shText">
                <option value="">Another special or event…</option>
                {rest.map((p) => <option key={keyOf(p)} value={keyOf(p)}>{p.name}{whenWords(p) ? ` · ${whenWords(p)}` : ""}</option>)}
              </select>
            )}
          </div>
        )}

        {/* Nothing on today: which photos are they buying? */}
        {!place && others.length > 0 && (
          <div data-testid="sell-photos-pick">
            <p className="text-[14px] text-shText mb-2">Nothing is on today. Which photos are they buying?</p>
            <div className="space-y-1.5">
              {others.map((p) => (
                <button key={keyOf(p)} type="button" onClick={() => setPickedKey(keyOf(p))} data-testid={`sell-photos-pick-${p.id}`}
                        className="w-full min-h-[52px] rounded-xl border border-shBorder px-3 py-2 text-left hover:border-shPrimary/60 flex items-center gap-3">
                  <span className="text-shPrimary text-[15px] shrink-0"><PlaceIcon place={p}/></span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[14px] font-black text-shText break-words">{p.name}</span>
                    <span className="block text-[12px] text-shTextMuted">{p.kind === "event" ? "Event" : "Photo Special"}{whenWords(p) ? ` · ${whenWords(p)}` : ""}</span>
                  </span>
                  <i className="fas fa-chevron-right text-shTextMuted text-[12px] shrink-0"/>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* keyed so switching places starts from that place's own data */}
        {place && (place.kind === "event"
          ? <EventDesk key={keyOf(place)} place={place} can={can} />
          : <SpecialDesk key={keyOf(place)} place={place} can={can} />)}
      </div>
    </div>
  );
}
