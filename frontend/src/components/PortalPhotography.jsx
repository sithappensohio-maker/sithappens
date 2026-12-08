import { useEffect, useRef, useState } from "react";
import { api, API_BASE } from "../lib/api";
import NeonEdge from "./premium/NeonEdge";
import NeonIconStage from "./premium/NeonIconStage";
import SectionCard from "./premium/SectionCard";
import PremiumButton from "./premium/PremiumButton";
import EmptyState from "./premium/EmptyState";
import { accentRgb } from "./premium/tokens";
import CoverPicture from "./photography/CoverPicture";
import { shortDate } from "../lib/bookingBlocks";
import { PHOTO_PRICE_NOTICE, PHOTO_WHO_DOES_WHAT, SESSION_CARD, groupByCategory, inListingOrder, packWords, photoPacks, sessionGrid } from "../lib/photoCategories";
import { feeSummary, forgetSessionBeingPaid, money, rememberSessionBeingPaid, sessionBeingPaid } from "../lib/photoSessionFee";
import { payForVideoSession as payAtShopCheckout } from "./video/VideoBookModal";
import MyPhotoGalleries from "./photography/MyPhotoGalleries";
import MyPhotoSessions, { PhotoFaq } from "./photography/MyPhotoSessions";

/* Photography Phase 1 — dedicated full-screen client Photography page.
 * Reuses the existing photography booking service/pricing, the existing
 * per-client + site-wide gallery-link fallback, and the existing
 * service_descriptions copy. The only new data here is the admin-uploaded
 * featured-photo gallery (photography_gallery) and the page headline. */

function GalleryPhoto({ photoId, alt, onClick }) {
  const [src, setSrc] = useState(null);
  useEffect(() => {
    let cancelled = false;
    api.get(`/photography/gallery/${photoId}`)
      .then(({ data }) => { if (!cancelled) setSrc(data.data); })
      .catch(() => { if (!cancelled) setSrc(null); });
    return () => { cancelled = true; };
  }, [photoId]);

  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={`photography-photo-${photoId}`}
      className="relative w-full aspect-square rounded-xl overflow-hidden border border-shBorder hover:border-shAccent/60 transition group"
      style={{ background: "var(--sh-card-base)" }}
    >
      {src ? (
        <img src={src} alt={alt || ""} loading="lazy" className="w-full h-full object-cover group-hover:scale-[1.03] transition duration-300" />
      ) : (
        <div className="w-full h-full grid place-items-center text-shTextMuted">
          <i className="fas fa-image text-2xl" />
        </div>
      )}
    </button>
  );
}

