import { Link } from "react-router-dom";
import PublicSiteShell from "./PublicSiteShell";
import { Eyebrow, Title, Section, Cta, usePublicDoors, ContactStrip, FinalCta } from "./PublicBits";
import { usePublicSite, usePublicPageMeta, hoursRows } from "./publicSite";
import { ABOUT, PILLARS } from "./publicContent";

/* The smaller public pages: About and Contact (Pet Photography has its own file, PublicPhotography.jsx). Each is a thin
 * page over the same shell, the same business facts, and the same doors. */

export function PublicAbout() {
  const { site, data } = usePublicSite();
  usePublicPageMeta("/about", data);
  const { openMeetGreet, openInquiry, modals } = usePublicDoors();
  const meetGreetEnabled = data?.meet_greet_enabled !== false;
  return (
    <PublicSiteShell testid="public-about">
      <section className="relative overflow-hidden sh-theme-login-bg" data-testid="site-about-hero">
        <div className="absolute inset-0 pointer-events-none opacity-40" style={{ background: "radial-gradient(circle at 12% 20%, var(--sh-green) 0%, transparent 38%), radial-gradient(circle at 88% 75%, var(--sh-blue) 0%, transparent 40%)" }} />
        <div className="relative max-w-6xl mx-auto px-4 sm:px-6 pt-10 pb-10 sm:pt-14 sm:pb-12 sh-splatter">
          <div className="grid grid-cols-1 lg:grid-cols-[1.2fr_.8fr] gap-8 items-center">
            <div>
              <Eyebrow icon="fa-paw">About Sit Happens</Eyebrow>
              <Title as="h1" className="text-4xl sm:text-5xl lg:text-6xl">{ABOUT.headline}</Title>
              <p className="text-base sm:text-lg text-gray-300 leading-relaxed mt-4 max-w-2xl">{ABOUT.body}</p>
              <p className="mt-5 sh-display text-xl sm:text-2xl text-shGreen">“{ABOUT.quote}”</p>
              <div className="mt-6 flex flex-col sm:flex-row flex-wrap gap-3">
                <Cta color="green" onClick={meetGreetEnabled ? openMeetGreet : openInquiry} icon="fa-paw" testid="site-about-book">Book a free Meet &amp; Greet</Cta>
                <Cta color="ghost" to="/training" icon="fa-graduation-cap" testid="site-about-training">See training programs</Cta>
              </div>
            </div>
            <div className="hidden lg:flex justify-center" aria-hidden="true">
              <img src="/logo.png" alt="" className="w-[280px] drop-shadow-[0_18px_40px_rgba(0,0,0,0.7)]" />
            </div>
          </div>
        </div>
      </section>
      <div className="max-w-6xl mx-auto px-4 sm:px-6"><ContactStrip site={site} /></div>
      <Section tone="panel" testid="site-about-pillars">
        <Eyebrow icon="fa-heart" color="text-shOrange">How we work</Eyebrow>
        <Title>Built around the dog. And the human.</Title>
        <div className="mt-8 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {PILLARS.map((w, i) => (
            <div key={i} className="sh-site-card">
              <div className="w-11 h-11 rounded-lg flex items-center justify-center mb-3" style={{ backgroundColor: `color-mix(in srgb, ${w.color} 13%, transparent)`, color: w.color }}><i className={`fas ${w.icon} text-xl`} /></div>
              <h3 className="text-[15px] font-black uppercase italic tracking-tight text-white">{w.title}</h3>
              <p className="text-[14px] text-gray-300 leading-relaxed mt-1.5">{w.body}</p>
            </div>
          ))}
        </div>
      </Section>
      <Section testid="site-about-where">
        <Eyebrow icon="fa-location-dot" color="text-shBlue">Where we are</Eyebrow>
        <Title>{site?.city ? `${site.city}, ${site.state}.` : "Warren, Ohio."} {site?.service_area ? `Serving ${site.service_area}.` : ""}</Title>
        <div className="mt-6 grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="sh-site-card">
            <p className="sh-site-footer__title">Visit</p>
            {site?.address_line && <p className="text-[15px] text-white">{site.address_line}<br />{site.city}, {site.state} {site.zip}</p>}
            {site?.map_url && <a href={site.map_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center min-h-[44px] py-2 mt-3 text-[12px] font-black uppercase tracking-widest text-shGreen hover:text-white" data-testid="site-about-directions">Get directions <i className="fas fa-arrow-up-right-from-square ml-1" /></a>}
          </div>
          <div className="sh-site-card">
            <p className="sh-site-footer__title">Hours</p>
            {hoursRows(data?.business_hours).map((r) => <p key={r.days} className="text-[14px] text-gray-200"><span className="inline-block w-20 text-gray-500">{r.days}</span>{r.hours}</p>)}
            {hoursRows(data?.business_hours).length === 0 && <p className="text-[14px] text-gray-400">Call or message us for current hours.</p>}
          </div>
        </div>
      </Section>
      <Section tone="dark"><FinalCta site={site} onMeetGreet={openMeetGreet} onInquiry={openInquiry} meetGreetEnabled={meetGreetEnabled} testid="site-about-final" /></Section>
      {modals}
    </PublicSiteShell>
  );
}

