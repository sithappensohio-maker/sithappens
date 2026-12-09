import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { todayISO } from "../../lib/date";
import { compressImage } from "../../lib/imageCompress";
import { CENTRE, coverFocus, isCentre, sameSpot } from "../../lib/photoCover";
import { feeSummary } from "../../lib/photoSessionFee";
import { PHOTO_CATEGORIES, groupByCategory, inListingOrder } from "../../lib/photoCategories";
import { GALLERY_SITES, SESSION_KINDS, blankSessionType, changeTermsWords, money, orderTotals, sessionTypeBody, whoCanBook, whoCanBookFields } from "../../lib/photoStudio";
import { useConfirm } from "../../lib/useConfirm";
import AdminSection from "../admin/AdminSection";
import AdminTable from "../admin/AdminTable";
import AdminMobileCard from "../admin/AdminMobileCard";
import CoverFocusPicker from "./CoverFocusPicker";
import ShootProofConnect from "./ShootProofConnect";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";
import StatusBadge from "../premium/StatusBadge";

/**
 * The three Photography Studio panels for whoever sets the studio up:
 *
 *   StudioSessionTypes  the photography services clients can book, and the
 *                       session fields each one carries
 *   StudioSales         gallery orders (ShootProof; older ones Pixieset) recorded as income
 *   StudioSettings      gallery sites, the gallery site shortcut, the checklist
 *
 * Each one saves through the server's own routes; the server checks every
 * value and its refusals are shown as it wrote them.
 */
const FIELD = "w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] min-h-[44px] focus:border-shPrimary outline-none";
const LABEL = "block text-[13px] font-black uppercase tracking-widest text-shTextMuted";
const said = (e, fallback) => formatErr(e.response?.data?.detail) || fallback;

function Field({ label, hint, children }) {
  return <label className={LABEL}>{label}{children}{hint && <span className="block text-[12px] font-normal normal-case tracking-normal text-shTextMuted mt-1">{hint}</span>}</label>;
}

// ───────────────────────────────────────────────── session types

