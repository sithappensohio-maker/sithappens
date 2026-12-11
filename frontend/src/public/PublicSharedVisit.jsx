import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { api, API_BASE } from "../lib/api";
import PublicSiteShell from "./PublicSiteShell";
import { Eyebrow, Title, Section, Cta } from "./PublicBits";
import { useDocumentMeta } from "../lib/useDocumentMeta";

/**
 * /share/visit/:token — a visit's photos, shared by the dog's owner.
 *
 * Shows only what the server lets out (backend domains/growth/share.py): the
 * dog's name, the day, the photos and mood tags. The buttons carry the
 * owner's referral code, so a friend who books from here earns them their
 * referral reward, and lands with the "a friend sent you" welcome.
 */
export function shareCtas(refCode) {
  const ref = refCode ? `ref=${encodeURIComponent(refCode)}` : "";
  return {
    book: ref ? `/?${ref}` : "/",
    meetGreet: ref ? `/?${ref}&meet_greet=1` : "/?meet_greet=1",
  };
}

function fmtDay(iso) {
  if (!iso) return "";
  const d = new Date(`${iso}T12:00:00`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
}

export default function PublicSharedVisit() {
  const { token } = useParams();
  const [v, setV] = useState(undefined);
  useEffect(() => {
    let alive = true;
    api.get(`/public/share/visit/${encodeURIComponent(token)}`)
      .then((r) => { if (alive) setV(r.data); })
      .catch(() => { if (alive) setV(null); });
    return () => { alive = false; };
  }, [token]);

  const dog = v?.dog_name || "Our pup";
  useDocumentMeta({
    title: v ? `${dog}'s ${String(v.service || "visit").toLowerCase()} day at ${v.business_name}` : "",
    description: v ? `Photos from ${dog}'s day at ${v.business_name}.` : "",
    noindex: true, enabled: Boolean(v),
  });

  const base = API_BASE.replace(/\/api$/, "");   // photo_urls already start with /api
  const ctas = shareCtas(v?.ref_code);

  return (
    <PublicSiteShell testid="public-shared-visit">
      <Section testid="shared-visit">
        {v === undefined && <p className="text-gray-400">Loading…</p>}
        {v === null && (
          <div data-testid="shared-visit-gone">
            <Title as="h1">This link isn't shared any more.</Title>
            <p className="text-gray-300 mt-3">The owner may have stopped sharing it.</p>
            <div className="mt-6"><Cta color="green" to="/" icon="fa-paw">Visit our website</Cta></div>
          </div>
        )}
        {v && (
          <>
            <Eyebrow icon="fa-camera" color="text-shGreen">{v.service} · {fmtDay(v.date)}</Eyebrow>
            <Title as="h1" className="text-4xl sm:text-5xl">{dog}'s day at {v.business_name}</Title>
            {v.mood_tags?.length > 0 && (
              <div className="flex flex-wrap gap-2 mt-4" data-testid="shared-visit-moods">
                {v.mood_tags.map((m) => <span key={m} className="text-[13px] font-black uppercase tracking-widest px-3 py-1 rounded-full bg-shGreen/15 text-shGreen border border-shGreen/30">{m}</span>)}
              </div>
            )}
            {v.photo_urls?.length > 0 && (
              <div className="mt-6 grid grid-cols-2 sm:grid-cols-3 gap-3" data-testid="shared-visit-photos">
                {v.photo_urls.map((u, i) => (
                  <img key={u} src={`${base}${u}`} alt={`${dog}, photo ${i + 1}`} loading="lazy"
                       className="w-full aspect-square object-cover rounded-lg border border-bgHover" />
                ))}
              </div>
            )}
            <div className="sh-site-band mt-10">
              <p className="text-xl font-black text-white">Want days like this for your dog?</p>
              <p className="text-[14px] text-gray-300 mt-1">Daycare, boarding and training. It starts with a free Meet &amp; Greet.</p>
              <div className="mt-4 flex flex-col sm:flex-row gap-3">
                <Cta color="green" href={ctas.meetGreet} icon="fa-paw" testid="shared-visit-meet-greet">Book a free Meet &amp; Greet</Cta>
                <Cta color="ghost" href={ctas.book} icon="fa-house" testid="shared-visit-home">See what we do</Cta>
              </div>
            </div>
          </>
        )}
      </Section>
    </PublicSiteShell>
  );
}
