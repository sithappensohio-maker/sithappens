import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { todayISO } from "../../lib/date";
import { useConfirm } from "../../lib/useConfirm";

/**
 * One shared gallery for everyone who came to a Photo Special or an event.
 *
 * `base` is the owner's admin path ("/admin/photo-specials/<id>" or
 * "/admin/events/<id>"); the server side is one engine for both
 * (backend/domains/photo_orders/shared_gallery.py). The server decides who
 * "came", who has been told and that nobody is told twice: this shows its
 * counts and sends one decision at a time.
 *
 * The link is opened in a new tab as an ordinary link. It is never embedded.
 */
const FIELD = "w-full bg-[var(--sh-card-base)] border border-shBorder rounded-md px-3 text-shText text-[14px] min-h-[44px] focus:border-shPrimary outline-none";
const LABEL = "block text-[11px] font-black uppercase tracking-widest text-shTextMuted mb-1";
const BTN = "min-h-[44px] px-3.5 rounded-lg border text-[12px] font-black uppercase tracking-widest disabled:opacity-50";
const said = (e, fallback) => formatErr(e?.response?.data?.detail) || fallback;

/** What the "who has been told" line says, from the server's counts. */
export function toldWords(people) {
  if (!people) return "";
  if (!people.came) return "Nobody is counted as having come yet, so there is no one to email.";
  const parts = [`${people.came} came`];
  if (people.sent) parts.push(`${people.sent} emailed`);
  if (people.queued) parts.push(`${people.queued} waiting to send`);
  if (people.to_tell) parts.push(`${people.to_tell} not told yet`);
  if (people.no_email) parts.push(`${people.no_email} with no email address`);
  return `${parts.join(" · ")}.`;
}

const WHO_WORDS = { sent: "emailed", queued: "waiting to send", to_tell: "not told yet", no_email: "no email address" };