function SessionTypeEditor({ service, onClose, onSaved }) {
  const starting = service
    ? { name: service.name, description: service.description || "", base_price: service.base_price, duration_minutes: service.duration_minutes || 30,
        active: service.active !== false, photo: { ...blankSessionType().photo, ...(service.photo || {}), gallery_delivery_days: service.photo?.gallery_delivery_days ?? "",
          // A type saved before groups existed opens on the group the pages already show it in.
          category: service.photo?.category || service.photo_category || "studio", display_order: service.photo?.display_order ?? 0 } }
    : blankSessionType();
  const [form, setForm] = useState(starting);
  const [saving, setSaving] = useState(false);
  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }));
  const setPhoto = (key, value) => setForm((f) => ({ ...f, photo: { ...f.photo, [key]: value } }));
  const classic = !!service && !service.photo;   // priced and paid at check-out today
  // The cover picture: what is saved now (fetched with the staff sign-in, so a
  // private type's shows too), and what this edit will do to it on Save.
  const [savedCover, setSavedCover] = useState("");
  const [cover, setCover] = useState({ picked: "", removed: false });
  const [reading, setReading] = useState(false);
  // The part of the cover the cards keep in view. It belongs to one picture,
  // so choosing a new picture starts from the middle again.
  const savedFocus = coverFocus(service?.photo_cover_id ? service.photo_cover_focus : null);
  const [focus, setFocus] = useState(savedFocus);
  useEffect(() => {
    if (!service?.photo_cover_id) return undefined;
    let url = "";
    let off = false;
    api.get(`/admin/photography/services/${service.id}/cover`, { responseType: "blob" })
      .then(({ data }) => { if (!off) { url = URL.createObjectURL(data); setSavedCover(url); } })
      .catch(() => {});
    return () => { off = true; if (url) URL.revokeObjectURL(url); };
  }, [service?.id, service?.photo_cover_id]);
  const pickCover = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) { toast.error("Choose a picture (JPEG, PNG or WEBP)."); return; }
    setReading(true);
    try {
      setCover({ picked: await compressImage(file, { maxWidth: 1600, maxHeight: 1600, quality: 0.82 }), removed: false });
      setFocus(CENTRE);
    }
    catch { toast.error("We couldn't read that picture. Try another one."); }
    setReading(false);
  };
  const showing = cover.picked || (cover.removed ? "" : savedCover);
  const ready = String(form.name).trim().length > 0 && Number(form.base_price) >= 0 && !saving && !reading;

  const save = async () => {
    setSaving(true);
    let id = service?.id;
    try {
      const body = sessionTypeBody(form, service);
      if (service) await api.put(`/services/${service.id}`, body);
      else id = (await api.post("/services", body)).data?.id;
    } catch (e) { toast.error(said(e, "That didn't save. Please try again.")); setSaving(false); return; }
    // The session type is saved; its picture is a second step with its own answer.
    try {
      if (cover.picked && id) await api.post(`/admin/photography/services/${id}/cover`, isCentre(focus) ? { data: cover.picked } : { data: cover.picked, focus_x: focus.x, focus_y: focus.y });
      else if (cover.removed && service?.photo_cover_id) await api.delete(`/admin/photography/services/${id}/cover`);
      else if (service?.photo_cover_id && !sameSpot(focus, savedFocus)) await api.put(`/admin/photography/services/${id}/cover/focus`, { x: focus.x, y: focus.y });
      toast.success(service ? "Session type saved." : "Session type added.");
    } catch (e) { toast.error(`The session type was saved, but its cover picture was not: ${said(e, "please try the picture again.")}`); }
    setSaving(false);
    onSaved();
  };

  return (
    <ModalSurface title={service ? `Edit ${service.name}` : "New session type"} onClose={saving ? undefined : onClose} maxWidth="max-w-2xl" testId="photo-type-editor"
                  footer={<div className="flex justify-end gap-2">
                    <PremiumButton variant="ghost" type="button" onClick={onClose} disabled={saving}>Cancel</PremiumButton>
                    <PremiumButton variant="orange" type="button" disabled={!ready} onClick={save} data-testid="photo-type-save">{saving ? "Saving…" : "Save"}</PremiumButton>
                  </div>}>
      <div className="space-y-4">
        {classic && (
          <p className="text-[14px] text-shText rounded-lg border border-shAccent/40 bg-shAccent/5 p-3" data-testid="photo-type-classic-note">
            <i className="fas fa-circle-info text-shAccent mr-2" />This service is priced and paid at check-out today. Saving here gives it a session fee of its own instead: clients pay it when they book (or at the session), and check-out then charges nothing for the session itself. Bookings already made keep working as they were booked.
          </p>
        )}
        <Field label="Name"><input className={FIELD} value={form.name} maxLength={120} onChange={(e) => set("name", e.target.value)} data-testid="photo-type-name" /></Field>
        <Field label="Description" hint="Shown to clients when they choose a session."><textarea className={FIELD} rows={2} maxLength={500} value={form.description} onChange={(e) => set("description", e.target.value)} data-testid="photo-type-description" /></Field>
        <div data-testid="photo-type-cover-block">
          <p className={LABEL}>Cover picture</p>
          {showing && <CoverFocusPicker src={showing} focus={focus} onChange={setFocus} />}
          <div className="flex flex-wrap items-center gap-3 mt-1">
            <label className="inline-flex items-center gap-2 min-h-[44px] px-3 rounded-md border border-shBorder text-[14px] font-bold text-shText cursor-pointer">
              <i className={`fas ${reading ? "fa-spinner fa-spin" : "fa-image"}`} /> {showing ? "Change picture" : "Add a cover picture"}
              <input type="file" accept="image/jpeg,image/png,image/webp" className="sr-only" onChange={pickCover} data-testid="photo-type-cover" />
            </label>
            {showing && <button type="button" className="text-[13px] underline text-shTextMuted min-h-[44px]" onClick={() => setCover({ picked: "", removed: true })} data-testid="photo-type-cover-remove">Remove picture</button>}
          </div>
          <span className="block text-[12px] text-shTextMuted mt-1">Shown on this session type&apos;s card on your public Photography page and in the client portal. The card is a wide shape, so part of a taller picture is cut off: press the part that matters (the dog&apos;s face) and the card keeps it in view.</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Field label="Kind"><select className={FIELD} value={form.photo.session_kind} onChange={(e) => setPhoto("session_kind", e.target.value)} data-testid="photo-type-kind">
            {SESSION_KINDS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field>
          <Field label="Session fee ($)"><input className={FIELD} type="number" inputMode="decimal" min={0} step="0.01" value={form.base_price} onChange={(e) => set("base_price", e.target.value)} data-testid="photo-type-price" /></Field>
          <Field label="Length (minutes)"><input className={FIELD} type="number" inputMode="numeric" min={5} step={5} value={form.duration_minutes} onChange={(e) => set("duration_minutes", e.target.value)} data-testid="photo-type-minutes" /></Field>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Field label="Pets the fee covers"><input className={FIELD} type="number" inputMode="numeric" min={1} max={10} value={form.photo.included_pets} onChange={(e) => setPhoto("included_pets", e.target.value)} data-testid="photo-type-included" /></Field>
          <Field label="Most pets in a session"><input className={FIELD} type="number" inputMode="numeric" min={1} max={10} value={form.photo.max_pets} onChange={(e) => setPhoto("max_pets", e.target.value)} data-testid="photo-type-max-pets" /></Field>
          <Field label="Each extra pet ($)"><input className={FIELD} type="number" inputMode="decimal" min={0} step="0.01" value={form.photo.extra_pet_fee} onChange={(e) => setPhoto("extra_pet_fee", e.target.value)} data-testid="photo-type-extra-fee" /></Field>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Field label="Setup before (minutes)"><input className={FIELD} type="number" inputMode="numeric" min={0} max={120} step={5} value={form.photo.buffer_before_minutes} onChange={(e) => setPhoto("buffer_before_minutes", e.target.value)} data-testid="photo-type-before" /></Field>
          <Field label="Cleanup after (minutes)"><input className={FIELD} type="number" inputMode="numeric" min={0} max={120} step={5} value={form.photo.buffer_after_minutes} onChange={(e) => setPhoto("buffer_after_minutes", e.target.value)} data-testid="photo-type-after" /></Field>
          <Field label="Gallery ready in (days)" hint="Empty = the studio's usual."><input className={FIELD} type="number" inputMode="numeric" min={1} max={120} value={form.photo.gallery_delivery_days} onChange={(e) => setPhoto("gallery_delivery_days", e.target.value)} data-testid="photo-type-days" /></Field>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="When the fee is paid"><select className={FIELD} value={form.photo.pay_when} onChange={(e) => setPhoto("pay_when", e.target.value)} data-testid="photo-type-pay-when">
            <option value="online">Online, to book (confirms straight away)</option><option value="at_session">At the session</option></select></Field>
          <Field label="Who can book it" hint={whoCanBook(form.photo) === "graduates" ? "A client can book it only for a dog that has completed a training program. Staff can book it for any dog." : ""}>
            <select className={FIELD} value={whoCanBook(form.photo)} onChange={(e) => setForm((f) => ({ ...f, photo: { ...f.photo, ...whoCanBookFields(e.target.value) } }))} data-testid="photo-type-visibility">
              <option value="public">Clients and staff</option><option value="graduates">Training graduates only</option><option value="private">Staff only (private)</option></select></Field>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" data-testid="photo-type-listing">
          <Field label="Group on the Photography page"><select className={FIELD} value={form.photo.category} onChange={(e) => setPhoto("category", e.target.value)} data-testid="photo-type-category">
            {PHOTO_CATEGORIES.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field>
          <Field label="Place in the group" hint="Lower numbers come first. Session types with the same number are listed cheapest first.">
            <input className={FIELD} type="number" inputMode="numeric" min={0} max={999} value={form.photo.display_order} onChange={(e) => setPhoto("display_order", e.target.value)} data-testid="photo-type-order" /></Field>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" data-testid="photo-type-season">
          <Field label="Offered from" hint="For a seasonal session: the first day a client can book it on. Empty = no start."><input className={FIELD} type="date" value={form.photo.available_from || ""} max={form.photo.available_until || undefined} onChange={(e) => setPhoto("available_from", e.target.value)} data-testid="photo-type-from" /></Field>
          <Field label="Offered until" hint="The last day. After it, clients are no longer offered this session. Empty = all year."><input className={FIELD} type="date" value={form.photo.available_until || ""} min={form.photo.available_from || undefined} onChange={(e) => setPhoto("available_until", e.target.value)} data-testid="photo-type-until" /></Field>
        </div>
        <Field label="Location"><input className={FIELD} value={form.photo.location} maxLength={160} onChange={(e) => setPhoto("location", e.target.value)} data-testid="photo-type-location" /></Field>
        <Field label="What the fee includes" hint="Leave empty for the standard notice: digital images and prints are sold separately. Fill in only if this session includes some, e.g. “3 edited digital images”.">
          <input className={FIELD} value={form.photo.fee_includes} maxLength={300} onChange={(e) => setPhoto("fee_includes", e.target.value)} data-testid="photo-type-includes" /></Field>
        <label className="flex items-start gap-3 min-h-[44px] cursor-pointer text-[15px] text-shText" data-testid="photo-type-credit-row">
          <input type="checkbox" className="w-5 h-5 mt-0.5 shrink-0" checked={form.photo.accepts_credit === true} onChange={(e) => setPhoto("accepts_credit", e.target.checked)} data-testid="photo-type-accepts-credit" />
          <span>A photo session credit pays for it
            <span className="block text-[12px] text-shTextMuted mt-0.5">For prepaid photography packs (Shop, Prepaid Visit Packs, pool "Photo sessions"). One credit pays the session for the pets the fee covers; each extra pet still pays its fee. Leave unticked for session types a pack should not buy.</span>
          </span>
        </label>
        <Field label="Cancellation policy" hint="Shown to clients before they pay. It is your wording: the three settings below are what the app actually does, so keep the two in step."><textarea className={FIELD} rows={2} maxLength={1500} value={form.photo.cancellation_policy} onChange={(e) => setPhoto("cancellation_policy", e.target.value)} data-testid="photo-type-policy" /></Field>
        <div className="rounded-lg border border-shBorder p-3 space-y-3" data-testid="photo-type-change-rules">
          <p className={LABEL}>Cancelling and moving a booked session</p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Field label="Notice for a free change (hours)"><input className={FIELD} type="number" inputMode="numeric" min={1} max={720} value={form.photo.change_notice_hours} onChange={(e) => setPhoto("change_notice_hours", e.target.value)} data-testid="photo-type-notice" /></Field>
            <Field label="Refund if cancelled later (%)" hint="100 = always a full refund."><input className={FIELD} type="number" inputMode="numeric" min={0} max={100} step={5} value={form.photo.late_cancel_refund_pct} onChange={(e) => setPhoto("late_cancel_refund_pct", e.target.value)} data-testid="photo-type-late-refund" /></Field>
            <Field label="Moves a client can make online" hint="0 = they ask you."><input className={FIELD} type="number" inputMode="numeric" min={0} max={5} value={form.photo.client_moves_included} onChange={(e) => setPhoto("client_moves_included", e.target.value)} data-testid="photo-type-moves" /></Field>
          </div>
          <ul className="text-[13px] text-shText space-y-1" data-testid="photo-type-change-words">
            <li><i className="fas fa-rotate-left text-shAccent mr-2" />{changeTermsWords(form.photo).cancel}</li>
            <li><i className="fas fa-calendar-day text-shAccent mr-2" />{changeTermsWords(form.photo).move}</li>
          </ul>
          <p className="text-[12px] text-shTextMuted">A client who cancels late is shown the amounts and must agree first. When staff cancel a session late, they choose between keeping that share and refunding in full. Sessions already booked keep the terms they were booked under.</p>
        </div>
        <Field label="How to prepare"><textarea className={FIELD} rows={2} maxLength={2000} value={form.photo.prep_instructions} onChange={(e) => setPhoto("prep_instructions", e.target.value)} data-testid="photo-type-prep" /></Field>
        <label className="flex items-center gap-3 min-h-[44px] cursor-pointer text-[15px] text-shText">
          <input type="checkbox" className="w-5 h-5" checked={form.active} onChange={(e) => set("active", e.target.checked)} data-testid="photo-type-active" />Offered now (untick to stop taking bookings for it)
        </label>
      </div>
    </ModalSurface>
  );
}

export function StudioSessionTypes() {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(undefined);   // undefined = closed, null = new, a service = edit
  const load = useCallback(() => api.get("/services", { params: { include_inactive: true } })
    .then(({ data }) => { setRows((data || []).filter((s) => s.service_type === "photography" && !s.photo_special_only && !s.is_addon)); setError(""); })
    .catch((e) => setError(said(e, "We couldn't load the session types."))), []);
  // The studio's standard session types, and which of them it does not have yet (server: photography/catalog.py).
  const [standard, setStandard] = useState(null);
  const loadStandard = useCallback(() => api.get("/admin/photography/catalog").then(({ data }) => setStandard(data || null)).catch(() => setStandard(null)), []);
  useEffect(() => { load(); loadStandard(); }, [load, loadStandard]);
  const confirm = useConfirm();
  const [deleting, setDeleting] = useState("");   // the id being deleted
  const [adding, setAdding] = useState(false);
  const addingNow = useRef(false);                 // a second press while the first is still going does nothing

  const missing = (standard?.types || []).filter((t) => !t.have);
  const addStandard = async () => {
    if (addingNow.current || missing.length === 0) return;
    const list = missing.map((t) => `${t.name} (${money(t.base_price)}, ${t.duration_minutes} min)`).join("; ");
    if (!(await confirm({ title: `Add ${missing.length} session type${missing.length === 1 ? "" : "s"}?`,
      body: `Clients will be able to book these straight away: ${list}. Session types you already have are not changed. You can edit, switch off or delete any of them afterwards.`,
      confirmText: "Add them" }))) return;
    addingNow.current = true;
    setAdding(true);
    try {
      const { data } = await api.post("/admin/photography/catalog");
      const made = data?.added || [];
      toast.success(made.length ? `Added: ${made.join(", ")}.` : "Nothing to add: you already have them all.");
      setStandard(data || null);
      load();
    } catch (e) { toast.error(said(e, "Those didn't add. Please try again.")); }
    addingNow.current = false;
    setAdding(false);
  };

  // The server decides whether a type can go: it refuses while a session of it
  // is still booked or still owes its fee, and says so in its own words.
  const remove = async (s) => {
    const body = s.is_default
      ? "This is one of the built-in services, so it is switched off rather than removed: it stays in this list as Not offered."
      : "Clients can no longer book it. Sessions already finished keep their history, income and galleries. This cannot be undone.";
    if (!(await confirm({ title: `Delete "${s.name}"?`, body, confirmText: "Delete", tone: "danger" }))) return;
    setDeleting(s.id);
    try {
      try { await api.delete(`/services/${s.id}`); }
      catch (e) {
        // Refused only because some clients have their own price on it: ask once more, then go ahead.
        const data = e.response?.data;
        if (e.response?.status !== 409 || data?.detail_object?.code === "photo_type_in_use") throw e;
        const warning = String(data?.detail || "").replace(/\s*Pass force=true to proceed anyway\.?/, "");
        if (!(await confirm({ title: "Delete it anyway?", body: warning, confirmText: "Delete anyway", tone: "danger" }))) { setDeleting(""); return; }
        await api.delete(`/services/${s.id}`, { params: { force: true } });
      }
      toast.success(s.is_default ? `"${s.name}" is switched off.` : `"${s.name}" deleted.`);
      load();
    } catch (e) { toast.error(said(e, "That didn't delete. Please try again."), { duration: 12000 }); }
    setDeleting("");
  };

  return (
    <AdminSection title="Session types" icon="fa-tags" accent="orange" testid="photo-studio-types"
                  action={<PremiumButton variant="orange" type="button" onClick={() => setEditing(null)} data-testid="photo-type-new"><i className="fas fa-plus" /> New</PremiumButton>}>
      <p className="text-[14px] text-shTextMuted">What clients can book. The standard studio session&apos;s price is set here: change it whenever you like.</p>
      {error && <p className="text-[14px] text-red-300" role="alert">{error}</p>}
      {rows && rows.length === 0 && <p className="text-[14px] text-shTextMuted">No photography session types yet. Add your standard studio session to start.</p>}
      {missing.length > 0 && (
        <div className="rounded-xl border border-shAccent/40 bg-shAccent/5 p-4 space-y-2" data-testid="photo-standard-types">
          <p className="text-[15px] font-black text-shText"><i className="fas fa-wand-magic-sparkles text-shAccent mr-2" />{missing.length} standard session type{missing.length === 1 ? "" : "s"} you don&apos;t have yet</p>
          <ul className="text-[14px] text-shText space-y-0.5">
            {missing.map((t) => <li key={t.name} data-testid="photo-standard-missing">{t.name} <span className="text-shTextMuted">· {money(t.base_price)} · {t.duration_minutes} min{t.extra_pet_fee > 0 ? ` · +${money(t.extra_pet_fee)} each extra pet` : ""} · {t.category_label}</span></li>)}
          </ul>
          <p className="text-[13px] text-shTextMuted">Adding them makes each one bookable straight away. Nothing you already have is changed, and each one can be edited, given a cover picture, switched off or deleted here afterwards.</p>
          <PremiumButton variant="orange" type="button" onClick={addStandard} disabled={adding} data-testid="photo-standard-add">
            <i className={`fas ${adding ? "fa-spinner fa-spin" : "fa-plus"}`} /> {adding ? "Adding…" : `Add ${missing.length === 1 ? "it" : `all ${missing.length}`}`}
          </PremiumButton>
        </div>
      )}
      {groupByCategory(inListingOrder(rows), (s) => s.photo_category).map((group) => (
      <div key={group.key} className="space-y-2" data-testid={`photo-type-group-${group.key}`}>
      <p className={LABEL}>{group.label}</p>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {group.items.map((s) => (
          <div key={s.id} className="rounded-xl border border-shBorder p-4 space-y-2" data-testid={`photo-type-${s.id}`}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <p className="text-[16px] font-black text-shText break-words min-w-[9rem] flex-1">{s.name}</p>
              <div className="flex gap-2 shrink-0">
                <PremiumButton variant="secondary" type="button" onClick={() => setEditing(s)} disabled={deleting === s.id} data-testid={`photo-type-edit-${s.id}`}>Edit</PremiumButton>
                <PremiumButton variant="secondary" className="!text-red-300 hover:!border-red-400/50 disabled:opacity-50" type="button" onClick={() => remove(s)} disabled={!!deleting} aria-label={`Delete ${s.name}`} data-testid={`photo-type-delete-${s.id}`}>
                  <i className={`fas ${deleting === s.id ? "fa-spinner fa-spin" : "fa-trash"}`} /> Delete
                </PremiumButton>
              </div>
            </div>
            <p className="text-[15px] text-shAccent font-bold">{s.session_fee ? feeSummary(s) : money(s.base_price)}{s.duration_minutes ? <span className="text-shTextMuted font-normal"> · {s.duration_minutes} min</span> : null}</p>
            <div className="flex flex-wrap gap-1.5">
              {s.active === false && <StatusBadge tone="error">Not offered</StatusBadge>}
              {s.session_fee
                ? <StatusBadge tone="success">{s.session_fee.pay_when === "online" ? "Pays online to book" : "Pays at the session"}</StatusBadge>
                : <StatusBadge tone="warning">Paid at check-out (no session fee yet)</StatusBadge>}
              {s.photo?.visibility === "private" && <StatusBadge tone="special">Staff only</StatusBadge>}
              {s.photo?.visibility !== "private" && s.photo?.eligibility === "training_graduates" && <StatusBadge tone="special">Training graduates only</StatusBadge>}
              {s.session_fee?.available_words && (s.photo?.available_until && s.photo.available_until < todayISO()
                ? <StatusBadge tone="error">Season over</StatusBadge>
                : <StatusBadge tone="info">Offered {s.session_fee.available_words}</StatusBadge>)}
              {s.session_fee && <StatusBadge tone="info">Up to {s.session_fee.max_pets} pet{s.session_fee.max_pets === 1 ? "" : "s"}</StatusBadge>}
              {s.photo?.accepts_credit && <StatusBadge tone="success">Takes session credits</StatusBadge>}
            </div>
          </div>
        ))}
      </div>
      </div>
      ))}
      {editing !== undefined && <SessionTypeEditor service={editing} onClose={() => setEditing(undefined)} onSaved={() => { setEditing(undefined); load(); }} />}
    </AdminSection>
  );
}

// ───────────────────────────────────────────────── gallery sales

const BLANK_ORDER = { order_ref: "", order_date: "", gross: "", discounts: "", sales_tax: "", costs: "", fees: "", refunds: "", paid_out_on: "", customer_name: "", notes: "" };
const AMOUNT_FIELDS = [["gross", "Gross sale", "The products' price, before anything comes off."], ["discounts", "Discounts", ""], ["sales_tax", "Sales tax", "Recorded for your records only. It is never added to your income or your Ohio sales tax tracker."],
  ["costs", "Lab and shipping costs", ""], ["fees", "Processing and gallery site fees", ""], ["refunds", "Refunded", "Product money given back, before tax."]];

function OrderEditor({ order, onClose, onSaved }) {
  const [form, setForm] = useState(order ? { ...BLANK_ORDER, ...Object.fromEntries(Object.keys(BLANK_ORDER).map((k) => [k, order[k] ?? ""])) } : { ...BLANK_ORDER, order_date: todayISO() });
  const [saving, setSaving] = useState(false);
  // The gallery site the order was placed on. A new one is on ShootProof; one recorded earlier keeps its own.
  const [site, setSite] = useState(order?.provider || GALLERY_SITES[0][0]);
  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }));
  const totals = orderTotals(form);
  const ready = String(form.order_ref).trim() && form.order_date && Number(form.gross) > 0 && !saving;

  const save = async () => {
    setSaving(true);
    const num = (k) => Number(form[k] || 0);
    const body = { order_ref: String(form.order_ref).trim(), order_date: form.order_date, gross: num("gross"), discounts: num("discounts"), sales_tax: num("sales_tax"),
      costs: num("costs"), fees: num("fees"), refunds: num("refunds"), paid_out_on: form.paid_out_on || null,
      customer_name: String(form.customer_name || "").trim(), notes: String(form.notes || "").trim(), provider: site,
      ...(order ? { booking_id: order.booking_id || null, client_id: order.client_id || null } : {}) };
    try {
      if (order) await api.put(`/admin/photography/sales/${order.id}`, body);
      else await api.post("/admin/photography/sales", body);
      toast.success(order ? "Order saved." : "Order recorded.");
      onSaved();
    } catch (e) { toast.error(said(e, "That didn't save. Please try again.")); }
    setSaving(false);
  };

  return (
    <ModalSurface title={order ? `Order ${order.order_ref}` : "Record a gallery order"} onClose={saving ? undefined : onClose} maxWidth="max-w-2xl" testId="photo-order-editor"
                  footer={<div className="flex justify-end gap-2">
                    <PremiumButton variant="ghost" type="button" onClick={onClose} disabled={saving}>Cancel</PremiumButton>
                    <PremiumButton variant="orange" type="button" disabled={!ready} onClick={save} data-testid="photo-order-save">{saving ? "Saving…" : "Save"}</PremiumButton>
                  </div>}>
      <div className="space-y-4">
        <p className="text-[14px] text-shTextMuted">Copy the numbers from the order on your gallery site. Each order number can be recorded once.</p>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Field label="Order number"><input className={FIELD} value={form.order_ref} maxLength={80} onChange={(e) => set("order_ref", e.target.value)} data-testid="photo-order-ref" /></Field>
          <Field label="Ordered on"><select className={FIELD} value={site} onChange={(e) => setSite(e.target.value)} data-testid="photo-order-site">
            {GALLERY_SITES.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field>
          <Field label="Order date"><input className={FIELD} type="date" max={todayISO()} value={form.order_date} onChange={(e) => set("order_date", e.target.value)} data-testid="photo-order-date" /></Field>
          <Field label="Customer"><input className={FIELD} value={form.customer_name} maxLength={160} onChange={(e) => set("customer_name", e.target.value)} data-testid="photo-order-customer" /></Field>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {AMOUNT_FIELDS.map(([key, label, hint]) => (
            <Field key={key} label={`${label} ($)`} hint={hint}><input className={FIELD} type="number" inputMode="decimal" min={0} step="0.01" value={form[key]} placeholder="0.00"
                                                                        onChange={(e) => set(key, e.target.value)} data-testid={`photo-order-${key}`} /></Field>
          ))}
        </div>
        <dl className="rounded-lg border border-shBorder divide-y divide-shBorder text-[15px]" data-testid="photo-order-totals">
          <div className="flex justify-between gap-3 p-3"><dt className="text-shTextMuted">Counts as income</dt><dd className="font-black text-shText">{money(totals.income)}</dd></div>
          <div className="flex justify-between gap-3 p-3"><dt className="text-shTextMuted">Customer paid</dt><dd className="text-shText">{money(totals.customer_paid)}</dd></div>
          <div className="flex justify-between gap-3 p-3"><dt className="text-shTextMuted">Net proceeds to you</dt><dd className="text-shText">{money(totals.net_proceeds)}</dd></div>
        </dl>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Paid out on" hint="The day the gallery site paid this order out, when you know it."><input className={FIELD} type="date" max={todayISO()} value={form.paid_out_on || ""} onChange={(e) => set("paid_out_on", e.target.value)} data-testid="photo-order-paid-out" /></Field>
          <Field label="Notes"><input className={FIELD} value={form.notes} maxLength={1000} onChange={(e) => set("notes", e.target.value)} data-testid="photo-order-notes" /></Field>
        </div>
      </div>
    </ModalSurface>
  );
}