function Lightbox({ photos, index, onClose, onPrev, onNext }) {
  const [src, setSrc] = useState(null);
  const touchX = useRef(null);
  const photo = photos[index];

  useEffect(() => {
    if (!photo) return;
    let cancelled = false;
    setSrc(null);
    api.get(`/photography/gallery/${photo.id}`)
      .then(({ data }) => { if (!cancelled) setSrc(data.data); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [photo]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft") onPrev();
      if (e.key === "ArrowRight") onNext();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, onPrev, onNext]);

  if (!photo) return null;

  const onTouchStart = (e) => { touchX.current = e.touches[0].clientX; };
  const onTouchEnd = (e) => {
    if (touchX.current == null) return;
    const dx = e.changedTouches[0].clientX - touchX.current;
    if (dx > 50) onPrev();
    else if (dx < -50) onNext();
    touchX.current = null;
  };

  return (
    <div
      className="fixed inset-0 z-[100] bg-black/90 flex items-center justify-center p-3 sm:p-8"
      onClick={onClose}
      data-testid="photography-lightbox"
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      <button onClick={onClose} className="absolute top-4 right-4 text-shTextMuted hover:text-shText text-2xl z-10" data-testid="photography-lightbox-close">
        <i className="fas fa-xmark" />
      </button>
      {photos.length > 1 && (
        <button
          onClick={(e) => { e.stopPropagation(); onPrev(); }}
          className="hidden sm:grid absolute left-4 top-1/2 -translate-y-1/2 w-11 h-11 rounded-full place-items-center text-shText border border-shBorder hover:border-shAccent/60 transition"
          style={{ background: "var(--sh-card-base)" }}
          data-testid="photography-lightbox-prev"
        >
          <i className="fas fa-chevron-left" />
        </button>
      )}
      <div className="max-w-4xl max-h-full flex flex-col items-center gap-3" onClick={(e) => e.stopPropagation()}>
        {src ? (
          <img src={src} alt={photo.title || ""} className="max-h-[75vh] sm:max-h-[80vh] max-w-full object-contain rounded-lg" />
        ) : (
          <div className="w-72 h-72 grid place-items-center text-shTextMuted">
            <i className="fas fa-spinner fa-spin text-2xl" />
          </div>
        )}
        {(photo.title || photo.caption) && (
          <div className="text-center px-3">
            {photo.title && <p className="text-shText font-bold">{photo.title}</p>}
            {photo.caption && <p className="text-shTextMuted text-[13px] mt-1">{photo.caption}</p>}
          </div>
        )}
      </div>
      {photos.length > 1 && (
        <button
          onClick={(e) => { e.stopPropagation(); onNext(); }}
          className="hidden sm:grid absolute right-4 top-1/2 -translate-y-1/2 w-11 h-11 rounded-full place-items-center text-shText border border-shBorder hover:border-shAccent/60 transition"
          style={{ background: "var(--sh-card-base)" }}
          data-testid="photography-lightbox-next"
        >
          <i className="fas fa-chevron-right" />
        </button>
      )}
      {photos.length > 1 && (
        <div className="sm:hidden absolute bottom-6 left-1/2 -translate-x-1/2 flex gap-4">
          <button onClick={(e) => { e.stopPropagation(); onPrev(); }} className="text-shText text-xl px-4" data-testid="photography-lightbox-prev-mobile"><i className="fas fa-chevron-left" /></button>
          <button onClick={(e) => { e.stopPropagation(); onNext(); }} className="text-shText text-xl px-4" data-testid="photography-lightbox-next-mobile"><i className="fas fa-chevron-right" /></button>
        </div>
      )}
    </div>
  );
}

/**
 * Back from the card page after paying a session fee. The address the Shop
 * returns to says only that a checkout ended, never that money arrived, so
 * this asks the server about the session itself until it says "paid".
 *   checking -> paid | unpaid (finish paying) | gone (the hold ran out)
 */
const RETURN_POLLS = 16; // about 40 seconds at 2.5s

function PhotoSessionReturn({ onSettled = () => {} }) {
  const [view, setView] = useState(null);
  const [busy, setBusy] = useState(false);
  const payKey = useRef(null);
  // The sessions list below re-reads itself once the payment's outcome is known.
  const settled = useRef(onSettled);
  settled.current = onSettled;

  useEffect(() => {
    const bookingId = sessionBeingPaid();
    const params = new URLSearchParams(window.location.search);
    const orderId = params.get("shop_order");
    forgetSessionBeingPaid();
    if (!bookingId || !orderId) return undefined;
    const backedOut = params.get("stripe") === "cancel";
    params.delete("shop_order");
    params.delete("stripe");
    const rest = params.toString();
    window.history.replaceState({}, "", window.location.pathname + (rest ? `?${rest}` : ""));
    if (backedOut) api.post(`/shop/orders/${encodeURIComponent(orderId)}/cancel-checkout`).catch(() => {});

    let tries = 0;
    let timer = null;
    const stop = () => { if (timer) clearInterval(timer); };
    const ask = () => api.get(`/portal/photography/sessions/${bookingId}/fee`)
      .then(({ data }) => {
        if (data.state === "paid") { stop(); setView({ phase: "paid", fee: data }); settled.current(); return; }
        tries += 1;
        if (backedOut || tries >= RETURN_POLLS) { stop(); setView({ phase: "unpaid", fee: data, bookingId }); settled.current(); return; }
        setView({ phase: "checking" });
      })
      .catch((e) => { stop(); setView({ phase: e?.response?.status === 404 ? "gone" : "unknown" }); settled.current(); });
    setView({ phase: "checking" });
    ask();
    timer = setInterval(ask, 2500);
    return stop;
  }, []);

  if (!view) return null;
  const finish = async () => {
    setBusy(true);
    try {
      rememberSessionBeingPaid(view.bookingId);
      await payAtShopCheckout(view.fee.pay, payKey); // leaves for the card page
    } catch {
      setBusy(false);
      setView({ phase: "gone" });
    }
  };
  const until = view.fee?.hold_until
    ? new Date(view.fee.hold_until).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "";
  return (
    <SectionCard accent={view.phase === "paid" ? "lime" : "orange"} intensity="standard" data-testid="photography-payment-return" data-phase={view.phase}>
      {view.phase === "checking" && <p className="text-[15px] text-shText"><i className="fas fa-spinner fa-spin mr-2" />Checking your payment…</p>}
      {view.phase === "paid" && (
        <p className="text-[15px] text-shText"><i className="fas fa-circle-check text-shPrimary mr-2" />
          <span className="font-black">Payment received. You&apos;re booked!</span> We&apos;ve emailed you the details.</p>
      )}
      {view.phase === "unpaid" && (
        <div className="space-y-3">
          <p className="text-[15px] text-shText"><i className="fas fa-circle-exclamation text-shOrange mr-2" />
            <span className="font-black">Your session isn&apos;t paid for yet, so it isn&apos;t confirmed.</span>
            {until ? ` We're holding your time until ${until}.` : ""}</p>
          {view.fee?.pay && (
            <PremiumButton variant="orange" disabled={busy} onClick={finish} data-testid="photography-finish-paying">
              {busy ? "Opening the card page…" : `Finish paying ${money(view.fee.pay.amount)}`}
            </PremiumButton>
          )}
        </div>
      )}
      {view.phase === "gone" && (
        <p className="text-[15px] text-shText"><i className="fas fa-circle-exclamation text-shOrange mr-2" />
          The hold on your time ran out, so nothing was booked. If your card was charged it will be refunded. Please book again.</p>
      )}
      {view.phase === "unknown" && (
        <p className="text-[15px] text-shText"><i className="fas fa-circle-exclamation text-shOrange mr-2" />
          We couldn&apos;t check your payment just now. Refresh this page in a minute, or message us.</p>
      )}
    </SectionCard>
  );
}

/** "Sat, Dec 12" or "Sat, Dec 12 to Sun, Dec 20". */
const specialDays = (sp) => (sp.last_date && sp.last_date !== sp.first_date ? `${shortDate(sp.first_date)} to ${shortDate(sp.last_date)}` : shortDate(sp.first_date));

export default function PortalPhotography({ pubSettings, client, services = [], onBookSession, onAskAboutPhotography, onManageBookings = null, onOpenPack = null }) {
  const [photos, setPhotos] = useState([]);
  const [studio, setStudio] = useState(null);          // the studio's own numbers and wording, for the FAQ
  const [sessionsVersion, setSessionsVersion] = useState(0);
  const [lightboxIndex, setLightboxIndex] = useState(null);

  const [specials, setSpecials] = useState([]);        // Photo Specials with a day still ahead
  const [packs, setPacks] = useState([]);              // prepaid photography packs on sale in the Shop

  useEffect(() => {
    api.get("/photography/gallery").then(({ data }) => setPhotos(data || [])).catch(() => setPhotos([]));
    api.get("/public/photo-specials").then(({ data }) => setSpecials(data?.specials || [])).catch(() => setSpecials([]));
    api.get("/shop/catalog").then(({ data }) => setPacks(photoPacks(data))).catch(() => setPacks([]));
  }, []);

  const headline = pubSettings?.photography_page?.headline || "Capture the moments worth keeping.";
  const summary = pubSettings?.service_descriptions?.photography
    || "Professional pet photography sessions. Capture your pup's personality with a custom shoot.";
  const portfolioUrl = pubSettings?.client_portal_links?.photography_portfolio_url || "";
  const clientGalleryUrl = client?.photo_gallery_url || pubSettings?.client_portal_links?.photo_gallery_url || "";

  // A session is bookable only when one is actually configured AND the client
  // booking flow allows it — `client_booking_enabled` comes from the same
  // booking_flow_controls the server enforces with.
  const bookable = (services || []).some(
    (svc) => svc && svc.active !== false && svc.booking_flow?.client_booking_enabled !== false);

  // Photo session credits left. My Sessions reads the current number with the sessions (so it is right
  // straight after one is used or comes back); the account's own figure is the starting point.
  const creditsLeft = Math.floor(Number(studio?.session_credits ?? client?.photography_credits ?? 0));

  const closeLightbox = () => setLightboxIndex(null);
  const prevPhoto = () => setLightboxIndex((i) => (i - 1 + photos.length) % photos.length);
  const nextPhoto = () => setLightboxIndex((i) => (i + 1) % photos.length);

  return (
    <div className="space-y-6 sm:space-y-8 pb-8" data-testid="portal-photography-page">
      <PhotoSessionReturn onSettled={() => setSessionsVersion((n) => n + 1)} />
      {/* The client's own delivered galleries come first: it is what they came for. */}
      <MyPhotoGalleries />
      <MyPhotoSessions refreshKey={sessionsVersion} onManage={onManageBookings} onStudio={setStudio} />
      {/* Hero */}
      <NeonEdge accentRgb={accentRgb("orange")} intensity="hero" className="p-5 sm:p-10 sh-theme-section-header-client">
        <div className="flex flex-col sm:flex-row items-center sm:items-start gap-5 sm:gap-8 text-center sm:text-left">
          <NeonIconStage icon="fa-camera-retro" accentRgb={accentRgb("orange")} strong sizeClass="w-20 h-20 sm:w-28 sm:h-28" iconSizeClass="text-3xl sm:text-4xl" />
          <div className="flex-1 min-w-0">
            <p className="text-[12px] font-bold uppercase tracking-[0.35em] text-shAccent mb-2">Photography</p>
            <h1 className="sh-display text-2xl sm:text-4xl text-shText leading-tight mb-3">{headline}</h1>
            <p className="text-[14px] sm:text-[15px] text-shTextMuted max-w-xl leading-relaxed mb-5">{summary}</p>
            <div className="flex flex-wrap justify-center sm:justify-start gap-3">
              {/* Stage 1 — this button used to open the generic Book a Service
                  wizard, which has no photography category at all, so a client
                  who pressed it landed somewhere photography did not exist.
                  It now only appears when there is a real bookable session. */}
              {bookable ? (
                <PremiumButton variant="orange" onClick={() => onBookSession()} data-testid="photography-book-session-btn">
                  <i className="fas fa-calendar-plus" /> Book a Session
                </PremiumButton>
              ) : (
                <PremiumButton variant="secondary" onClick={() => onAskAboutPhotography?.()} data-testid="photography-enquire-btn">
                  <i className="fas fa-comments" /> Ask about a session
                </PremiumButton>
              )}
              {portfolioUrl && (
                <PremiumButton variant="secondary" as="a" href={portfolioUrl} target="_blank" rel="noreferrer" data-testid="photography-view-galleries-btn">
                  <i className="fas fa-images" /> View Galleries
                </PremiumButton>
              )}
            </div>
          </div>
        </div>
      </NeonEdge>

      {/* Featured Photos */}
      <div data-testid="photography-featured-section">
        <p className="text-[12px] font-bold uppercase tracking-[0.3em] text-shAccent mb-3">
          <i className="fas fa-star mr-1.5" />Featured Photos
        </p>
        {photos.length === 0 ? (
          <EmptyState icon="fa-camera-retro" accent="orange" title="Gallery coming soon" description="Sample photography sessions will appear here." />
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
            {photos.map((p, i) => (
              <GalleryPhoto key={p.id} photoId={p.id} alt={p.title} onClick={() => setLightboxIndex(i)} />
            ))}
          </div>
        )}
      </div>

      {/* Sessions & Packages */}
      <div data-testid="photography-packages-section">
        <p className="text-[12px] font-bold uppercase tracking-[0.3em] text-shAccent mb-3">
          <i className="fas fa-tags mr-1.5" />Sessions &amp; Packages
        </p>
        {services.length === 0 ? (
          <SectionCard accent="orange" intensity="subtle">
            <p className="text-shTextMuted text-[13px]">
              Photo sessions are arranged with us directly at the moment — send us a message
              and we&apos;ll sort out a date that works for you and your dog.
            </p>
          </SectionCard>
        ) : (
          <>
          <p className="text-[13px] text-shTextMuted leading-relaxed mb-4 max-w-3xl" data-testid="photography-price-notice">
            <i className="fas fa-circle-info text-shAccent mr-1.5" />{PHOTO_PRICE_NOTICE} {PHOTO_WHO_DOES_WHAT}
          </p>
          {groupByCategory(inListingOrder(services), (svc) => svc.photo_category).map((group) => (
          <div key={group.key} className="mb-6 last:mb-0" data-testid={`photography-group-${group.key}`}>
          <p className="text-[13px] font-black uppercase tracking-[0.2em] text-shText mb-3">{group.label}</p>
          <div className={sessionGrid(group.items.length)}>
            {group.items.map((svc) => {
              // A training-graduates session type: the server says which of this client's dogs qualify.
              const noGraduate = svc.session_fee?.eligibility === "training_graduates" && (svc.photo_eligible_dog_ids || []).length === 0;
              return (
              <SectionCard key={svc.id} accent="orange" intensity="standard" className={`flex flex-col ${SESSION_CARD}`} data-testid={`photography-package-${svc.id}`}>
                {svc.photo_cover_id && (
                  <CoverPicture src={`${API_BASE}/public/photography/covers/${svc.id}?v=${String(svc.photo_cover_id).slice(0, 8)}`} focus={svc.photo_cover_focus} loading="lazy"
                                className="w-full aspect-[3/2] object-cover rounded-lg mb-3" data-testid={`photography-package-cover-${svc.id}`} />
                )}
                <p className="text-shText font-bold text-[15px] tracking-tight">{svc.name}</p>
                {svc.description && <p className="text-shTextMuted text-[13px] mt-1.5 leading-relaxed flex-1">{svc.description}</p>}
                <div className="flex items-center justify-between mt-4">
                  <div>
                    <p className="text-shAccent font-bold text-xl" data-testid={`photography-package-price-${svc.id}`}>
                      {svc.session_fee ? feeSummary(svc) : `$${Number(svc.base_price || 0).toFixed(2)}`}
                    </p>
                    {svc.duration_minutes ? <p className="text-[11px] text-shTextMuted uppercase tracking-widest">{svc.duration_minutes} min</p> : null}
                    {svc.session_fee?.payment?.short ? <p className="text-[12px] text-shTextMuted mt-1">{svc.session_fee.payment.short}</p> : null}
                    {svc.session_fee?.available_words ? <p className="text-[12px] text-shTextMuted mt-1" data-testid={`photo-service-season-${svc.id}`}>Offered {svc.session_fee.available_words}</p> : null}
                  </div>
                </div>
                {svc.session_fee?.eligibility_note && (
                  <p className="text-[13px] font-bold text-shAccent mt-2" data-testid={`photography-package-eligibility-${svc.id}`}>
                    <i className="fas fa-graduation-cap mr-1.5" />{svc.session_fee.eligibility_note}
                  </p>
                )}
                {noGraduate ? (
                  <p className="mt-3 text-[13px] text-shTextMuted rounded-lg border border-shBorder p-3" data-testid={`photography-package-not-yet-${svc.id}`}>
                    You&apos;ll be able to book this once your dog has graduated from a training program.
                  </p>
                ) : (
                  <PremiumButton variant="orange" onClick={() => onBookSession(svc.id)} className="mt-3 w-full justify-center" data-testid={`photography-book-package-${svc.id}`}>
                    Book This Session
                  </PremiumButton>
                )}
              </SectionCard>
              );
            })}
          </div>
          </div>
          ))}
          </>
        )}
      </div>

      {/* Photography Collections: prepaid photography packs. Bought in the Shop; each credit then pays a session here. */}
      {packs.length > 0 && (
        <div data-testid="photography-collections-section">
          <p className="text-[12px] font-bold uppercase tracking-[0.3em] text-shAccent mb-3">
            <i className="fas fa-layer-group mr-1.5" />Photography Collections
          </p>
          {creditsLeft > 0 && (
            <p className="text-[14px] text-shText mb-3" data-testid="photography-credits-left">
              <i className="fas fa-ticket text-shAccent mr-2" />You have <span className="font-black">{creditsLeft} photo session credit{creditsLeft === 1 ? "" : "s"}</span> to use. Pick a session above and choose your credit when you book.
            </p>
          )}
          <div className={sessionGrid(packs.length)}>
            {packs.map((pack) => {
              const words = packWords(pack, services);
              return (
                <SectionCard key={pack.id} accent="amber" intensity="standard" className={`flex flex-col ${SESSION_CARD}`} data-testid={`photography-pack-${pack.id}`}>
                  <p className="text-shText font-bold text-[15px] tracking-tight">{pack.name}</p>
                  {pack.description && <p className="text-shTextMuted text-[13px] mt-1.5 leading-relaxed flex-1 whitespace-pre-wrap">{pack.description.replace(/<[^>]+>/g, " ")}</p>}
                  <p className="text-shAccent font-bold text-xl mt-3" data-testid={`photography-pack-price-${pack.id}`}>{words.price}{words.sessions ? <span className="text-shTextMuted text-[13px] font-normal"> · {words.sessions}</span> : null}</p>
                  {words.saves && <p className="text-[12px] text-shTextMuted mt-1" data-testid={`photography-pack-saves-${pack.id}`}>{words.regular} · <span className="text-shText font-bold">{words.saves}</span></p>}
                  {words.usedOn.length > 0 && <p className="text-[12px] text-shTextMuted mt-1">Each credit pays for: {words.usedOn.join(", ")}.</p>}
                  <p className="text-[12px] text-shTextMuted mt-1">Extra pets pay their fee. A credit comes back if you cancel.</p>
                  <PremiumButton variant="orange" onClick={() => onOpenPack?.(pack)} className="mt-3 w-full justify-center" data-testid={`photography-pack-buy-${pack.id}`}>
                    <i className="fas fa-cart-plus" /> View &amp; Buy
                  </PremiumButton>
                </SectionCard>
              );
            })}
          </div>
        </div>
      )}

      {/* Seasonal Events: the studio's Photo Specials with a day still ahead (the same list the public page shows). */}
      {specials.length > 0 && (
        <div data-testid="photography-seasonal-section">
          <p className="text-[12px] font-bold uppercase tracking-[0.3em] text-shAccent mb-3">
            <i className="fas fa-gift mr-1.5" />Seasonal Events
          </p>
          <div className={sessionGrid(specials.length)}>
            {specials.map((sp) => (
              <SectionCard key={sp.slug} accent="lime" intensity="standard" className={`flex flex-col ${SESSION_CARD}`} data-testid={`photography-special-${sp.slug}`}>
                {sp.has_hero_image && (
                  <img src={`${API_BASE}/public/photo-specials/${sp.slug}/hero${sp.hero_version ? `?v=${sp.hero_version}` : ""}`} alt="" loading="lazy" className="w-full aspect-[3/2] object-cover rounded-lg mb-3" />
                )}
                <p className="text-shText font-bold text-[15px] tracking-tight">{sp.name}</p>
                {sp.headline && <p className="text-shTextMuted text-[13px] mt-1.5 leading-relaxed flex-1">{sp.headline}</p>}
                {sp.first_date && <p className="text-[12px] text-shTextMuted mt-2"><i className="fas fa-calendar-day mr-1.5" />{specialDays(sp)}</p>}
                {sp.location_name && <p className="text-[12px] text-shTextMuted mt-1"><i className="fas fa-location-dot mr-1.5" />{sp.location_name}</p>}
                <PremiumButton variant="secondary" as="a" href={`/photo-specials/${sp.slug}`} className="mt-3 w-full justify-center" data-testid={`photography-special-open-${sp.slug}`}>
                  {sp.booking_open ? "Pick your time" : "See the details"}
                </PremiumButton>
              </SectionCard>
            ))}
          </div>
        </div>
      )}

      <PhotoFaq studio={studio} />

      {/* Already had a session? */}
      <SectionCard accent="orange" intensity="subtle" data-testid="photography-client-gallery-section">
        <p className="text-[12px] font-bold uppercase tracking-[0.3em] text-shAccent mb-2">Already Had a Session?</p>
        <p className="text-shTextMuted text-[13px] leading-relaxed mb-3">
          Your finished, edited gallery is delivered securely through ShootProof, our gallery partner. Sit Happens doesn&apos;t host your finished photos directly.
        </p>
        {clientGalleryUrl ? (
          <PremiumButton variant="secondary" as="a" href={clientGalleryUrl} target="_blank" rel="noreferrer" data-testid="photography-client-gallery-btn">
            <i className="fas fa-arrow-up-right-from-square" /> View Client Galleries
          </PremiumButton>
        ) : (
          <p className="text-[12px] text-shTextMuted italic">No gallery link on file yet — we&apos;ll send you one after your session.</p>
        )}
      </SectionCard>

      {lightboxIndex !== null && (
        <Lightbox photos={photos} index={lightboxIndex} onClose={closeLightbox} onPrev={prevPhoto} onNext={nextPhoto} />
      )}
    </div>
  );
}