export default function SharedEventGallery({ base, comeWord = "came", comeHint = "" }) {
  const confirm = useConfirm();
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [form, setForm] = useState(null);      // null = not editing
  const [busy, setBusy] = useState("");

  const load = useCallback(() => api.get(`${base}/gallery`)
    .then((res) => { setData(res.data); setError(""); })
    .catch((e) => setError(said(e, "We couldn't load the shared gallery."))), [base]);
  useEffect(() => { setData(null); setForm(null); load(); }, [load]);

  const gallery = data?.gallery;
  const people = data?.people;
  const edit = () => setForm({ gallery_link: gallery?.url || "", title: gallery?.title || "", gallery_pin: gallery?.gallery_pin || "",
    expires_on: gallery?.expires_on || "", message: gallery?.message || "" });

  const run = async (label, call, done) => {
    if (busy) return false;
    setBusy(label);
    let ok = false;
    try {
      const res = await call();
      setData(res.data);
      toast.success(typeof done === "function" ? done(res.data) : done);
      ok = true;
    } catch (e) { toast.error(said(e, "That didn't work. Please try again.")); }
    setBusy("");
    return ok;
  };
  const save = () => run("save", () => api.put(`${base}/gallery`, { ...form, gallery_link: form.gallery_link.trim(), expires_on: form.expires_on || null }),
    "Gallery saved. Nobody has been emailed yet.").then((ok) => ok && setForm(null));
  const send = async (again) => {
    const count = again ? people.sent + people.to_tell : people.to_tell;
    if (!(await confirm({ title: again ? "Email everyone again?" : "Email the gallery?", confirmText: again ? "Email everyone again" : "Send", tone: "warning",
      body: again ? `All ${count} people who ${comeWord} get this email again, including those already told.`
        : `${count} ${count === 1 ? "person" : "people"} who ${comeWord} and ${count === 1 ? "has" : "have"} not been told ${count === 1 ? "gets" : "get"} an email with the gallery's link${gallery.gallery_pin ? " and PIN" : ""}.` }))) return;
    await run("send", () => api.post(`${base}/gallery/send`, { again: !!again }),
      (d) => (d.emailed_now ? `${d.emailed_now} email${d.emailed_now === 1 ? "" : "s"} on ${d.emailed_now === 1 ? "its" : "their"} way.` : "Nobody new to email."));
  };
  const remove = async () => {
    if (!(await confirm({ title: "Remove the shared gallery?", tone: "danger", confirmText: "Remove",
      body: "The link is taken out of this app. The gallery itself, on your gallery site, is untouched, and emails already sent stay sent." }))) return;
    await run("remove", () => api.delete(`${base}/gallery`), "Shared gallery removed.");
  };

  return (
    <section className="rounded-xl border border-shBorder p-4 space-y-3" data-testid="shared-gallery">
      <div>
        <h4 className="text-[12px] font-black uppercase tracking-widest text-shTextMuted">Shared gallery for everyone who {comeWord}</h4>
        <p className="text-[13px] text-shTextMuted mt-1">One ShootProof gallery for the whole day. You email it to the people who {comeWord}; it is never shown on a public page.</p>
      </div>
      {error && <p className="text-[14px] text-red-300" role="alert" data-testid="shared-gallery-error">{error} <button type="button" className="underline font-bold min-h-[44px]" onClick={load}>Try again</button></p>}
      {!data && !error && <p className="text-[14px] text-shTextMuted"><i className="fas fa-spinner fa-spin mr-2" />Loading…</p>}

      {data && !form && !gallery && (
        <button type="button" className={`${BTN} border-shPrimary text-shPrimary`} onClick={edit} data-testid="shared-gallery-add"><i className="fas fa-plus mr-1.5" />Add the gallery&apos;s link</button>
      )}

      {data && !form && gallery && (
        <div className="space-y-2">
          <p className="text-[15px] font-black text-shText break-words" data-testid="shared-gallery-title">{gallery.title}</p>
          <p className="text-[13px] text-shTextMuted">
            {gallery.gallery_pin ? <>PIN <span className="font-black text-shText" data-testid="shared-gallery-pin">{gallery.gallery_pin}</span> · </> : null}
            {gallery.expires_on ? (gallery.expired ? <span className="text-shAccent font-bold">Closed on {gallery.expires_on}</span> : `Open until ${gallery.expires_on}`) : "No closing date"}
          </p>
          <p className="text-[13px] text-shText" data-testid="shared-gallery-people">{toldWords(people)}</p>
          {comeHint && <p className="text-[12.5px] text-shTextMuted" data-testid="shared-gallery-hint">{comeHint}</p>}
          {(data.who || []).length > 0 && (
            <details className="rounded-lg border border-shBorder" data-testid="shared-gallery-who">
              <summary className="cursor-pointer min-h-[44px] px-3 flex items-center text-[12px] font-black uppercase tracking-widest text-shText">Who gets it ({people.came})</summary>
              <ul className="divide-y divide-shBorder max-h-[260px] overflow-y-auto">
                {data.who.map((w, i) => (
                  <li key={`${w.name}-${i}`} className="px-3 py-2 flex flex-wrap justify-between gap-x-3 text-[13px]">
                    <span className="text-shText font-bold break-words min-w-0">{w.name}{w.pets ? <span className="font-normal text-shTextMuted"> · {w.pets}</span> : null}</span>
                    <span className={w.state === "no_email" ? "text-shAccent font-bold" : "text-shTextMuted"}>{WHO_WORDS[w.state] || w.state}</span>
                  </li>
                ))}
              </ul>
              {data.who_more > 0 && <p className="px-3 py-2 text-[12px] text-shTextMuted">…and {data.who_more} more.</p>}
            </details>
          )}
          <div className="flex flex-wrap gap-2">
            <a href={gallery.url} target="_blank" rel="noopener noreferrer" className={`${BTN} border-shBorder text-shText inline-flex items-center`} data-testid="shared-gallery-open">
              <i className="fas fa-arrow-up-right-from-square mr-1.5" />Open the gallery
            </a>
            {!gallery.expired && people.to_tell > 0 && (
              <button type="button" disabled={!!busy} className={`${BTN} border-shPrimary bg-shPrimary/15 text-shPrimary`} onClick={() => send(false)} data-testid="shared-gallery-send">
                <i className="fas fa-paper-plane mr-1.5" />Email it to {people.to_tell} {people.to_tell === 1 ? "person" : "people"}
              </button>
            )}
            {!gallery.expired && people.to_tell === 0 && people.sent > 0 && (
              <button type="button" disabled={!!busy} className={`${BTN} border-shBorder text-shTextMuted`} onClick={() => send(true)} data-testid="shared-gallery-send-again">Email everyone again</button>
            )}
            <button type="button" disabled={!!busy} className={`${BTN} border-shBorder text-shText`} onClick={edit} data-testid="shared-gallery-edit">Edit</button>
            <button type="button" disabled={!!busy} className={`${BTN} border-shBorder text-red-300`} onClick={remove} data-testid="shared-gallery-remove">Remove</button>
          </div>
        </div>
      )}

      {form && (
        <div className="space-y-3" data-testid="shared-gallery-form">
          <div>
            <label className={LABEL} htmlFor="shared-gallery-link">Gallery link (from ShootProof)</label>
            <input id="shared-gallery-link" className={FIELD} value={form.gallery_link} maxLength={600} placeholder="https://yourstudio.shootproof.com/…"
                   onChange={(e) => setForm({ ...form, gallery_link: e.target.value })} data-testid="shared-gallery-link" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div><label className={LABEL} htmlFor="shared-gallery-name">Title</label>
              <input id="shared-gallery-name" className={FIELD} value={form.title} maxLength={160} onChange={(e) => setForm({ ...form, title: e.target.value })} data-testid="shared-gallery-name" /></div>
            <div><label className={LABEL} htmlFor="shared-gallery-pin-in">PIN (if it has one)</label>
              <input id="shared-gallery-pin-in" className={FIELD} value={form.gallery_pin} maxLength={60} onChange={(e) => setForm({ ...form, gallery_pin: e.target.value })} data-testid="shared-gallery-pin-input" /></div>
            <div><label className={LABEL} htmlFor="shared-gallery-until">Open until</label>
              <input id="shared-gallery-until" type="date" className={FIELD} value={form.expires_on} min={todayISO()} onChange={(e) => setForm({ ...form, expires_on: e.target.value })} data-testid="shared-gallery-until" /></div>
          </div>
          <div>
            <label className={LABEL} htmlFor="shared-gallery-note">A note for the email (optional)</label>
            <input id="shared-gallery-note" className={FIELD} value={form.message} maxLength={500} onChange={(e) => setForm({ ...form, message: e.target.value })} data-testid="shared-gallery-note" />
          </div>
          {gallery && (form.gallery_link.trim() !== gallery.url || form.gallery_pin.trim() !== (gallery.gallery_pin || "")) && people.sent > 0 && (
            <p className="text-[13px] text-shAccent font-bold" data-testid="shared-gallery-changed">A new link or PIN means the {people.sent} already emailed can be sent the corrected one.</p>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={!!busy || !form.gallery_link.trim()} className={`${BTN} border-shPrimary bg-shPrimary/15 text-shPrimary`} onClick={save} data-testid="shared-gallery-save">{busy === "save" ? "Saving…" : "Save"}</button>
            <button type="button" disabled={!!busy} className={`${BTN} border-shBorder text-shTextMuted`} onClick={() => setForm(null)} data-testid="shared-gallery-cancel">Cancel</button>
          </div>
        </div>
      )}
    </section>
  );
}