export function StudioSales() {
  const confirm = useConfirm();
  const [range, setRange] = useState({ start: `${todayISO().slice(0, 4)}-01-01`, end: todayISO() });
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(undefined);
  const load = useCallback(() => api.get("/admin/photography/sales", { params: range })
    .then((res) => { setData(res.data); setError(""); })
    .catch((e) => setError(said(e, "We couldn't load the orders."))), [range]);
  useEffect(() => { load(); }, [load]);

  // ShootProof's paid orders come in by themselves every few hours while it is connected; this brings them in now.
  const [bringing, setBringing] = useState(false);
  const bringIn = async () => {
    if (bringing) return;
    setBringing(true);
    try {
      const { data: r } = await api.post("/admin/photography/sales/shootproof");
      const changed = (r.updated || 0) + (r.cancelled || 0);
      toast.success(r.added || changed
        ? `${r.added} new order${r.added === 1 ? "" : "s"} from ShootProof${changed ? `, ${changed} brought up to date` : ""}.`
        : "No new orders on ShootProof.");
      await load();
    } catch (e) { toast.error(said(e, "ShootProof's orders couldn't be brought in. Please try again.")); }
    setBringing(false);
  };
  const sync = data?.shootproof_sync;

  const remove = async (order) => {
    const back = order.source === "shootproof" ? " It came from ShootProof, so it comes back the next time orders are brought in, unless it was cancelled there." : "";
    if (!(await confirm({ title: `Delete order ${order.order_ref}?`, body: `Its ${money(order.income)} comes off your income. This cannot be undone.${back}`, confirmText: "Delete", tone: "danger" }))) return;
    try { await api.delete(`/admin/photography/sales/${order.id}`); toast.success("Order deleted."); load(); }
    catch (e) { toast.error(said(e, "Could not delete the order.")); }
  };
  const t = data?.totals;

  return (
    <AdminSection title="Gallery sales" icon="fa-dollar-sign" accent="lime" testid="photo-studio-sales"
                  action={<PremiumButton variant="orange" type="button" onClick={() => setEditing(null)} data-testid="photo-order-new"><i className="fas fa-plus" /> Record</PremiumButton>}>
      <p className="text-[14px] text-shTextMuted">Downloads, prints and products customers bought from their gallery (ShootProof; older orders on Pixieset). Recorded here so they count as income. The gallery site takes the payment.</p>
      {sync?.connected && (
        <div className="rounded-lg border border-shBorder p-3 flex flex-wrap items-center gap-3" data-testid="photo-sales-shootproof">
          <p className="text-[14px] text-shText flex-1 min-w-[220px]">
            <i className="fas fa-rotate mr-2 text-shPrimary" />Paid ShootProof orders come in by themselves every few hours.{" "}
            {sync.ran_at ? (sync.ok
              ? <span className="text-shTextMuted" data-testid="photo-sales-shootproof-last">Last brought in {new Date(sync.ran_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}.</span>
              : <span className="text-shOrange font-bold" data-testid="photo-sales-shootproof-error">The last try didn&apos;t work: {sync.error || "ShootProof couldn't be reached."}</span>)
              : <span className="text-shTextMuted">Not brought in yet.</span>}
            {" "}Lab costs and fees aren&apos;t in ShootProof&apos;s orders: add them with Edit.
          </p>
          <PremiumButton variant="secondary" type="button" disabled={bringing} onClick={bringIn} data-testid="photo-sales-bring-in">
            <i className={`fas ${bringing ? "fa-spinner fa-spin" : "fa-cloud-arrow-down"}`} /> {bringing ? "Bringing in…" : "Bring in ShootProof orders"}
          </PremiumButton>
        </div>
      )}
      {t && t.tax_owed_by_you > 0 && (
        <p className="text-[14px] text-shOrange font-bold" data-testid="photo-sales-tax-owed">
          ShootProof says it did not send {money(t.tax_owed_by_you)} of sales tax on these orders to the state, so it may be yours to send. Check with your accountant.
        </p>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <label className={LABEL}>From<input type="date" className={FIELD} value={range.start} max={range.end} onChange={(e) => e.target.value && setRange((r) => ({ ...r, start: e.target.value }))} data-testid="photo-sales-start" /></label>
        <label className={LABEL}>To<input type="date" className={FIELD} value={range.end} min={range.start} onChange={(e) => e.target.value && setRange((r) => ({ ...r, end: e.target.value }))} data-testid="photo-sales-end" /></label>
      </div>
      {error && <p className="text-[14px] text-red-300" role="alert">{error}</p>}
      {t && (
        <dl className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-[14px]" data-testid="photo-sales-totals">
          {[["Orders", t.count], ["Gross sales", money(t.gross)], ["Counted as income", money(t.income)], ["Net proceeds", money(t.net_proceeds)],
            ["Paid out", money(t.paid_out)], ["Awaiting payout", money(t.awaiting_payout)], ["Costs and fees", money(t.costs + t.fees)], ["Refunded", money(t.refunds)]].map(([k, v]) => (
            <div key={k} className="rounded-lg border border-shBorder p-3"><dt className="text-shTextMuted text-[12px] uppercase tracking-widest font-black">{k}</dt><dd className="text-shText font-black text-[18px] mt-1">{v}</dd></div>
          ))}
        </dl>
      )}
      {t && t.not_counted_count > 0 && (
        <p className="text-[14px] text-shTextMuted" data-testid="photo-sales-not-counted">
          {t.not_counted_count} order{t.not_counted_count === 1 ? "" : "s"} ({money(t.income_not_counted)}) dated before {data.counted_from} {t.not_counted_count === 1 ? "is" : "are"} kept but not counted: income before that day came from your bank statements, which already include your gallery site&apos;s payouts.
        </p>
      )}
      <AdminTable
        testid="photo-sales-list"
        emptyLabel="No gallery orders recorded between those dates."
        rows={data?.sales || []}
        columns={[{ label: "Date" }, { label: "Order" }, { label: "Customer" }, { label: "Gross" }, { label: "Income" }, { label: "Net" }, { label: "" }]}
        renderRow={(o) => (
          <tr key={o.id} className="border-t border-shBorder" data-testid={`photo-order-row-${o.id}`}>
            <td className="px-3.5 py-3 whitespace-nowrap text-shText">{o.order_date}</td>
            <td className="px-3.5 py-3 font-bold text-shText">{o.order_ref}{o.source === "shootproof" && <span className="ml-2 text-[11px] font-black uppercase tracking-widest text-shPrimary" data-testid={`photo-order-from-shootproof-${o.id}`}>from ShootProof</span>}</td>
            <td className="px-3.5 py-3 text-shTextMuted">{o.client_name || o.customer_name || "—"}</td>
            <td className="px-3.5 py-3 text-shText">{money(o.gross)}</td>
            <td className="px-3.5 py-3 text-shText">{o.counts_as_income ? money(o.income) : <span className="text-shTextMuted" title={o.not_counted_reason}>not counted</span>}</td>
            <td className="px-3.5 py-3 text-shText">{money(o.net_proceeds)}</td>
            <td className="px-3.5 py-3 whitespace-nowrap text-right">
              <button type="button" className="underline font-bold text-shText mr-3 min-h-[44px]" onClick={() => setEditing(o)} data-testid={`photo-order-edit-${o.id}`}>Edit</button>
              <button type="button" className="underline text-red-300 min-h-[44px]" onClick={() => remove(o)} data-testid={`photo-order-delete-${o.id}`}>Delete</button>
            </td>
          </tr>
        )}
        renderMobileCard={(o) => (
          <AdminMobileCard title={`Order ${o.order_ref}`} subtitle={`${o.order_date} · ${o.client_name || o.customer_name || "no customer named"}${o.source === "shootproof" ? " · from ShootProof" : ""}`} accent="lime"
                           rows={[{ label: "Gross", value: money(o.gross) }, { label: "Income", value: o.counts_as_income ? money(o.income) : "not counted" }, { label: "Net proceeds", value: money(o.net_proceeds) }]}
                           actions={<>
                             <PremiumButton variant="secondary" type="button" onClick={() => setEditing(o)}>Edit</PremiumButton>
                             <PremiumButton variant="ghost" type="button" onClick={() => remove(o)}>Delete</PremiumButton>
                           </>} />
        )}
      />
      {editing !== undefined && <OrderEditor order={editing} onClose={() => setEditing(undefined)} onSaved={() => { setEditing(undefined); load(); }} />}
    </AdminSection>
  );
}

// ───────────────────────────────────────────────── settings

const lines = (text) => String(text || "").split("\n").map((x) => x.trim()).filter(Boolean);

export function StudioSettings() {
  const [form, setForm] = useState(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const show = (cfg) => setForm({ dashboard_url: cfg.dashboard_url || "", gallery_domains: (cfg.gallery_domains || []).join("\n"),
    default_delivery_days: cfg.default_delivery_days, checklist: (cfg.checklist || []).join("\n"),
    expiry_reminder_days: cfg.expiry_reminder_days ?? 7 });
  useEffect(() => { api.get("/admin/photography/settings").then(({ data }) => show(data)).catch((e) => setError(said(e, "We couldn't load the settings."))); }, []);

  const save = async () => {
    setSaving(true);
    try {
      const { data } = await api.put("/admin/photography/settings", { dashboard_url: form.dashboard_url.trim(), gallery_domains: lines(form.gallery_domains),
        default_delivery_days: Math.max(1, Math.round(Number(form.default_delivery_days) || 14)), checklist: lines(form.checklist),
        expiry_reminder_days: Math.min(60, Math.max(0, Math.round(Number(form.expiry_reminder_days) || 0))) });
      show(data);
      toast.success("Settings saved.");
    } catch (e) { toast.error(said(e, "That didn't save. Please try again.")); }
    setSaving(false);
  };

  if (!form) return error ? <p className="text-[14px] text-red-300" role="alert">{error}</p> : <p className="text-[14px] text-shTextMuted p-4"><i className="fas fa-spinner fa-spin mr-2" />Loading…</p>;
  return (
    <AdminSection title="Studio settings" icon="fa-sliders" accent="cyan" testid="photo-studio-settings">
      <div className="space-y-4 max-w-2xl">
        <ShootProofConnect />
        <Field label="Gallery site shortcut" hint="Where the “Open ShootProof” button on the Overview goes. Your sign-in for it is never stored here.">
          <input className={FIELD} value={form.dashboard_url} maxLength={500} placeholder="https://studio.shootproof.com/" onChange={(e) => setForm((f) => ({ ...f, dashboard_url: e.target.value }))} data-testid="photo-settings-dashboard" /></Field>
        <Field label="Your gallery sites" hint="One per line. A gallery link is only accepted when it is on one of these, e.g. gallery.yourstudio.com. ShootProof links are always accepted; keep pixieset.com while older galleries are still there.">
          <textarea className={FIELD} rows={3} value={form.gallery_domains} onChange={(e) => setForm((f) => ({ ...f, gallery_domains: e.target.value }))} data-testid="photo-settings-domains" /></Field>
        <Field label="Gallery ready in (days)" hint="How long after a session its gallery is due, unless the session type says otherwise.">
          <input className={FIELD} type="number" inputMode="numeric" min={1} max={120} value={form.default_delivery_days} onChange={(e) => setForm((f) => ({ ...f, default_delivery_days: e.target.value }))} data-testid="photo-settings-days" /></Field>
        <Field label="Remind customers before a gallery closes (days)" hint="A gallery with a closing date gets one reminder email this many days before it. 0 turns the reminder off.">
          <input className={FIELD} type="number" inputMode="numeric" min={0} max={60} value={form.expiry_reminder_days} onChange={(e) => setForm((f) => ({ ...f, expiry_reminder_days: e.target.value }))} data-testid="photo-settings-reminder-days" /></Field>
        <Field label="Session checklist" hint="One step per line. New sessions start with these; sessions already under way keep the list they started with.">
          <textarea className={FIELD} rows={6} value={form.checklist} onChange={(e) => setForm((f) => ({ ...f, checklist: e.target.value }))} data-testid="photo-settings-checklist" /></Field>
        <PremiumButton variant="orange" type="button" disabled={saving} onClick={save} data-testid="photo-settings-save">{saving ? "Saving…" : "Save settings"}</PremiumButton>
      </div>
    </AdminSection>
  );
}
