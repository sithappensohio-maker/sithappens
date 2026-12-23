import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import { useConfirm } from "../../lib/useConfirm";
import PremiumButton from "../premium/PremiumButton";
import StatusBadge from "../premium/StatusBadge";
import { INPUT, LABEL, LinkInput } from "./WebsiteFields";

/* Short dated announcements across the top of the website ("Holiday boarding
 * is filling up"). Separate from client-portal Announcements, which email
 * clients and track who read them. */

const EMPTY = { message: "", link_label: "", link_href: "", tone: "info", starts_on: "", ends_on: "", pages: [], active: true };

function BannerForm({ initial, pages, onSaved, onCancel }) {
  const [b, setB] = useState({ ...EMPTY, ...initial, starts_on: initial?.starts_on || "", ends_on: initial?.ends_on || "" });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const set = (patch) => setB((x) => ({ ...x, ...patch }));
  const save = async (e) => {
    e.preventDefault();
    setSaving(true); setErr("");
    const body = { ...b, starts_on: b.starts_on || null, ends_on: b.ends_on || null };
    delete body.id; delete body.created_at; delete body.created_by; delete body.updated_at; delete body.updated_by; delete body.showing_now;
    try {
      const r = initial?.id ? await api.put(`/admin/website/banners/${initial.id}`, body) : await api.post("/admin/website/banners", body);
      toast.success("Banner saved"); onSaved(r.data);
    } catch (e2) { setErr(formatErr(e2.response?.data?.detail) || "Couldn't save."); }
    setSaving(false);
  };
  return (
    <form onSubmit={save} className="border border-shBorder rounded-lg p-3 space-y-3" data-testid="website-banner-form">
      <div>
        <label htmlFor="wb-msg" className={LABEL}>Message</label>
        <input id="wb-msg" value={b.message} maxLength={200} onChange={(e) => set({ message: e.target.value })} className={INPUT} required data-testid="website-banner-message" />
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div><label htmlFor="wb-start" className={LABEL}>Show from</label>
          <input id="wb-start" type="date" value={b.starts_on} onChange={(e) => set({ starts_on: e.target.value })} className={INPUT} data-testid="website-banner-start" /></div>
        <div><label htmlFor="wb-end" className={LABEL}>Until (last day)</label>
          <input id="wb-end" type="date" value={b.ends_on} onChange={(e) => set({ ends_on: e.target.value })} className={INPUT} data-testid="website-banner-end" /></div>
        <div><label htmlFor="wb-tone" className={LABEL}>Style</label>
          <select id="wb-tone" value={b.tone} onChange={(e) => set({ tone: e.target.value })} className={INPUT}>
            <option value="info">Information</option><option value="alert">Important</option><option value="celebrate">Celebration</option>
          </select></div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div><label htmlFor="wb-link-label" className={LABEL}>Link text (optional)</label>
          <input id="wb-link-label" value={b.link_label} maxLength={40} onChange={(e) => set({ link_label: e.target.value })} className={INPUT} /></div>
        <div><label htmlFor="wb-link" className={LABEL}>Link goes to</label>
          <LinkInput id="wb-link" value={b.link_href} onChange={(link_href) => set({ link_href })} /></div>
      </div>
      <fieldset>
        <legend className={LABEL}>Pages (none ticked = every page)</legend>
        <div className="flex flex-wrap gap-3">
          {pages.map((p) => (
            <label key={p.key} className="flex items-center gap-1 text-[13px] text-shText min-h-[32px]">
              <input type="checkbox" checked={b.pages.includes(p.key)}
                     onChange={(e) => set({ pages: e.target.checked ? [...b.pages, p.key] : b.pages.filter((k) => k !== p.key) })} />{p.label}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="flex items-center gap-2 text-[13px] text-shText"><input type="checkbox" checked={b.active} onChange={(e) => set({ active: e.target.checked })} />Turned on</label>
      {err && <p className="text-[13px] text-red-300" role="alert" data-testid="website-banner-error">{err}</p>}
      <div className="flex justify-end gap-2">
        <PremiumButton variant="ghost" type="button" onClick={onCancel}>Cancel</PremiumButton>
        <PremiumButton type="submit" disabled={saving} data-testid="website-banner-save">{saving ? "Saving…" : "Save banner"}</PremiumButton>
      </div>
    </form>
  );
}

export default function WebsiteBanners({ pages = [] }) {
  const [rows, setRows] = useState(null);
  const [editing, setEditing] = useState(null);   // null | {} (new) | banner
  const confirm = useConfirm();
  const load = useCallback(() => {
    api.get("/admin/website/banners").then((r) => setRows(r.data?.banners || [])).catch(() => setRows([]));
  }, []);
  useEffect(() => { load(); }, [load]);
  const remove = async (b) => {
    if (!(await confirm({ title: "Delete this banner?", tone: "danger", confirmText: "Delete", body: b.message }))) return;
    try { await api.delete(`/admin/website/banners/${b.id}`); load(); }
    catch (e) { toast.error(formatErr(e.response?.data?.detail) || "Couldn't delete."); }
  };
  const pageLabel = (k) => pages.find((p) => p.key === k)?.label || k;
  return (
    <div className="space-y-3" data-testid="website-banners">
      {editing ? <BannerForm initial={editing} pages={pages} onCancel={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />
        : <PremiumButton type="button" onClick={() => setEditing({})} data-testid="website-banner-new"><i className="fas fa-plus" />New banner</PremiumButton>}
      {!rows ? <p className="text-shTextMuted text-[13px]">Loading…</p>
        : rows.length === 0 ? <p className="text-shTextMuted text-[13px]">No banners.</p>
          : (
            <ul className="divide-y divide-shBorder border border-shBorder rounded-lg">
              {rows.map((b) => (
                <li key={b.id} className="p-3 flex flex-wrap items-center gap-2 justify-between" data-testid={`website-banner-${b.id}`}>
                  <div className="min-w-0">
                    <p className="text-[14px] text-shText font-bold">{b.message}</p>
                    <p className="text-[12px] text-shTextMuted">
                      {b.starts_on || "now"} → {b.ends_on || "no end date"} · {b.pages?.length ? b.pages.map(pageLabel).join(", ") : "every page"}
                    </p>
                  </div>
                  <span className="flex items-center gap-2">
                    {b.showing_now ? <StatusBadge tone="success">Showing now</StatusBadge> : <StatusBadge tone="info">Not showing</StatusBadge>}
                    <PremiumButton variant="secondary" type="button" onClick={() => setEditing(b)}>Edit</PremiumButton>
                    <PremiumButton variant="ghost" type="button" onClick={() => remove(b)} aria-label="Delete banner"><i className="fas fa-trash" /></PremiumButton>
                  </span>
                </li>
              ))}
            </ul>
          )}
    </div>
  );
}
