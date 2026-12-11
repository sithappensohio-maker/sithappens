import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import PublicSiteShell from "./PublicSiteShell";
import { Eyebrow, Title, Section, Cta, usePublicDoors, ContactStrip, FinalCta } from "./PublicBits";
import { usePublicSite, usePublicPageMeta, bookingHref, hoursRows, money } from "./publicSite";

/**
 * One page per service — /daycare, /boarding, /grooming.
 *
 * These exist for Google. Someone searching "dog daycare Warren OH" lands
 * on a page about daycare in Warren, not on a homepage section. The words
 * and prices are the same ones the homepage shows (the owner's own service
 * description, the live services list); the tab title and description come
 * from the server's page table so a crawler and a browser read the same thing.
 */
export const SERVICE_PAGES = {
  daycare: {
    eyebrow: "Dog daycare", icon: "fa-sun", color: "text-shGreen", accent: "var(--sh-green)",
    headline: (loc) => `Dog daycare${loc ? ` in ${loc}` : ""}.`,
    fallback: "Perfect for socialization, exercise, and burning off extra energy.",
    unit: "", hoursKey: "daycare_hours",
    points: ["Supervised group play", "Rest time built into the day", "Report cards and photos in your portal"],
    other: { to: "/boarding", label: "Overnight boarding" },
  },
  boarding: {
    eyebrow: "Overnight boarding", icon: "fa-moon", color: "text-shOrange", accent: "var(--sh-orange)",
    headline: (loc) => `Dog boarding${loc ? ` in ${loc}` : ""}.`,
    fallback: "A safe, comfortable home away from home. All boarding includes supervised daycare play.",
    unit: " / night", hoursKey: null,
    points: ["Supervised daycare play included", "A clean, climate-controlled facility", "Report cards and photos while you're away"],
    other: { to: "/daycare", label: "Dog daycare" },
  },
  grooming: {
    eyebrow: "Grooming", icon: "fa-scissors", color: "text-shSecondary", accent: "var(--sh-blue)",
    headline: (loc) => `Dog grooming${loc ? ` in ${loc}` : ""}.`,
    fallback: "Straightforward grooming you can book alongside a daycare or boarding stay, or on its own.",
    unit: "", hoursKey: null,
    points: ["Book on its own or with a stay", "We confirm the time with you"],
    other: { to: "/daycare", label: "Dog daycare" },
  },
};

export function servicesOfType(services, kind) {
  return (services || []).filter((s) => s.service_type === kind);
}

