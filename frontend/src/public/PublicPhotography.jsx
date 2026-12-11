import { useEffect, useState } from "react";
import { api, API_BASE } from "../lib/api";
import { useAuth } from "../lib/auth";
import { shortDate } from "../lib/bookingBlocks";
import CoverPicture from "../components/photography/CoverPicture";
import { PHOTO_CATEGORIES, PHOTO_PRICE_NOTICE, PHOTO_WHO_DOES_WHAT, SESSION_CARD, groupByCategory, packWords, photoPacks, sessionGrid } from "../lib/photoCategories";
import { photoFaqItems } from "../lib/photoFaq";
import { feeSummary, money } from "../lib/photoSessionFee";
import PublicSiteShell from "./PublicSiteShell";
import { Eyebrow, Title, Section, Cta, usePublicDoors, ContactStrip, FaqList, FinalCta } from "./PublicBits";
import { usePublicSite, usePublicPageMeta } from "./publicSite";
import { PHOTOGRAPHY } from "./publicContent";

/* The public Pet Photography page (/photography): what a visitor sees before
 * they have an account.
 *
 * Everything on it comes from two logged-out reads:
 *   GET /public/photography      session types a client can book, the owner's
 *                                showcase photos, the studio's FAQ facts
 *   GET /public/photo-specials   seasonal specials with a day still ahead
 * Neither ever returns anything from a customer's private gallery.
 *
 * Booking happens in the app: "Book" goes to the client's Photography page
 * (sign-in or sign-up first for a visitor) and straight into that session
 * type's booking.
 */

/** Where "Book" goes. A visitor signs in (or creates an account) and lands in the booking. */
export function photoBookHref(user, serviceId = "") {
  if (user && user.role !== "client") return "/admin/photography";
  return `/portal?view=photography${serviceId ? `&book=${encodeURIComponent(serviceId)}` : ""}`;
}
export const showcaseUrl = (photo) => `${API_BASE}/public/photography/photos/${photo.id}`;
export const coverUrl = (type) => (type.cover_version ? `${API_BASE}/public/photography/covers/${type.id}?v=${type.cover_version}` : null);
export const specialHeroUrl = (sp) => (sp.has_hero_image ? `${API_BASE}/public/photo-specials/${sp.slug}/hero${sp.hero_version ? `?v=${sp.hero_version}` : ""}` : null);

/** "Sat, Dec 12" or "Sat, Dec 12 to Sun, Dec 20". */
export function specialDates(sp) {
  if (!sp.first_date) return "";
  return sp.last_date && sp.last_date !== sp.first_date ? `${shortDate(sp.first_date)} to ${shortDate(sp.last_date)}` : shortDate(sp.first_date);
}

/** The short facts under a session type's price. */
export function sessionFacts(type, studio) {
  const fee = type.session_fee;
  const days = Number(fee?.gallery_delivery_days || studio?.gallery_days || 0);
  return [
    fee?.available_words ? { icon: "fa-calendar-days", text: `Offered ${fee.available_words}` } : null,
    type.duration_minutes ? { icon: "fa-clock", text: `${type.duration_minutes} minutes` } : null,
    fee && fee.max_pets > 1 ? { icon: "fa-paw", text: `Up to ${fee.max_pets} pets` } : null,
    fee ? { icon: "fa-credit-card", text: fee.payment?.short || "" } : { icon: "fa-credit-card", text: "Paid at your visit" },
    fee && days ? { icon: "fa-images", text: `Private gallery in about ${days} days` } : null,
    fee?.location ? { icon: "fa-location-dot", text: fee.location } : null,
  ].filter((f) => f && f.text);
}

const STEPS = [
  { icon: "fa-calendar-plus", title: "Book", body: "Pick a session type and a time in your account. Some sessions are paid online when you book; others when you arrive." },
  { icon: "fa-camera-retro", title: "Your session", body: "Bring your dog and a favourite toy. We'll tell you how to prepare, and we go at your dog's pace." },
  { icon: "fa-wand-magic-sparkles", title: "We edit", body: "We choose and edit the best photographs, then email you the moment they're ready." },
  { icon: "fa-images", title: "Your private gallery", body: "See your photos in a private online gallery and order digital images, prints and keepsakes there." },
];

