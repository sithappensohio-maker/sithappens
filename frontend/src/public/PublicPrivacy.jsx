import PublicSiteShell from "./PublicSiteShell";
import { Eyebrow, Title } from "./PublicBits";
import { usePublicSite } from "./publicSite";
import { BUSINESS, PRIVACY_INTRO, PRIVACY_SECTIONS, UPDATED } from "./privacyContent";

/**
 * /privacy — the Privacy Policy, for anyone, signed in or not.
 *
 * The words live in privacyContent.js. The contact details at the bottom
 * are the business's own, from the same public site settings the footer
 * uses, so they are never typed in twice (or left stale here).
 *
 * A reading page, not a marketing one: one narrow column, body text at a
 * comfortable size, real headings and lists so a screen reader and a phone
 * both get a document.
 */
export default function PublicPrivacy() {
  const { site } = usePublicSite();
  const phone = site?.phone;
  const tel = phone ? phone.replace(/[^\d+]/g, "") : "";
  const address = site?.address_line ? `${site.address_line}, ${site.city}, ${site.state} ${site.zip}` : "";

  return (
    <PublicSiteShell testid="public-privacy">
      <article className="max-w-3xl mx-auto px-4 sm:px-6 py-10 sm:py-14">
        <Eyebrow icon="fa-shield-halved">Your information</Eyebrow>
        <Title as="h1" className="text-4xl sm:text-5xl">Privacy Policy</Title>
        <p className="text-[14px] text-gray-400 mt-3" data-testid="privacy-updated">Last updated {UPDATED}</p>

        <div className="mt-6 space-y-4">
          {PRIVACY_INTRO.map((p, i) => (
            <p key={i} className="text-[16px] sm:text-[17px] text-gray-200 leading-relaxed">{p}</p>
          ))}
        </div>

        {PRIVACY_SECTIONS.map((s) => (
          <section key={s.key} className="mt-10" aria-labelledby={`privacy-${s.key}`} data-testid={`privacy-section-${s.key}`}>
            <h2 id={`privacy-${s.key}`} className="text-[22px] sm:text-[24px] font-black text-white">{s.title}</h2>
            {s.intro && <p className="text-[16px] text-gray-200 leading-relaxed mt-3">{s.intro}</p>}
            {s.points && (
              <ul className="mt-3 space-y-2.5 list-disc pl-5 marker:text-shGreen">
                {s.points.map((point, i) => (
                  <li key={i} className="text-[16px] text-gray-200 leading-relaxed">
                    {typeof point === "string" ? point : <><strong className="text-white">{point.lead}</strong> {point.text}</>}
                  </li>
                ))}
              </ul>
            )}
            {s.outro && <p className="text-[16px] text-gray-200 leading-relaxed mt-3">{s.outro}</p>}
          </section>
        ))}

        <section className="mt-10" aria-labelledby="privacy-contact" data-testid="privacy-section-contact">
          <h2 id="privacy-contact" className="text-[22px] sm:text-[24px] font-black text-white">Contact us</h2>
          <p className="text-[16px] text-gray-200 leading-relaxed mt-3">
            Questions about this policy, or want to see, correct or delete your information? Get in touch with {BUSINESS}:
          </p>
          <ul className="mt-3 space-y-2 text-[16px] text-gray-200" data-testid="privacy-contact-details">
            {site?.email && (
              <li><i className="fas fa-envelope text-shGreen mr-2 w-5" />
                <a href={`mailto:${site.email}`} className="underline hover:text-white" data-testid="privacy-contact-email">{site.email}</a></li>
            )}
            {phone && (
              <li><i className="fas fa-phone text-shGreen mr-2 w-5" />
                <a href={`tel:${tel}`} className="underline hover:text-white" data-testid="privacy-contact-phone">{phone}</a></li>
            )}
            {address && <li><i className="fas fa-location-dot text-shGreen mr-2 w-5" />{address}</li>}
            {!site?.email && !phone && !address && <li>Use the Contact page on this site.</li>}
          </ul>
        </section>
      </article>
    </PublicSiteShell>
  );
}