export default function PublicServicePage({ kind }) {
  const cfg = SERVICE_PAGES[kind];
  const { user } = useAuth();
  const { site, data } = usePublicSite();
  usePublicPageMeta(`/${kind}`, data);
  const { openMeetGreet, openInquiry, modals } = usePublicDoors();
  const [services, setServices] = useState(null);
  useEffect(() => {
    let alive = true;
    api.get("/public/services")
      .then((r) => { if (alive) setServices(Array.isArray(r.data) ? r.data : []); })
      .catch(() => { if (alive) setServices([]); });
    return () => { alive = false; };
  }, []);

  const meetGreetEnabled = data?.meet_greet_enabled !== false;
  const bookFree = meetGreetEnabled ? openMeetGreet : openInquiry;
  const list = servicesOfType(services, kind);
  const loc = site?.city ? `${site.city}, ${site.state || ""}`.replace(/,\s*$/, "") : "";
  const description = data?.service_descriptions?.[kind] || cfg.fallback;
  const stayLines = kind === "grooming" ? [] : (data?.stay?.[kind]?.lines || []);
  const hours = cfg.hoursKey ? hoursRows(data?.[cfg.hoursKey] || data?.business_hours) : [];
  const groomingOff = kind === "grooming" && services !== null
    && (data?.feature_visibility?.grooming === false || list.length === 0);

  return (
    <PublicSiteShell testid={`public-${kind}`}>
      <section className="relative overflow-hidden sh-theme-login-bg" data-testid={`site-${kind}-hero`}>
        <div className="absolute inset-0 pointer-events-none opacity-40" style={{ background: `radial-gradient(circle at 12% 20%, ${cfg.accent} 0%, transparent 40%)` }} />
        <div className="relative max-w-6xl mx-auto px-4 sm:px-6 pt-10 pb-10 sm:pt-14 sm:pb-12 sh-splatter">
          <Eyebrow icon={cfg.icon} color={cfg.color}>{cfg.eyebrow}</Eyebrow>
          <Title as="h1" className="text-4xl sm:text-5xl lg:text-6xl">{cfg.headline(loc)}</Title>
          <p className="text-base sm:text-lg text-gray-300 leading-relaxed mt-4 max-w-2xl" data-testid={`site-${kind}-description`}>{description}</p>
          {site?.service_area && <p className="text-[13px] text-gray-400 mt-2">Serving {site.service_area}.</p>}
          {!groomingOff && (
            <div className="mt-6 flex flex-col sm:flex-row flex-wrap gap-3">
              <Cta color="green" to={bookingHref(user)} icon="fa-calendar-check" testid={`site-${kind}-book`}>{user ? "Book from my portal" : "Book now"}</Cta>
              <Cta color="ghost" onClick={bookFree} icon="fa-paw" testid={`site-${kind}-meet-greet`}>{meetGreetEnabled ? "Book a free Meet & Greet" : "Ask us a question"}</Cta>
            </div>
          )}
        </div>
      </section>

      <div className="max-w-6xl mx-auto px-4 sm:px-6"><ContactStrip site={site} /></div>

      {groomingOff ? (
        <Section testid="site-grooming-off">
          <p className="text-[15px] text-gray-300">We're not taking grooming bookings online right now. <button type="button" onClick={openInquiry} className="text-shGreen underline">Ask us about it</button> or see <Link to="/daycare" className="text-shGreen underline">daycare</Link>.</p>
        </Section>
      ) : (
        <Section tone="panel" testid={`site-${kind}-pricing`}>
          <div className="grid grid-cols-1 lg:grid-cols-[1.2fr_.8fr] gap-6">
            <div className="sh-site-card" style={{ "--card-accent": cfg.accent }}>
              <h2 className="text-2xl font-black uppercase italic tracking-tight text-white">Pricing</h2>
              <ul className="mt-4 space-y-2 text-[14px]">
                {services === null && <li className="h-10 animate-pulse bg-bgHover/40 rounded" />}
                {services !== null && list.length === 0 && <li className="text-gray-400">Pricing is shared at your free Meet &amp; Greet.</li>}
                {list.map((s) => (
                  <li key={s.id} className="flex items-start justify-between gap-3 border-b border-bgHover/60 pb-2" data-testid={`site-${kind}-price-row`}>
                    <span className="text-gray-200 min-w-0">{s.name}{s.description ? <span className="block text-[12px] text-gray-500">{s.description}</span> : null}</span>
                    {Number(s.base_price) > 0 && <span className="font-black text-white whitespace-nowrap">{money(s.base_price)}<span className="text-[11px] text-gray-500 font-bold">{cfg.unit}</span></span>}
                  </li>
                ))}
                {stayLines.map((l) => <li key={l} className="text-[12px] text-gray-400 pt-1"><i className="fas fa-circle-info mr-1.5" />{l}</li>)}
                {hours.length > 0 && <li className="text-[12px] text-gray-400 pt-1"><i className="fas fa-clock mr-1.5" />Hours: {hours.map((r) => `${r.days} ${r.hours}`).join(" · ")}</li>}
              </ul>
            </div>
            <div className="sh-site-card">
              <h2 className="text-lg font-black uppercase italic tracking-tight text-white">What to expect</h2>
              <ul className="mt-3 space-y-2 text-[14px] text-gray-300">
                {cfg.points.map((p) => <li key={p}><i className={`fas fa-check mr-2 ${cfg.color}`} />{p}</li>)}
              </ul>
              <p className="mt-4 text-[13px] text-gray-400">New here? {meetGreetEnabled ? "Book a free Meet & Greet" : "Tell us about your dog"} so we can get to know them.</p>
              <Link to={cfg.other.to} className="inline-block mt-4 text-[12px] font-black uppercase tracking-widest text-shGreen hover:text-white">{cfg.other.label} <i className="fas fa-arrow-right ml-1" /></Link>
            </div>
          </div>
        </Section>
      )}

      <Section tone="dark"><FinalCta site={site} onMeetGreet={openMeetGreet} onInquiry={openInquiry} meetGreetEnabled={meetGreetEnabled} testid={`site-${kind}-final`} /></Section>
      {modals}
    </PublicSiteShell>
  );
}