export function PublicContact() {
  const { site, data } = usePublicSite();
  usePublicPageMeta("/contact", data);
  const { openMeetGreet, openInquiry, modals } = usePublicDoors();
  const meetGreetEnabled = data?.meet_greet_enabled !== false;
  const rows = hoursRows(data?.business_hours);
  const tel = (site?.phone || "").replace(/[^\d+]/g, "");
  return (
    <PublicSiteShell testid="public-contact">
      <section className="relative overflow-hidden sh-theme-login-bg" data-testid="site-contact-hero">
        <div className="absolute inset-0 pointer-events-none opacity-40" style={{ background: "radial-gradient(circle at 12% 20%, var(--sh-blue) 0%, transparent 38%), radial-gradient(circle at 88% 75%, var(--sh-green) 0%, transparent 40%)" }} />
        <div className="relative max-w-6xl mx-auto px-4 sm:px-6 pt-10 pb-10 sm:pt-14 sm:pb-12 sh-splatter">
          <Eyebrow icon="fa-comments">Contact</Eyebrow>
          <Title as="h1" className="text-4xl sm:text-5xl lg:text-6xl">Have questions or ready to get started?</Title>
          <p className="text-base sm:text-lg text-gray-300 leading-relaxed mt-4 max-w-2xl">Send us a message and we'll get back to you within one business day. Or skip the form and call, we answer the phone.</p>
          <div className="mt-6 flex flex-col sm:flex-row flex-wrap gap-3">
            <Cta color="green" onClick={openInquiry} icon="fa-pen-to-square" testid="site-contact-inquiry">Tell us about your dog</Cta>
            <Cta color="orange" onClick={meetGreetEnabled ? openMeetGreet : openInquiry} icon="fa-paw" testid="site-contact-meet-greet">Book a free Meet &amp; Greet</Cta>
            {tel && <Cta color="ghost" href={`tel:${tel}`} icon="fa-phone" testid="site-contact-call">Call {site.phone}</Cta>}
          </div>
        </div>
      </section>
      <Section tone="panel" testid="site-contact-cards">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="sh-site-card" style={{ "--card-accent": "var(--sh-green)" }}>
            <p className="sh-site-footer__title">Call or text</p>
            {site?.phone ? <a href={`tel:${tel}`} className="text-[20px] font-black text-white hover:text-shGreen" data-testid="site-contact-phone">{site.phone}</a> : <p className="text-gray-400">—</p>}
          </div>
          <div className="sh-site-card" style={{ "--card-accent": "var(--sh-blue)" }}>
            <p className="sh-site-footer__title">Email</p>
            {site?.email ? <a href={`mailto:${site.email}`} className="text-[17px] font-black text-white hover:text-shBlue break-all" data-testid="site-contact-email">{site.email}</a> : <p className="text-gray-400">—</p>}
          </div>
          <div className="sh-site-card" style={{ "--card-accent": "var(--sh-orange)" }}>
            <p className="sh-site-footer__title">Visit</p>
            {site?.address_line && <p className="text-[15px] text-white" data-testid="site-contact-address">{site.address_line}<br />{site.city}, {site.state} {site.zip}</p>}
            {site?.map_url && <a href={site.map_url} target="_blank" rel="noopener noreferrer" className="inline-block mt-2 text-[12px] font-black uppercase tracking-widest text-shOrange hover:text-white" data-testid="site-contact-directions">Get directions <i className="fas fa-arrow-up-right-from-square ml-1" /></a>}
          </div>
        </div>
        <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="sh-site-card" data-testid="site-contact-hours-card">
            <p className="sh-site-footer__title">Hours</p>
            {rows.map((r) => <p key={r.days} className="text-[14px] text-gray-200"><span className="inline-block w-20 text-gray-500">{r.days}</span>{r.hours}</p>)}
            {rows.length === 0 && <p className="text-[14px] text-gray-400">Call or message us for current hours.</p>}
            {site?.service_area && <p className="text-[12px] text-gray-500 mt-3"><i className="fas fa-map text-shBlue mr-1.5" />Serving {site.service_area}.</p>}
          </div>
          <div className="sh-site-card">
            <p className="sh-site-footer__title">Already a client?</p>
            <p className="text-[14px] text-gray-300 leading-relaxed">Book, message us, and see report cards from your portal.</p>
            <Link to="/login" className="inline-flex items-center min-h-[44px] py-2 mt-3 text-[12px] font-black uppercase tracking-widest text-shGreen hover:text-white" data-testid="site-contact-login">Sign in / Create account <i className="fas fa-arrow-right ml-1" /></Link>
          </div>
        </div>
      </Section>
      <Section tone="dark"><FinalCta site={site} onMeetGreet={openMeetGreet} onInquiry={openInquiry} meetGreetEnabled={meetGreetEnabled} testid="site-contact-final" /></Section>
      {modals}
    </PublicSiteShell>
  );
}
