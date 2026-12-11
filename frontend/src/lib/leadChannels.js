import { useEffect, useState } from "react";
import { api } from "./api";

/* "How did you hear about us?" — one list for every public form, from the
 * server (backend domains/growth/attribution.LEAD_CHANNELS). The fallback
 * only shows if that request fails, so the question never disappears. */
export const FALLBACK_LEAD_CHANNELS = [
  { key: "google", label: "Google search / Maps" },
  { key: "facebook", label: "Facebook" },
  { key: "instagram", label: "Instagram" },
  { key: "friend", label: "A friend or family member" },
  { key: "event", label: "One of our events" },
  { key: "drive_by", label: "Drove or walked by" },
  { key: "flyer", label: "Flyer or poster" },
  { key: "local_business", label: "Another local business" },
  { key: "other", label: "Other" },
];

let _cache = null;
export function useLeadChannels() {
  const [list, setList] = useState(_cache || FALLBACK_LEAD_CHANNELS);
  useEffect(() => {
    if (_cache) return undefined;
    let alive = true;
    api.get("/public/lead-channels")
      .then((r) => { const c = r.data?.channels; if (Array.isArray(c) && c.length) { _cache = c; if (alive) setList(c); } })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  return list;
}

/** The select every form uses. `value` is a channel key or "". */
export function LeadChannelSelect({ value, onChange, className = "", testid = "lead-channel", label = "How did you hear about us?" }) {
  const list = useLeadChannels();
  return (
    <label className="block">
      <span className="text-[12px] font-black uppercase tracking-widest text-gray-400">{label} <span className="normal-case tracking-normal font-normal text-gray-500">(optional)</span></span>
      <select value={value || ""} onChange={(e) => onChange(e.target.value)} data-testid={testid}
              className={className || "w-full mt-1 bg-bgBase border border-bgHover rounded p-2.5 text-white text-sm focus:border-shGreen outline-none"}>
        <option value="">Choose one…</option>
        {list.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
      </select>
    </label>
  );
}