function Lightbox({ photos, index, onClose, onMove }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); if (e.key === "ArrowRight") onMove(1); if (e.key === "ArrowLeft") onMove(-1); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, onMove]);
  const photo = photos[index];
  const round = "w-12 h-12 rounded-full bg-black/60 border border-white/20 text-white grid place-items-center hover:border-shOrange";
  return (
    <div className="fixed inset-0 z-[70] bg-black/90 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label={photo.title || "Photo"} onClick={onClose} data-testid="site-photo-lightbox">
      <img src={showcaseUrl(photo)} alt={photo.title || "A Sit Happens portrait"} className="max-w-full max-h-[82vh] rounded-xl object-contain" onClick={(e) => e.stopPropagation()} />
      {photo.caption && <p className="absolute bottom-4 left-0 right-0 text-center text-[14px] text-gray-200 px-16">{photo.caption}</p>}
      <button type="button" className={`absolute top-4 right-4 ${round}`} onClick={onClose} aria-label="Close" data-testid="site-photo-lightbox-close"><i className="fas fa-xmark" /></button>
      {photos.length > 1 && (
        <>
          <button type="button" className={`absolute left-3 top-1/2 -translate-y-1/2 ${round}`} onClick={(e) => { e.stopPropagation(); onMove(-1); }} aria-label="Previous photo"><i className="fas fa-chevron-left" /></button>
          <button type="button" className={`absolute right-3 top-1/2 -translate-y-1/2 ${round}`} onClick={(e) => { e.stopPropagation(); onMove(1); }} aria-label="Next photo"><i className="fas fa-chevron-right" /></button>
        </>
      )}
    </div>
  );
}

