import { useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { shortDate } from "../../lib/bookingBlocks";
import { compressImage } from "../../lib/imageCompress";
import { dayMaybeYearsBack } from "../../lib/photoStudio";
import { useConfirm } from "../../lib/useConfirm";
import PremiumButton from "../premium/PremiumButton";
import StatusBadge from "../premium/StatusBadge";

/**
 * A session's galleries: links to the customer's private gallery on ShootProof.
 *
 * The photos, favourites, downloads and sales all happen on ShootProof. Here
 * staff paste the link, check it (Preview opens the gallery in a new tab), and
 * hand it to the customer: "Publish and notify" puts it in their portal and
 * emails them once. Whether that email went is what the server says it is
 * (sent / waiting / not sent / no email address), never assumed.
 *
 * Without the galleries permission this is a read-only list with no links.
 *
 * `standalone` shows galleries that belong to a customer with no session here
 * (StudioClientGalleries adds those): the same cards and buttons, each saying
 * whose it is, and no "add" buttons of its own.
 */
const FIELD = "w-full bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none min-h-[44px]";
const LABEL = "block text-[13px] font-bold text-shText";

const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "");

/** What to tell staff about the "your gallery is ready" email. */
export function emailWords(note) {
  const n = note || {};
  if (n.state === "sent") return { tone: "ok", text: `Customer emailed ${when(n.sent_at)}${n.times_sent > 1 ? ` (sent ${n.times_sent} times)` : ""}.` };
  if (n.state === "queued") {
    return { tone: "wait", text: n.held_for_quiet_hours
      ? "The email is waiting for Quiet Hours to end. It sends by itself."
      : "The email is waiting to be sent. It retries by itself." };
  }
  if (n.state === "no_email") return { tone: "warn", text: "This customer has no email address on file, so they can't be emailed. Let them know another way." };
  return { tone: "warn", text: "The customer has not been emailed about this gallery." };
}

/** The toast after publishing, in the server's own terms. */
export function deliveredWords(gallery) {
  const n = gallery?.notification || {};
  if (n.state === "sent") return "Published. The customer has been emailed.";
  if (n.state === "queued") return n.held_for_quiet_hours ? "Published. The email will go when Quiet Hours end." : "Published. The email is waiting to send and will retry by itself.";
  if (n.state === "no_email") return "Published. This customer has no email address, so let them know another way.";
  return "Published.";
}

const blank = (clients) => ({ gallery_link: "", title: "", gallery_pin: "", expires_on: "", cover_image: null, client_id: clients[0]?.client_id || "" });

