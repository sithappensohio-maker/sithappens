import { useEffect, useState } from "react";
import { toast } from "sonner";
import { api } from "../../lib/api";
import { shortDate } from "../../lib/bookingBlocks";
import { dayMaybeYearsBack } from "../../lib/photoStudio";
import SectionCard from "../premium/SectionCard";
import StatusBadge from "../premium/StatusBadge";

/**
 * "My Photo Galleries": the signed-in client's own published galleries.
 *
 * The list comes from one place (GET /portal/photography/galleries), which
 * only ever answers with this client's galleries. Each card opens the
 * gallery on its gallery site (ShootProof; an older one on Pixieset) in a new tab: viewing, favourites, downloads and
 * buying all happen there, not in this app. A gallery past its closing date
 * keeps its card but the server no longer sends its link.
 *
 * Shows nothing at all when the client has no galleries yet.
 */
export function petsInWords(names = []) {
  const list = names.filter(Boolean);
  if (list.length < 2) return list[0] || "";
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

function GalleryCard({ gallery }) {
  const closed = gallery.status === "expired" || !gallery.url;
  const about = [gallery.session_name, petsInWords(gallery.pets), gallery.session_date ? dayMaybeYearsBack(gallery.session_date) : ""].filter(Boolean).join(" · ");
  const copyPin = async () => {
    try { await navigator.clipboard.writeText(gallery.gallery_pin); toast.success("PIN copied."); }
    catch { toast.error("We couldn't copy it. Type the PIN shown here."); }
  };
  return (
    <SectionCard accent={closed ? "orange" : "lime"} intensity="standard" className="flex flex-col" data-testid={`my-gallery-${gallery.id}`}>
      <div className="relative w-full aspect-[3/2] rounded-lg overflow-hidden border border-shBorder mb-3" style={{ background: "var(--sh-card-base)" }}>
        {gallery.cover_image
          ? <img src={gallery.cover_image} alt="" className="w-full h-full object-cover" />
          : <div className="w-full h-full grid place-items-center text-shTextMuted"><i className="fas fa-camera-retro text-3xl" /></div>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-shText font-black text-[17px] tracking-tight break-words">{gallery.title}</p>
        <StatusBadge tone={closed ? "error" : "success"} data-testid="my-gallery-status">{closed ? "Closed" : "Ready to view"}</StatusBadge>
      </div>
      {about && <p className="text-[14px] text-shTextMuted mt-1">{about}</p>}
      {gallery.expires_on && (
        <p className="text-[14px] text-shText mt-1" data-testid="my-gallery-expiry">
          {closed ? `This gallery closed on ${shortDate(gallery.expires_on)}.` : <>Open until <span className="font-black">{shortDate(gallery.expires_on)}</span></>}
        </p>
      )}
      <div className="flex-1" />
      {closed ? (
        <p className="text-[14px] text-shTextMuted mt-3">Message us if you&apos;d like it opened again.</p>
      ) : (
        <>
          {gallery.gallery_pin && (
            <p className="text-[14px] text-shText mt-3 flex flex-wrap items-center gap-2" data-testid="my-gallery-pin">
              Gallery PIN: <span className="font-black tracking-widest select-all">{gallery.gallery_pin}</span>
              <button type="button" onClick={copyPin} className="text-[13px] underline text-shTextMuted min-h-[44px] px-1">Copy</button>
            </p>
          )}
          <a href={gallery.url} target="_blank" rel="noopener noreferrer" data-testid="my-gallery-open"
             className="mt-3 inline-flex items-center justify-center gap-2 w-full min-h-[48px] px-4 rounded-md bg-shOrange text-black text-[15px] font-black hover:brightness-110">
            <i className="fas fa-arrow-up-right-from-square" /> View Gallery &amp; Shop
          </a>
          <p className="text-[12px] text-shTextMuted mt-2">Opens {gallery.provider_label || "your gallery"} in a new tab. Pick favourites and order digital images and prints there.</p>
        </>
      )}
    </SectionCard>
  );
}

export default function MyPhotoGalleries() {
  const [galleries, setGalleries] = useState(null);   // null = loading
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let off = false;
    api.get("/portal/photography/galleries")
      .then(({ data }) => { if (!off) setGalleries(data?.galleries || []); })
      .catch(() => { if (!off) { setGalleries([]); setFailed(true); } });
    return () => { off = true; };
  }, []);

  if (failed) {
    return (
      <SectionCard accent="orange" intensity="subtle" data-testid="my-galleries-error">
        <p className="text-[14px] text-shText"><i className="fas fa-circle-exclamation text-shOrange mr-2" />We couldn&apos;t load your photo galleries just now. Refresh the page to try again.</p>
      </SectionCard>
    );
  }
  if (!galleries || galleries.length === 0) return null;
  return (
    <div data-testid="my-photo-galleries">
      <p className="text-[12px] font-bold uppercase tracking-[0.3em] text-shAccent mb-3"><i className="fas fa-images mr-1.5" />My Photo Galleries</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {galleries.map((g) => <GalleryCard key={g.id} gallery={g} />)}
      </div>
    </div>
  );
}