export default function PublicPhotography() {
  const { user } = useAuth();
  const { site, data } = usePublicSite();
  usePublicPageMeta("/photography", data);
  const { openInquiry, openMeetGreet, modals } = usePublicDoors();
  const [page, setPage] = useState(null);         // null = loading
  const [specials, setSpecials] = useState([]);
  const [packs, setPacks] = useState([]);         // prepaid photography packs the public Shop shows
  const [open, setOpen] = useState(null);         // the showcase photo being looked at

  useEffect(() => {
    let alive = true;
    api.get("/public/photography").then((r) => { if (alive) setPage(r.data || {}); }).catch(() => { if (alive) setPage({}); });
    api.get("/public/photo-specials").then((r) => { if (alive) setSpecials(r.data?.specials || []); }).catch(() => {});
    // Only when the public Shop is switched on and the pack is shown there; otherwise this section is simply not drawn.
    api.get("/public/shop/catalog").then((r) => { if (alive) setPacks(photoPacks(r.data)); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const words = data?.photography_page || {};
  const types = page?.session_types || [];
  // The groups come from the server in page order; an older answer without them falls back to the same list.
  const categories = page?.categories?.length ? page.categories.map((c) => [c.key, c.label]) : PHOTO_CATEGORIES;
  const photos = page?.photos || [];
  const studio = page?.studio || null;
  const move = (step) => setOpen((i) => (i === null ? i : (i + step + photos.length) % photos.length));
  const bookWord = user ? (user.role === "client" ? "Book a session" : "Open Photography Studio") : "Book a photo session";

  return (
    <PublicSiteShell testid="public-photography">
      <section className="relative overflow-hidden sh-theme-login-bg" data-testid="site-photo-hero">
        <div className="absolute inset-0 pointer-events-none opacity-40" style={{ background: "radial-gradient(circle at 12% 20%, var(--sh-orange) 0%, transparent 38%), radial-gradient(circle at 88% 75%, var(--sh-blue) 0%, transparent 40%)" }} />
        <div className="relative max-w-6xl mx-auto px-4 sm:px-6 pt-10 pb-10 sm:pt-14 sm:pb-12 sh-splatter">
          <Eyebrow icon="fa-camera-retro" color="text-shOrange">{PHOTOGRAPHY.eyebrow}</Eyebrow>
          <Title as="h1" className="text-4xl sm:text-5xl lg:text-6xl">{words.headline || "Capture the moments worth keeping."}</Title>
          <ul className="mt-4 flex flex-wrap gap-2">
            {PHOTOGRAPHY.points.map((p) => <li key={p} className="px-3 py-1.5 rounded-full bg-bgPanel border border-bgHover text-[12px] font-black uppercase tracking-wide text-gray-200"><i className="fas fa-camera text-shOrange mr-1.5" />{p}</li>)}
          </ul>
          <p className="text-base sm:text-lg text-gray-300 leading-relaxed mt-5 max-w-2xl">{words.body || PHOTOGRAPHY.body}</p>
          <div className="mt-6 flex flex-col sm:flex-row flex-wrap gap-3">
            <Cta color="orange" to={photoBookHref(user)} icon="fa-camera" testid="site-photo-book">{bookWord}</Cta>
            {types.length > 0 && <Cta color="ghost" href="#photo-sessions" icon="fa-tags" testid="site-photo-see-sessions">See sessions &amp; pricing</Cta>}
            {site?.gallery_url && <Cta color="ghost" href={site.gallery_url} icon="fa-images" testid="site-photo-gallery">View photo galleries</Cta>}
            <Cta color="ghost" onClick={openInquiry} icon="fa-comments" testid="site-photo-ask">Ask questions</Cta>
          </div>
        </div>
      </section>
      <div className="max-w-6xl mx-auto px-4 sm:px-6"><ContactStrip site={site} /></div>

      {photos.length > 0 && (
        <Section testid="site-photo-showcase">
          <Eyebrow icon="fa-star" color="text-shOrange">Recent work</Eyebrow>
          <Title>Every dog has a look. We find it.</Title>
          <div className="mt-8 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
            {photos.map((p, i) => (
              <button key={p.id} type="button" onClick={() => setOpen(i)} data-testid={`site-photo-showcase-${p.id}`} aria-label={p.title ? `View ${p.title}` : "View photo"}
                      className="relative aspect-square rounded-xl overflow-hidden border border-bgHover hover:border-shOrange transition group bg-bgPanel">
                <img src={showcaseUrl(p)} alt={p.title || "A Sit Happens dog portrait"} loading="lazy" className="w-full h-full object-cover group-hover:scale-[1.03] transition duration-300" />
              </button>
            ))}
          </div>
        </Section>
      )}

      <Section id="photo-sessions" tone="panel" testid="site-photo-packages">
        <Eyebrow icon="fa-tags">Sessions &amp; pricing</Eyebrow>
        <Title>Professional dog photography in {site?.city || "Warren"}, {site?.state || "Ohio"}.</Title>
        {page && types.length === 0 ? (
          <p className="text-[15px] text-gray-300 mt-4 max-w-2xl">Session options and pricing are shared when you book. Tell us about your dog and what you&apos;re hoping for, and we&apos;ll recommend a session.</p>
        ) : (
          <>
          {types.length > 0 && (
            <p className="text-[14px] text-gray-300 leading-relaxed mt-4 max-w-3xl" data-testid="site-photo-price-notice">
              <i className="fas fa-circle-info text-shOrange mr-2" />{PHOTO_PRICE_NOTICE} <span className="text-gray-400">{PHOTO_WHO_DOES_WHAT}</span>
            </p>
          )}
          {groupByCategory(types, (s) => s.category, categories).map((group) => (
          <div key={group.key} className="mt-9" data-testid={`site-photo-group-${group.key}`}>
          <h3 className="text-[13px] font-black uppercase tracking-[0.3em] text-shOrange mb-4"><i className="fas fa-camera-retro mr-2" />{group.label}</h3>
          <div className={sessionGrid(group.items.length)}>
            {group.items.map((s) => {
              const cover = coverUrl(s);
              return (
                <article key={s.id} className={`sh-site-card flex flex-col ${SESSION_CARD}`} style={{ "--card-accent": "var(--sh-orange)" }} data-testid={`site-photo-service-${s.id}`}>
                  {cover && <CoverPicture src={cover} focus={s.cover_focus} loading="lazy" className="w-full aspect-[3/2] object-cover rounded-lg mb-3" data-testid={`site-photo-service-cover-${s.id}`} />}
                  {s.kind_label && <p className="text-[10px] font-black uppercase tracking-[0.25em] text-shOrange mb-1"><i className="fas fa-camera mr-1.5" />{s.kind_label}</p>}
                  <h4 className="text-[19px] font-black uppercase italic tracking-tight text-white leading-tight">{s.name}</h4>
                  {s.description && <p className="text-[14px] text-gray-300 leading-relaxed mt-2">{s.description}</p>}
                  {s.eligibility_note && <p className="text-[13px] font-bold text-shOrange mt-2" data-testid={`site-photo-service-eligibility-${s.id}`}><i className="fas fa-graduation-cap mr-1.5" />{s.eligibility_note}</p>}
                  <p className="mt-3 text-[20px] font-black text-white" data-testid={`site-photo-service-price-${s.id}`}>{s.session_fee ? feeSummary(s) : money(s.base_price)}</p>
                  <ul className="mt-2 space-y-1">
                    {sessionFacts(s, studio).map((f) => <li key={f.text} className="text-[13px] text-gray-200"><i className={`fas ${f.icon} text-shOrange w-5 mr-1`} />{f.text}</li>)}
                  </ul>
                  {s.session_fee?.notice && <p className="text-[12px] text-gray-400 leading-relaxed mt-3" data-testid={`site-photo-service-notice-${s.id}`}>{s.session_fee.notice}</p>}
                  <div className="mt-auto pt-4">
                    <Cta color="orange" small to={photoBookHref(user, s.id)} icon="fa-calendar-plus" testid={`site-photo-service-book-${s.id}`} className="w-full min-h-[44px]">Book this session</Cta>
                  </div>
                </article>
              );
            })}
          </div>
          </div>
          ))}
          </>
        )}
      </Section>

      {packs.length > 0 && (
        <Section testid="site-photo-collections">
          <Eyebrow icon="fa-layer-group" color="text-shOrange">Photography Collections</Eyebrow>
          <Title>More sessions, one price.</Title>
          <div className={`mt-8 ${sessionGrid(packs.length)}`}>
            {packs.map((pack) => {
              const words = packWords(pack, types);
              return (
                <article key={pack.id} className={`sh-site-card flex flex-col ${SESSION_CARD}`} style={{ "--card-accent": "var(--sh-orange)" }} data-testid={`site-photo-pack-${pack.id}`}>
                  <h3 className="text-[19px] font-black uppercase italic tracking-tight text-white leading-tight">{pack.name}</h3>
                  {pack.description && <p className="text-[14px] text-gray-300 leading-relaxed mt-2 whitespace-pre-wrap">{pack.description.replace(/<[^>]+>/g, " ")}</p>}
                  {(words.price || words.sessions) && <p className="mt-3 text-[20px] font-black text-white" data-testid={`site-photo-pack-price-${pack.id}`}>{[words.price, words.sessions].filter(Boolean).join(" · ")}</p>}
                  {words.saves && <p className="text-[13px] text-gray-200 mt-1" data-testid={`site-photo-pack-saves-${pack.id}`}>{words.regular} · <span className="font-black text-shOrange">{words.saves}</span></p>}
                  {words.usedOn.length > 0 && <p className="text-[13px] text-gray-300 mt-1">Each credit pays for: {words.usedOn.join(", ")}.</p>}
                  <p className="text-[12px] text-gray-400 mt-2">Extra pets pay their fee. A credit comes back if you cancel a session.</p>
                  <div className="mt-auto pt-4">
                    <Cta color="orange" small to={`/shop/item/credit_pack/${encodeURIComponent(pack.id)}`} icon="fa-cart-plus" testid={`site-photo-pack-buy-${pack.id}`} className="w-full min-h-[44px]">View &amp; buy</Cta>
                  </div>
                </article>
              );
            })}
          </div>
        </Section>
      )}

      {specials.length > 0 && (
        <Section testid="site-photo-specials">
          <Eyebrow icon="fa-gift" color="text-shGreen">Seasonal Events</Eyebrow>
          <Title>Limited dates. Book your spot.</Title>
          <div className="mt-8 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {specials.map((sp) => {
              const hero = specialHeroUrl(sp);
              return (
                <article key={sp.slug} className="sh-site-card sh-site-card--glow flex flex-col" style={{ "--card-accent": "var(--sh-green)" }} data-testid={`site-photo-special-${sp.slug}`}>
                  {hero && <img src={hero} alt="" loading="lazy" className="w-full aspect-[3/2] object-cover rounded-lg mb-3" />}
                  <h3 className="text-[19px] font-black uppercase italic tracking-tight text-white leading-tight">{sp.name}</h3>
                  {sp.headline && <p className="text-[14px] text-gray-300 leading-relaxed mt-2">{sp.headline}</p>}
                  <p className="text-[13px] text-gray-200 mt-3"><i className="fas fa-calendar-day text-shGreen w-5 mr-1" />{specialDates(sp)}</p>
                  {sp.location_name && <p className="text-[13px] text-gray-200 mt-1"><i className="fas fa-location-dot text-shGreen w-5 mr-1" />{sp.location_name}</p>}
                  <div className="mt-auto pt-4">
                    <Cta color="green" small to={`/photo-specials/${sp.slug}`} icon="fa-arrow-right" testid={`site-photo-special-open-${sp.slug}`} className="w-full min-h-[44px]">{sp.booking_open ? "Pick your time" : "See the details"}</Cta>
                  </div>
                </article>
              );
            })}
          </div>
        </Section>
      )}

      <Section tone={specials.length > 0 ? "panel" : "base"} testid="site-photo-how">
        <Eyebrow icon="fa-route" color="text-shBlue">How it works</Eyebrow>
        <Title>From booking to prints on your wall.</Title>
        <ol className="mt-8 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {STEPS.map((s, i) => (
            <li key={s.title} className="sh-site-card" style={{ "--card-accent": "var(--sh-blue)" }}>
              <div className="flex items-center gap-3 mb-2">
                <span className="w-9 h-9 rounded-full bg-shBlue text-white grid place-items-center text-[14px] font-black shrink-0">{i + 1}</span>
                <i className={`fas ${s.icon} text-shBlue text-xl`} />
              </div>
              <h3 className="text-[16px] font-black uppercase italic tracking-tight text-white">{s.title}</h3>
              <p className="text-[14px] text-gray-300 leading-relaxed mt-1.5">{s.body}</p>
            </li>
          ))}
        </ol>
      </Section>

      <Section tone={specials.length > 0 ? "base" : "panel"} testid="site-photo-faq-section">
        <Eyebrow icon="fa-circle-question">Good to know</Eyebrow>
        <Title>Questions people ask.</Title>
        <div className="mt-8"><FaqList items={photoFaqItems(studio, "public")} testid="site-photo-faq" /></div>
        <div className="mt-8 flex flex-col sm:flex-row flex-wrap gap-3">
          <Cta color="orange" to={photoBookHref(user)} icon="fa-camera" testid="site-photo-book-bottom">{bookWord}</Cta>
          <Cta color="ghost" onClick={openInquiry} icon="fa-comments" testid="site-photo-ask-bottom">Ask questions</Cta>
        </div>
      </Section>

      <Section tone="dark"><FinalCta site={site} onMeetGreet={openMeetGreet} onInquiry={openInquiry} meetGreetEnabled={data?.meet_greet_enabled !== false} testid="site-photo-final" /></Section>
      {open !== null && photos[open] && <Lightbox photos={photos} index={open} onClose={() => setOpen(null)} onMove={move} />}
      {modals}
    </PublicSiteShell>
  );
}
