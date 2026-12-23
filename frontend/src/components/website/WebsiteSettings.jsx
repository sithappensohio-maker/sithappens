import { useEffect, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import PremiumButton from "../premium/PremiumButton";
import { INPUT, LABEL, PhotoPicker } from "./WebsiteFields";

/* Website-wide settings: its address, where booking buttons go, how closed
 * days read, which service rows are "the" daycare day and boarding night,
 * search-engine verification, the launch switch, and old-address redirects. */

export default function WebsiteSettings({ onSaved }) {
  const [cfg, setCfg] = useState(null);
  const [services, setServices] = useState([]);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    api.get("/admin/website/config").then((r) => setCfg(r.data)).catch((e) => setErr(formatErr(e.response?.data?.detail) || "Couldn't load."));
    api.get("/services").then((r) => setServices((r.data || []).filter((s) => ["daycare", "boarding"].includes(s.service_type) && s.active !== false))).catch(() => {});
  }, []);

  if (!cfg) return <p className="text-[13px] text-shTextMuted">{err || "Loading…"}</p>;
  const set = (patch) => setCfg((c) => ({ ...c, ...patch }));
  const redirects = cfg.redirects || [];
  const setRedirect = (i, patch) => set({ redirects: redirects.map((r, n) => (n === i ? { ...r, ...patch } : r)) });

  const save = async () => {
    setSaving(true); setErr("");
    const body = {
      canonical_base_url: cfg.canonical_base_url, booking_base_url: cfg.booking_base_url,
      hours_note: cfg.hours_note || "", closed_day_label: cfg.closed_day_label || "",
      price_services: { daycare: cfg.price_services?.daycare || null, boarding: cfg.price_services?.boarding || null },
      google_site_verification: cfg.google_site_verification || "", bing_site_verification: cfg.bing_site_verification || "",
      default_og_image_id: cfg.default_og_image_id || null, site_noindex: !!cfg.site_noindex,
      redirects: redirects.filter((r) => r.from || r.to),
    };
    try { setCfg((await api.put("/admin/website/config", body)).data); toast.success("Website settings saved"); onSaved?.(); }
    catch (e) { const m = formatErr(e.response?.data?.detail) || "Couldn't save."; setErr(m); toast.error(m); }
    setSaving(false);
  };

  const pick = (kind) => (
    <div>
      <label htmlFor={`wsc-${kind}`} className={LABEL}>{kind === "daycare" ? "Daycare day price comes from" : "Boarding night price comes from"}</label>
      <select id={`wsc-${kind}`} className={INPUT} value={cfg.price_services?.[kind] || ""}
              onChange={(e) => set({ price_services: { ...(cfg.price_services || {}), [kind]: e.target.value || null } })}>
        <option value="">Automatic (the standard {kind} service)</option>
        {services.filter((s) => s.service_type === kind).map((s) => <option key={s.id} value={s.id}>{s.name} (${s.base_price})</option>)}
      </select>
    </div>
  );

  return (
    <div className="space-y-4" data-testid="website-settings">
      <section className={`rounded-lg p-3 border ${cfg.site_noindex ? "border-amber-500/50 bg-amber-500/10" : "border-emerald-500/40 bg-emerald-500/10"}`}>
        <label className="flex items-start gap-2 text-[14px] text-shText">
          <input type="checkbox" className="mt-1" checked={!cfg.site_noindex} onChange={(e) => set({ site_noindex: !e.target.checked })} data-testid="website-settings-indexable" />
          <span><b>Let search engines list the website</b><br />
            <span className="text-[12px] text-shTextMuted">Leave this off until launch day. While it is off, Google is asked not to list any page, so a preview can't show up in search results.</span></span>
        </label>
      </section>

      <section className="border border-shBorder rounded-lg p-3 grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div><label htmlFor="wsc-canon" className={LABEL}>Website address</label>
          <input id="wsc-canon" className={INPUT} value={cfg.canonical_base_url} onChange={(e) => set({ canonical_base_url: e.target.value })} data-testid="website-settings-canonical" />
          <p className="text-[11px] text-shTextMuted mt-1">Keep the www. Google already knows the site by that address.</p></div>
        <div><label htmlFor="wsc-book" className={LABEL}>Booking buttons go to</label>
          <input id="wsc-book" className={INPUT} value={cfg.booking_base_url} onChange={(e) => set({ booking_base_url: e.target.value })} /></div>
        <div><label htmlFor="wsc-closed" className={LABEL}>How a closed day reads</label>
          <input id="wsc-closed" className={INPUT} maxLength={40} value={cfg.closed_day_label || ""} onChange={(e) => set({ closed_day_label: e.target.value })} placeholder="Closed" /></div>
        <div><label htmlFor="wsc-note" className={LABEL}>Note under the hours</label>
          <input id="wsc-note" className={INPUT} maxLength={120} value={cfg.hours_note || ""} onChange={(e) => set({ hours_note: e.target.value })} placeholder="Weekends by appointment" /></div>
        {pick("daycare")}
        {pick("boarding")}
      </section>

      <section className="border border-shBorder rounded-lg p-3 grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div><label htmlFor="wsc-g" className={LABEL}>Google Search Console code</label>
          <input id="wsc-g" className={INPUT} value={cfg.google_site_verification || ""} onChange={(e) => set({ google_site_verification: e.target.value.trim() })} placeholder="Only the code, not the whole tag" /></div>
        <div><label htmlFor="wsc-b" className={LABEL}>Bing Webmaster code</label>
          <input id="wsc-b" className={INPUT} value={cfg.bing_site_verification || ""} onChange={(e) => set({ bing_site_verification: e.target.value.trim() })} /></div>
        <div className="sm:col-span-2"><PhotoPicker value={cfg.default_og_image_id} onChange={(id) => set({ default_og_image_id: id })} testid="website-settings-og" />
          <p className="text-[11px] text-shTextMuted mt-1">The picture shown when a page is shared on Facebook or in a text, if the page has none of its own.</p></div>
      </section>

      <section className="border border-shBorder rounded-lg p-3 space-y-2" data-testid="website-redirects">
        <h3 className="text-[13px] font-black uppercase tracking-widest text-shText">Old addresses</h3>
        <p className="text-[12px] text-shTextMuted">Links to the old website keep working: each old address sends visitors (and Google) to its new home. A trailing /* covers everything under it.</p>
        {redirects.map((r, i) => (
          <div key={i} className="grid grid-cols-[1fr_auto_1fr_auto] gap-2 items-center">
            <input aria-label={`Old address ${i + 1}`} className={INPUT} value={r.from} onChange={(e) => setRedirect(i, { from: e.target.value.trim() })} placeholder="/old-page" />
            <i className="fas fa-arrow-right text-shTextMuted" />
            <input aria-label={`New address ${i + 1}`} className={INPUT} value={r.to} onChange={(e) => setRedirect(i, { to: e.target.value.trim() })} placeholder="/new-page or https://…" />
            <button type="button" aria-label={`Remove redirect ${i + 1}`} onClick={() => set({ redirects: redirects.filter((_, n) => n !== i) })} className="text-shTextMuted hover:text-red-300 min-h-[44px] px-2"><i className="fas fa-trash" /></button>
          </div>
        ))}
        <button type="button" onClick={() => set({ redirects: [...redirects, { from: "", to: "", permanent: true }] })}
                className="text-[12px] font-black uppercase tracking-widest text-shSecondary min-h-[44px]" data-testid="website-redirect-add">
          <i className="fas fa-plus mr-1" />Add old address
        </button>
      </section>

      {err && <p className="text-[13px] text-red-300 bg-red-500/10 rounded p-3 font-bold" role="alert" data-testid="website-settings-error">{err}</p>}
      <div className="flex justify-end">
        <PremiumButton type="button" onClick={save} disabled={saving} data-testid="website-settings-save">{saving ? "Saving…" : "Save settings"}</PremiumButton>
      </div>
    </div>
  );
}
