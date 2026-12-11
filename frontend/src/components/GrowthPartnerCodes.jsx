import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../lib/api";
import { cleanCode } from "../lib/referral";

/**
 * Settings → Growth → Partner codes. A vet, rescue, groomer or apartment
 * complex gets its own code and link (/?ref=CODE). New people who arrive by
 * it see the partner's name and the offer written here; the client record
 * and the inquiry show staff which partner sent them and what was promised.
 * The offer is honoured by staff at checkout — it never changes a price by itself.
 */
export function partnerLink(code, origin = typeof window !== "undefined" ? window.location.origin : "") {
  return `${origin}/?ref=${encodeURIComponent(code)}`;
}

const inputCls = "w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm focus:border-shSecondary outline-none";

export default function GrowthPartnerCodes() {
  const [rows, setRows] = useState(null);
  const [form, setForm] = useState({ name: "", code: "", offer: "" });
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api.get("/admin/growth/partners")
      .then((r) => setRows(r.data?.partners || []))
      .catch((e) => { setRows([]); toast.error(formatErr(e.response?.data?.detail) || "Couldn't load partner codes."); });
  }, []);
  useEffect(() => { load(); }, [load]);

  const add = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const { data } = await api.post("/admin/growth/partners", { ...form, code: cleanCode(form.code) || form.code });
      setRows((r) => [data, ...(r || [])]);
      setForm({ name: "", code: "", offer: "" });
      toast.success(`Partner code ${data.code} added`);
    } catch (ex) {
      toast.error(formatErr(ex.response?.data?.detail) || "Couldn't add that partner.");
    }
    setBusy(false);
  };

  const patch = async (row, body) => {
    try {
      const { data } = await api.patch(`/admin/growth/partners/${row.id}`, body);
      setRows((r) => r.map((x) => (x.id === row.id ? data : x)));
    } catch (ex) {
      toast.error(formatErr(ex.response?.data?.detail) || "Couldn't save that.");
    }
  };

  const copy = async (code) => {
    try { await navigator.clipboard.writeText(partnerLink(code)); toast.success("Link copied"); } catch { toast.error("Couldn't copy, select the link instead."); }
  };

  return (
    <div className="rounded-2xl border border-shBorder/60 bg-[var(--sh-card-base)] p-4 space-y-4" data-testid="growth-partners">
      <div>
        <h3 className="text-[15px] font-black text-shText">Partner codes</h3>
        <p className="text-[13px] text-shTextMuted">
          Give a vet, rescue, groomer or apartment complex their own link. People who arrive by it see a welcome with your offer,
          and their client record shows which partner sent them. Staff honour the offer at checkout; it never changes a price by itself.
        </p>
      </div>

      <form onSubmit={add} className="grid grid-cols-1 sm:grid-cols-[1fr_160px] gap-3" data-testid="growth-partner-form">
        <label className="text-[12px] font-black uppercase tracking-widest text-shTextMuted">Partner name
          <input required maxLength={80} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })}
                 placeholder="Valley Rescue" className={inputCls} data-testid="growth-partner-name" />
        </label>
        <label className="text-[12px] font-black uppercase tracking-widest text-shTextMuted">Code
          <input required maxLength={20} value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })}
                 placeholder="VALLEYRESCUE" className={inputCls} data-testid="growth-partner-code" />
        </label>
        <label className="sm:col-span-2 text-[12px] font-black uppercase tracking-widest text-shTextMuted">Offer for new clients (optional)
          <input maxLength={200} value={form.offer} onChange={(e) => setForm({ ...form, offer: e.target.value })}
                 placeholder="Adopted from Valley Rescue? Your first week of daycare is 50% off." className={inputCls} data-testid="growth-partner-offer" />
        </label>
        <button type="submit" disabled={busy} data-testid="growth-partner-add"
                className="sm:col-span-2 justify-self-start min-h-[44px] px-5 rounded-xl bg-shPrimary text-bgHeader text-[13px] font-black uppercase tracking-widest disabled:opacity-60">
          <i className="fas fa-plus mr-1.5" />Add partner
        </button>
      </form>

      {rows === null && <p className="text-[14px] text-shTextMuted">Loading…</p>}
      {rows && rows.length === 0 && <p className="text-[14px] text-shTextMuted" data-testid="growth-partners-empty">No partner codes yet.</p>}
      <div className="space-y-3">
        {(rows || []).map((p) => (
          <div key={p.id} className={`rounded-xl border border-shBorder/50 p-3 ${p.active ? "" : "opacity-60"}`} data-testid={`growth-partner-${p.code}`}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[15px] font-black text-shText">{p.name}</span>
              <span className="text-[11px] font-black tracking-widest px-2 py-0.5 rounded bg-shSurfaceRaised text-shText">{p.code}</span>
              {!p.active && <span className="text-[10px] font-black uppercase tracking-widest text-shTextMuted">switched off</span>}
              <span className="ml-auto text-[12px] text-shTextMuted" data-testid={`growth-partner-${p.code}-stats`}>
                {p.stats?.clients || 0} signed up · {p.stats?.booked || 0} booked · {p.stats?.visited || 0} visited
              </span>
            </div>
            {p.offer && <p className="text-[13px] text-shText mt-1"><i className="fas fa-gift text-shPrimary mr-1.5" />{p.offer}</p>}
            <div className="flex flex-wrap gap-2 mt-2">
              <input readOnly value={partnerLink(p.code)} onFocus={(e) => e.target.select()}
                     className="flex-1 min-w-[220px] bg-bgBase border border-bgHover rounded px-2 py-1.5 text-[12px] text-shTextMuted" />
              <button type="button" onClick={() => copy(p.code)} className="min-h-[36px] px-3 rounded-lg bg-shSurfaceRaised text-shText text-[11px] font-black uppercase tracking-widest">
                <i className="fas fa-copy mr-1" />Copy link
              </button>
              <button type="button" onClick={() => patch(p, { active: !p.active })} data-testid={`growth-partner-${p.code}-toggle`}
                      className="min-h-[36px] px-3 rounded-lg bg-shSurfaceRaised text-shTextMuted text-[11px] font-black uppercase tracking-widest">
                {p.active ? "Switch off" : "Switch on"}
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