function GalleryForm({ start, clients, isNew, busy, onSave, onCancel }) {
  const [form, setForm] = useState(start);
  const [reading, setReading] = useState(false);
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const pickCover = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) { toast.error("Choose a picture (JPEG, PNG or WEBP)."); return; }
    setReading(true);
    try {
      const data = await compressImage(file, { maxWidth: 900, maxHeight: 900, quality: 0.72 });
      setForm((f) => ({ ...f, cover_image: data }));
    } catch { toast.error("We couldn't read that picture. Try another one."); }
    setReading(false);
  };
  const submit = (e) => {
    e.preventDefault();
    if (!String(form.gallery_link || "").trim()) { toast.error("Paste the gallery's link from ShootProof."); return; }
    onSave(form);
  };
  return (
    <form onSubmit={submit} className="rounded-lg border border-shBorder p-3 space-y-3" data-testid="photo-gallery-form">
      <label className={LABEL}>Gallery link from ShootProof
        <input type="url" inputMode="url" autoComplete="off" value={form.gallery_link} onChange={set("gallery_link")} placeholder="https://yourstudio.shootproof.com/gallery/bella/"
               className={`${FIELD} mt-1 font-normal`} data-testid="photo-gallery-link" />
        <span className="block mt-1 text-[12px] font-normal text-shTextMuted">Copy the gallery's share link in ShootProof and paste it here. Only your own gallery sites are accepted (Settings).</span>
      </label>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className={LABEL}>Title the customer sees
          <input type="text" maxLength={160} value={form.title} onChange={set("title")} placeholder="Leave empty to use the pets' names" className={`${FIELD} mt-1 font-normal`} data-testid="photo-gallery-title" />
        </label>
        {clients.length > 1 && (
          <label className={LABEL}>Whose gallery is it?
            <select value={form.client_id} onChange={set("client_id")} className={`${FIELD} mt-1 font-normal`} data-testid="photo-gallery-client">
              {clients.map((c) => <option key={c.client_id} value={c.client_id}>{c.client_name}</option>)}
            </select>
          </label>
        )}
        <label className={LABEL}>Gallery PIN or password (if it has one)
          <input type="text" maxLength={60} autoComplete="off" value={form.gallery_pin} onChange={set("gallery_pin")} className={`${FIELD} mt-1 font-normal`} data-testid="photo-gallery-pin" />
        </label>
        <label className={LABEL}>Open until (optional)
          <input type="date" value={form.expires_on || ""} onChange={set("expires_on")} className={`${FIELD} mt-1 font-normal`} data-testid="photo-gallery-expires" />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {form.cover_image && <img src={form.cover_image} alt="Cover" className="w-20 h-20 rounded-md object-cover border border-shBorder" data-testid="photo-gallery-cover-preview" />}
        <label className="inline-flex items-center gap-2 min-h-[44px] px-3 rounded-md border border-shBorder text-[14px] font-bold text-shText cursor-pointer">
          <i className={`fas ${reading ? "fa-spinner fa-spin" : "fa-image"}`} /> {form.cover_image ? "Change cover picture" : "Add a cover picture (optional)"}
          <input type="file" accept="image/jpeg,image/png,image/webp" className="sr-only" onChange={pickCover} data-testid="photo-gallery-cover" />
        </label>
        {form.cover_image && <button type="button" className="text-[13px] underline text-shTextMuted min-h-[44px]" onClick={() => setForm((f) => ({ ...f, cover_image: null }))}>Remove picture</button>}
      </div>
      <div className="flex flex-wrap gap-2">
        <PremiumButton variant="orange" type="submit" disabled={busy || reading} data-testid="photo-gallery-save">{isNew ? "Save as a draft" : "Save changes"}</PremiumButton>
        <PremiumButton variant="ghost" type="button" onClick={onCancel}>Cancel</PremiumButton>
      </div>
      {isNew && <p className="text-[12px] text-shTextMuted">A draft is not shown to the customer. Preview it, then publish.</p>}
    </form>
  );
}

