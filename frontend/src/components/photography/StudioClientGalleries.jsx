import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { todayISO } from "../../lib/date";
import PremiumButton from "../premium/PremiumButton";
import StudioGalleries from "./StudioGalleries";

/**
 * Photography Studio → Galleries: a gallery for a customer who has no session
 * in this app. For photos taken before the app, or with no booking here. (A
 * session's own gallery is added on the session's page.)
 *
 * Staff choose the customer by name, say whose photos they are and when they
 * were taken, then either have the app make the gallery in ShootProof (when
 * it is connected) or paste the link of one that already exists. Either way it
 * is a draft: nothing reaches the customer until it is published, with the
 * same buttons as any other gallery (StudioGalleries, below the form).
 */
const FIELD = "w-full bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none min-h-[44px]";
const LABEL = "block text-[13px] font-bold text-shText";
const said = (e, sorry) => formatErr(e?.response?.data?.detail) || sorry;
const newId = () => (window.crypto?.randomUUID ? window.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
const blank = () => ({ pet_names: "", taken_on: "", title: "", expires_on: "", gallery_link: "", gallery_pin: "" });
/** "Bella", "Bella and Arlo", "Bella, Arlo and Pip". */
export const petWords = (names = []) => (names.length <= 1 ? names[0] || "" : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

function AddGallery({ sp, onAdded }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState(null);       // null = not searched; [] = nobody by that name
  const [client, setClient] = useState(null);
  const [form, setForm] = useState(blank);
  const [paste, setPaste] = useState(false);
  const [busy, setBusy] = useState("");
  const going = useRef(false);                    // a second press while the first is still going does nothing
  const press = useRef(newId());                  // this form's mark: the same press arriving twice makes one gallery
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  // Search as they type, a moment after they stop. An answer to an older search is dropped.
  useEffect(() => {
    const words = q.trim();
    if (client || words.length < 2) { setFound(null); return undefined; }
    let live = true;
    const timer = setTimeout(() => {
      api.get("/admin/photography/client-search", { params: { q: words } })
        .then(({ data }) => { if (live) setFound(data?.clients || []); })
        .catch(() => { if (live) setFound([]); });
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [q, client]);

  const choose = (c) => { setClient(c); setForm((f) => ({ ...f, pet_names: f.pet_names || petWords(c.pets) })); setFound(null); setQ(""); };
  const startOver = () => { setClient(null); setForm(blank()); setPaste(false); press.current = newId(); };

  const send = async (what, call, done) => {
    if (going.current) return;
    going.current = true;
    setBusy(what);
    try {
      const { data } = await call();
      toast.success(typeof done === "function" ? done(data) : done);
      startOver();
      await onAdded();
    } catch (e) { toast.error(said(e, "That didn't save. Please try again.")); }
    going.current = false;
    setBusy("");
  };
  const shared = () => ({ client_id: client.id, pet_names: form.pet_names.trim(), taken_on: form.taken_on || null,
    title: form.title.trim(), expires_on: form.expires_on || null });
  const make = () => send("make", () => api.post("/admin/photography/client-galleries/shootproof", { ...shared(), request_id: press.current }),
    (d) => (d?.made?.again ? "That gallery was already made. It is in the list below." : "Gallery made in ShootProof. Upload the photos there, then deliver it below."));
  const savePasted = (e) => {
    e.preventDefault();
    if (!form.gallery_link.trim()) { toast.error("Paste the gallery's link."); return; }
    send("paste", () => api.post("/admin/photography/client-galleries", { ...shared(), gallery_link: form.gallery_link.trim(), gallery_pin: form.gallery_pin.trim() }),
      "Gallery saved as a draft.");
  };

  return (
    <section className="rounded-xl border border-shBorder p-4 space-y-3" data-testid="photo-client-gallery-add">
      <h3 className="text-[12px] font-black uppercase tracking-widest text-shTextMuted">Add a gallery for a customer</h3>
      <p className="text-[14px] text-shTextMuted">
        For photos taken before this app, or with no booking here. A session&apos;s own gallery is added on that session&apos;s page.
        The customer needs to be on file under Clients first.
      </p>

      {!client && (
        <div>
          <label className={LABEL}>Whose gallery is it?
            <input type="search" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type the customer&apos;s name"
                   className={`${FIELD} mt-1 font-normal`} data-testid="photo-client-gallery-search" />
          </label>
          {found && found.length === 0 && <p className="text-[14px] text-shTextMuted mt-2" data-testid="photo-client-gallery-nobody">Nobody on file by that name.</p>}
          {found && found.length > 0 && (
            <ul className="mt-2 rounded-md border border-shBorder divide-y divide-shBorder" data-testid="photo-client-gallery-results">
              {found.map((c) => (
                <li key={c.id}>
                  <button type="button" onClick={() => choose(c)} data-testid={`photo-client-gallery-pick-${c.id}`}
                          className="w-full text-left px-3 py-2 min-h-[44px] hover:bg-shSurfaceRaised">
                    <span className="text-[15px] font-bold text-shText">{c.name}</span>
                    <span className="text-[13px] text-shTextMuted">{c.pets.length ? ` · ${petWords(c.pets)}` : ""}{c.has_email ? "" : " · no email address on file"}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {client && (
        <form onSubmit={savePasted} className="space-y-3" data-testid="photo-client-gallery-form">
          <p className="text-[15px] text-shText">
            For <span className="font-black" data-testid="photo-client-gallery-for">{client.name}</span>{" "}
            <button type="button" className="text-[13px] underline text-shTextMuted min-h-[44px]" onClick={startOver} data-testid="photo-client-gallery-change">Choose someone else</button>
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className={LABEL}>Whose photos are they?
              <input type="text" maxLength={120} value={form.pet_names} onChange={set("pet_names")} placeholder="Bella and Arlo" className={`${FIELD} mt-1 font-normal`} data-testid="photo-client-gallery-pets" />
            </label>
            <label className={LABEL}>When were they taken? (optional)
              <input type="date" max={todayISO()} value={form.taken_on} onChange={set("taken_on")} className={`${FIELD} mt-1 font-normal`} data-testid="photo-client-gallery-taken" />
            </label>
            <label className={LABEL}>Title the customer sees
              <input type="text" maxLength={160} value={form.title} onChange={set("title")} placeholder="Leave empty to use the pets&apos; names" className={`${FIELD} mt-1 font-normal`} data-testid="photo-client-gallery-title" />
            </label>
            <label className={LABEL}>Open until (optional)
              <input type="date" value={form.expires_on} onChange={set("expires_on")} className={`${FIELD} mt-1 font-normal`} data-testid="photo-client-gallery-expires" />
            </label>
          </div>

          {!paste && (
            <div className="space-y-2">
              {sp.ready && !client.has_email && (
                <p className="text-[14px] text-shOrange font-bold" data-testid="photo-client-gallery-no-email">
                  {client.name} has no email address on file. ShootProof needs one to know whose gallery it is: add their email under Clients, or paste a link instead.
                </p>
              )}
              {sp.ready && (
                <p className="text-[13px] text-shTextMuted">
                  The gallery is made in your ShootProof account, private and switched off.{" "}
                  {sp.for_sale ? `It will be for sale with your "${sp.price_sheet_name}" price sheet.` : "No price sheet is chosen in Settings, so it will be for viewing only."}{" "}
                  {client.name} is told nothing until you deliver it.
                </p>
              )}
              <div className="flex flex-wrap items-center gap-3">
                {sp.ready && (
                  <PremiumButton variant="orange" type="button" disabled={!!busy || !client.has_email} onClick={make} data-testid="photo-client-gallery-make">
                    <i className={`fas ${busy === "make" ? "fa-spinner fa-spin" : "fa-wand-magic-sparkles"}`} /> {busy === "make" ? "Making it…" : "Create ShootProof gallery"}
                  </PremiumButton>
                )}
                <button type="button" className="text-[13px] font-bold underline text-shText min-h-[44px]" onClick={() => setPaste(true)} data-testid="photo-client-gallery-paste">
                  <i className="fas fa-plus mr-1" />{sp.ready ? "Paste a link instead" : "Paste the gallery's link"}
                </button>
              </div>
            </div>
          )}

          {paste && (
            <div className="space-y-3">
              <label className={LABEL}>Gallery link
                <input type="url" inputMode="url" autoComplete="off" value={form.gallery_link} onChange={set("gallery_link")} placeholder="https://yourstudio.shootproof.com/gallery/bella/"
                       className={`${FIELD} mt-1 font-normal`} data-testid="photo-client-gallery-link" />
                <span className="block mt-1 text-[12px] font-normal text-shTextMuted">Copy the gallery&apos;s share link and paste it here. Only your own gallery sites are accepted (Settings).</span>
              </label>
              <label className={LABEL}>Gallery PIN or password (if it has one)
                <input type="text" maxLength={60} autoComplete="off" value={form.gallery_pin} onChange={set("gallery_pin")} className={`${FIELD} mt-1 font-normal sm:max-w-xs`} data-testid="photo-client-gallery-pin" />
              </label>
              <div className="flex flex-wrap gap-2">
                <PremiumButton variant="orange" type="submit" disabled={!!busy} data-testid="photo-client-gallery-save">{busy === "paste" ? "Saving…" : "Save as a draft"}</PremiumButton>
                <PremiumButton variant="ghost" type="button" onClick={() => setPaste(false)}>Back</PremiumButton>
              </div>
            </div>
          )}
          <p className="text-[12px] text-shTextMuted">A draft is not shown to the customer. Preview it, then publish.</p>
        </form>
      )}
    </section>
  );
}

export default function StudioClientGalleries() {
  const [data, setData] = useState(null);   // { galleries, shootproof }
  const [failed, setFailed] = useState("");
  const load = useCallback(() => api.get("/admin/photography/client-galleries")
    .then(({ data: d }) => { setData(d || { galleries: [], shootproof: {} }); setFailed(""); })
    .catch((e) => setFailed(said(e, "We couldn't load the galleries."))), []);
  useEffect(() => { load(); }, [load]);

  if (failed) return <p className="text-[14px] text-red-300" role="alert" data-testid="photo-client-galleries-failed">{failed}</p>;
  if (!data) return null;
  return (
    <div className="space-y-4" data-testid="photo-client-galleries">
      <AddGallery sp={data.shootproof || {}} onAdded={load} />
      <StudioGalleries standalone canEdit heading={`Galleries added this way (${data.galleries.length})`} testid="photo-client-gallery-list"
                       session={{ galleries: data.galleries, clients: [], shootproof: {} }} bookingId={null} onReload={load} />
    </div>
  );
}