export default function StudioGalleries({ session, bookingId, canEdit = false, closed = false, onReload = () => {}, standalone = false,
  heading = "Galleries", testid = "photo-session-galleries" }) {
  const confirm = useConfirm();
  const [busy, setBusy] = useState("");
  const [editing, setEditing] = useState("");        // "" | "new" | a gallery id
  const galleries = session.galleries || [];
  const clients = session.clients || [];
  const nameOf = (id) => (clients.find((c) => c.client_id === id) || {}).client_name || "";
  // ShootProof is connected and a studio is chosen: the app can make the gallery there itself.
  const sp = session.shootproof || {};
  const [makeFor, setMakeFor] = useState("");        // a shared session: whose gallery to make ("" = not asking)

  /** One change to one gallery; then re-read the session so its status and history follow. */
  const act = async (label, call, done) => {
    if (busy) return false;
    setBusy(label);
    let ok = false;
    try {
      const { data } = await call();
      await onReload();
      const word = typeof done === "function" ? done(data) : done;
      if (word) toast.success(word);
      ok = true;
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "That didn't save. Please try again.");
      await onReload();      // e.g. it published but the email could not go: show what is true now
    }
    setBusy("");
    return ok;
  };
  const at = (g) => `/admin/photography/galleries/${g.id}`;

  const save = async (form, g) => {
    const body = { gallery_link: form.gallery_link.trim(), title: form.title.trim(), gallery_pin: form.gallery_pin.trim(),
      expires_on: form.expires_on || null, cover_image: form.cover_image || null };
    if (clients.length > 1 && form.client_id) body.client_id = form.client_id;
    if (!g) {
      if (!body.title) delete body.title;
      if (await act("save", () => api.post(`/admin/photography/sessions/${bookingId}/galleries`, body), "Gallery saved as a draft.")) setEditing("");
      return;
    }
    // Only what changed is sent; the rest stays as it is.
    const before = { gallery_link: g.url || "", title: g.title || "", gallery_pin: g.gallery_pin || "", expires_on: g.expires_on || null,
      cover_image: g.cover_image || null, client_id: g.client_id };
    const changed = Object.fromEntries(Object.entries(body).filter(([k, v]) => v !== before[k]));
    if (changed.title === "") delete changed.title;      // an emptied title keeps the one it had
    if (!Object.keys(changed).length) { setEditing(""); return; }
    if (await act("save", () => api.put(at(g), changed), "Gallery saved.")) setEditing("");
  };
  /** Make the gallery in ShootProof for one customer of the session. It arrives here as a draft. */
  const makeInShootProof = async (clientId) => {
    const who = nameOf(clientId) || "this customer";
    const prices = sp.for_sale ? `It will be for sale with your "${sp.price_sheet_name}" price sheet.`
      : "No price sheet is chosen in Settings, so it will be for viewing only until you add one in ShootProof.";
    if (!(await confirm({ title: `Make a ShootProof gallery for ${who}?`, tone: "info", confirmText: "Make the gallery",
      body: `A private gallery is made in your ShootProof account and ${who} is attached to it. ${prices} It stays switched off, and ${who} is told nothing, until you deliver it here.` }))) return;
    const body = clients.length > 1 ? { client_id: clientId } : {};
    const ok = await act("make", () => api.post(`/admin/photography/sessions/${bookingId}/galleries/shootproof`, body),
      (d) => (d?.made?.again ? "That gallery was already made. It is in the list below." : "Gallery made in ShootProof. Upload the photos there, then deliver it here."));
    if (ok) setMakeFor("");
  };
  const startMaking = () => (clients.length > 1 ? setMakeFor(clients[0]?.client_id || "") : makeInShootProof(clients[0]?.client_id || ""));
  /** A gallery made in ShootProof: take its cover photo there (or its first photo) as the cover the customer sees here. */
  const coverFromShootProof = (g) => act(`cover-${g.id}`, () => api.post(`${at(g)}/cover/shootproof`), "Cover picture taken from ShootProof.");
  const publishAndNotify = (g) => act(`deliver-${g.id}`, () => api.post(`${at(g)}/deliver`), deliveredWords);
  const publishQuietly = (g) => act(`publish-${g.id}`, () => api.post(`${at(g)}/publish`), "Published. No email was sent.");
  const email = (g) => act(`notify-${g.id}`, () => api.post(`${at(g)}/notify`, { resend: false }), (d) => (d?.notification?.state === "queued" ? "The email is waiting to send." : "The customer has been emailed."));
  const emailAgain = async (g) => {
    if (!(await confirm({ title: "Email the customer again?", tone: "info", confirmText: "Send it again",
      body: "They get another \"your gallery is ready\" email. Anything still waiting to send is replaced, so only one goes." }))) return;
    act(`notify-${g.id}`, () => api.post(`${at(g)}/notify`, { resend: true }), (d) => (d?.notification?.state === "queued" ? "The email is waiting to send." : "Sent again."));
  };
  const unpublish = async (g) => {
    if (!(await confirm({ title: "Take this gallery back?", tone: "warning", confirmText: "Unpublish",
      body: "It leaves the customer's portal until you publish it again. The gallery itself, on your gallery site, is not touched." }))) return;
    act(`unpublish-${g.id}`, () => api.post(`${at(g)}/unpublish`), "Unpublished. The customer no longer sees it.");
  };
  const remove = async (g) => {
    if (!(await confirm({ title: `Remove "${g.title}"?`, tone: "danger", confirmText: "Remove the link",
      body: "The link is removed from this app and from the customer's portal. The gallery itself stays where it is, on your gallery site." }))) return;
    act(`remove-${g.id}`, () => api.delete(at(g)), "Gallery link removed.");
  };

  return (
    <section className="rounded-xl border border-shBorder p-4 space-y-3" data-testid={testid}>
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-[12px] font-black uppercase tracking-widest text-shTextMuted">{heading}</h3>
        {canEdit && !closed && editing !== "new" && !standalone && (
          <div className="flex flex-wrap items-center justify-end gap-3">
            {sp.ready && !makeFor && galleries.length === 0 && (
              <PremiumButton variant="orange" type="button" disabled={!!busy} onClick={startMaking} data-testid="photo-gallery-make">
                <i className={`fas ${busy === "make" ? "fa-spinner fa-spin" : "fa-wand-magic-sparkles"}`} /> {busy === "make" ? "Making it…" : "Create ShootProof gallery"}
              </PremiumButton>
            )}
            {/* Once the session has a gallery, making another is still there but no longer the loud button. */}
            {sp.ready && !makeFor && galleries.length > 0 && (
              <button type="button" className="text-[13px] font-bold underline text-shText min-h-[44px]" disabled={!!busy} onClick={startMaking} data-testid="photo-gallery-make">
                <i className={`fas ${busy === "make" ? "fa-spinner fa-spin" : "fa-plus"} mr-1`} />{busy === "make" ? "Making it…" : "Create another ShootProof gallery"}
              </button>
            )}
            <button type="button" className="text-[13px] font-bold underline text-shText min-h-[44px]" onClick={() => setEditing("new")} data-testid="photo-gallery-add">
              <i className="fas fa-plus mr-1" />{sp.ready ? "Paste a link instead" : "Add a gallery"}
            </button>
          </div>
        )}
      </div>
      {makeFor && (
        <div className="rounded-lg border border-shBorder p-3 space-y-3" data-testid="photo-gallery-make-for">
          <label className={LABEL}>Whose gallery is it?
            <select value={makeFor} onChange={(e) => setMakeFor(e.target.value)} className={`${FIELD} mt-1 font-normal`} data-testid="photo-gallery-make-client">
              {clients.map((c) => <option key={c.client_id} value={c.client_id}>{c.client_name}</option>)}
            </select>
          </label>
          <div className="flex flex-wrap gap-2">
            <PremiumButton variant="orange" type="button" disabled={!!busy} onClick={() => makeInShootProof(makeFor)} data-testid="photo-gallery-make-go">Create ShootProof gallery</PremiumButton>
            <PremiumButton variant="ghost" type="button" onClick={() => setMakeFor("")}>Cancel</PremiumButton>
          </div>
        </div>
      )}
      {galleries.length === 0 && editing !== "new" && (
        <p className="text-[14px] text-shTextMuted">
          {standalone ? "No galleries have been added this way yet."
            : !canEdit ? "No gallery yet."
            : sp.ready ? "No gallery yet. Create one in ShootProof, upload the photos there, then deliver it here."
              : "No gallery yet. When the photos are in ShootProof, add the gallery's link here."}
        </p>
      )}

      {galleries.map((g) => {
        const published = g.status === "published";
        const note = emailWords(g.notification);
        const told = ["sent", "queued"].includes(g.notification?.state);
        const working = busy.endsWith(g.id);
        if (editing === g.id) {
          return <GalleryForm key={g.id} isNew={false} clients={clients} busy={!!busy} onCancel={() => setEditing("")} onSave={(form) => save(form, g)}
                              start={{ gallery_link: g.url || "", title: g.title || "", gallery_pin: g.gallery_pin || "", expires_on: g.expires_on || "", cover_image: g.cover_image || null, client_id: g.client_id }} />;
        }
        return (
          <div key={g.id} className="rounded-lg border border-shBorder p-3 space-y-2" data-testid={`photo-gallery-${g.id}`}>
            <div className="flex items-start gap-3">
              {g.cover_image && <img src={g.cover_image} alt="" className="w-16 h-16 rounded-md object-cover border border-shBorder shrink-0" />}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[15px] text-shText font-black break-words">{g.title}</span>
                  <StatusBadge tone={g.expired ? "error" : published ? "success" : "warning"} data-testid="photo-gallery-status">{g.expired ? "Expired" : published ? "With the customer" : "Draft"}</StatusBadge>
                </div>
                <p className="text-[13px] text-shTextMuted">
                  {[standalone && g.client_name ? `For ${g.client_name}` : clients.length > 1 && nameOf(g.client_id) ? `For ${nameOf(g.client_id)}` : "",
                    standalone && g.pet_names ? g.pet_names : "",
                    standalone && g.taken_on ? `Taken ${dayMaybeYearsBack(g.taken_on)}` : "",
                    g.expires_on ? `${g.expired ? "Closed" : "Open until"} ${shortDate(g.expires_on)}` : "No closing date",
                    canEdit && g.gallery_pin ? `PIN ${g.gallery_pin}` : ""].filter(Boolean).join(" · ")}
                </p>
              </div>
            </div>
            {(published || told) && (
              <p className={`text-[14px] ${note.tone === "ok" ? "text-shText" : note.tone === "wait" ? "text-shTextMuted" : "text-shOrange font-bold"}`} data-testid="photo-gallery-email-state">
                <i className={`fas ${note.tone === "ok" ? "fa-envelope-circle-check" : note.tone === "wait" ? "fa-clock" : "fa-envelope"} mr-2`} />{note.text}
              </p>
            )}
            {g.shootproof && (
              <p className="text-[13px] text-shTextMuted" data-testid="photo-gallery-shootproof">
                <i className="fas fa-wand-magic-sparkles mr-2" />Made in ShootProof ·{" "}
                {g.shootproof.status === "active" ? "switched on there" : "switched off there until you deliver it"} ·{" "}
                {g.shootproof.for_sale ? `for sale with "${g.shootproof.price_sheet_name}"` : "for viewing only (no price sheet)"}
              </p>
            )}
            {!published && !g.expired && canEdit && <p className="text-[13px] text-shTextMuted">The customer can't see this yet.</p>}
            {g.expired && canEdit && <p className="text-[13px] text-shOrange font-bold">The closing date has passed, so the customer can't open it. Edit the date to open it again.</p>}

            {canEdit && (
              <div className="flex flex-wrap gap-2">
                {g.shootproof?.admin_url && (
                  <a href={g.shootproof.admin_url} target="_blank" rel="noopener noreferrer" data-testid="photo-gallery-upload"
                     className="inline-flex items-center gap-2 min-h-[44px] px-4 rounded-md border border-shBorder text-[14px] font-bold text-shText hover:border-shPrimary">
                    <i className="fas fa-cloud-arrow-up" /> Upload photos in ShootProof
                  </a>
                )}
                {g.url && (
                  <a href={g.url} target="_blank" rel="noopener noreferrer" data-testid="photo-gallery-preview"
                     className="inline-flex items-center gap-2 min-h-[44px] px-4 rounded-md border border-shBorder text-[14px] font-bold text-shText hover:border-shPrimary">
                    <i className="fas fa-arrow-up-right-from-square" /> Preview gallery
                  </a>
                )}
                {!published && !g.expired && !closed && (
                  <>
                    <PremiumButton variant="orange" type="button" disabled={!!busy} onClick={() => publishAndNotify(g)} data-testid="photo-gallery-deliver">
                      <i className={`fas ${working && busy.startsWith("deliver") ? "fa-spinner fa-spin" : "fa-paper-plane"}`} /> Publish and notify customer
                    </PremiumButton>
                    <PremiumButton variant="secondary" type="button" disabled={!!busy} onClick={() => publishQuietly(g)} data-testid="photo-gallery-publish">Publish without an email</PremiumButton>
                  </>
                )}
                {published && !g.expired && g.notification?.state === "not_sent" && (
                  <PremiumButton variant="orange" type="button" disabled={!!busy} onClick={() => email(g)} data-testid="photo-gallery-notify"><i className="fas fa-paper-plane" /> Email the customer</PremiumButton>
                )}
                {published && !g.expired && told && (
                  <PremiumButton variant="secondary" type="button" disabled={!!busy} onClick={() => emailAgain(g)} data-testid="photo-gallery-resend">Send the email again</PremiumButton>
                )}
                {published && <PremiumButton variant="secondary" type="button" disabled={!!busy} onClick={() => unpublish(g)} data-testid="photo-gallery-unpublish">Unpublish</PremiumButton>}
                {g.shootproof && (
                  <PremiumButton variant="ghost" type="button" disabled={!!busy} onClick={() => coverFromShootProof(g)} data-testid="photo-gallery-cover-sync">
                    <i className={`fas ${busy === `cover-${g.id}` ? "fa-spinner fa-spin" : "fa-image"}`} /> {g.cover_image ? "Update cover from ShootProof" : "Get cover from ShootProof"}
                  </PremiumButton>
                )}
                <PremiumButton variant="ghost" type="button" disabled={!!busy} onClick={() => setEditing(g.id)} data-testid="photo-gallery-edit">Edit</PremiumButton>
                <PremiumButton variant="ghost" type="button" disabled={!!busy} onClick={() => remove(g)} data-testid="photo-gallery-remove">Remove</PremiumButton>
              </div>
            )}
          </div>
        );
      })}

      {editing === "new" && (
        <GalleryForm isNew clients={clients} busy={!!busy} start={blank(clients)} onCancel={() => setEditing("")} onSave={(form) => save(form, null)} />
      )}
    </section>
  );
}
