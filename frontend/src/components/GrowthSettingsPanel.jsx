import { useEffect, useState } from "react";
import GrowthPartnerCodes from "./GrowthPartnerCodes";

/**
 * Settings → Growth (New Clients). Saved as `settings.growth`; the server
 * clamps the days and trims the offer (backend domains/growth/settings.py).
 *
 * The offer line is the OWNER's words — the app never makes an offer up.
 * Left blank, the email simply invites them in.
 */
export const GROWTH_DEFAULTS = {
  inquiry_followup: { enabled: true, days_after: 4, offer_line: "" },
  event_followup: { enabled: true, days_after: 2, offer_line: "" },
};

const BLOCKS = [
  { key: "inquiry_followup", title: "Inquiry follow-up",
    body: "Someone filled in “Tell us about your dog” but hasn't booked anything. They get one friendly email inviting them to a free Meet & Greet." },
  { key: "event_followup", title: "Event & Photo Special follow-up",
    body: "New faces who came to an event or a Photo Special and aren't clients yet get one thank-you email inviting them back. Event guests only get it if they ticked “I’d like to hear about future events” when they signed up." },
];

export function mergeGrowth(stored) {
  const out = {};
  for (const [k, d] of Object.entries(GROWTH_DEFAULTS)) out[k] = { ...d, ...((stored || {})[k] || {}) };
  return out;
}

const inputCls = "w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm focus:border-shSecondary outline-none";

export default function GrowthSettingsPanel({ s, save, saving }) {
  const [draft, setDraft] = useState(() => mergeGrowth(s?.growth));
  useEffect(() => { setDraft(mergeGrowth(s?.growth)); }, [s?.growth]);

  const set = (block, field, value) => setDraft((d) => ({ ...d, [block]: { ...d[block], [field]: value } }));
  const onSave = () => save({ growth: draft });

  return (
    <div className="space-y-5" data-testid="growth-settings">
      <p className="text-[14px] text-shTextMuted">
        Each person gets a follow-up once, ever. Nobody who has booked, unsubscribed, or whose inquiry you closed gets one,
        and only people from the last week or so are considered, so switching this on never emails an old backlog.
        Every email has an Unsubscribe link and waits out Quiet Hours. Wording can be changed in Email Designer.
      </p>
      {BLOCKS.map((b) => (
        <div key={b.key} className="rounded-2xl border border-shBorder/60 bg-[var(--sh-card-base)] p-4 space-y-3" data-testid={`growth-${b.key}`}>
          <label className="flex items-start gap-3 cursor-pointer">
            <input type="checkbox" checked={!!draft[b.key].enabled} onChange={(e) => set(b.key, "enabled", e.target.checked)}
                   className="w-5 h-5 mt-0.5 accent-shPrimary" data-testid={`growth-${b.key}-enabled`} />
            <span>
              <span className="block text-[15px] font-black text-shText">{b.title}</span>
              <span className="block text-[13px] text-shTextMuted">{b.body}</span>
            </span>
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-[160px_1fr] gap-3">
            <label className="text-[12px] font-black uppercase tracking-widest text-shTextMuted">
              Days to wait
              <input type="number" min={1} max={30} value={draft[b.key].days_after}
                     onChange={(e) => set(b.key, "days_after", e.target.value)} className={inputCls}
                     data-testid={`growth-${b.key}-days`} />
            </label>
            <label className="text-[12px] font-black uppercase tracking-widest text-shTextMuted">
              Offer line (optional)
              <input type="text" maxLength={300} value={draft[b.key].offer_line} placeholder="e.g. Your dog's first daycare day is on us."
                     onChange={(e) => set(b.key, "offer_line", e.target.value)} className={inputCls}
                     data-testid={`growth-${b.key}-offer`} />
            </label>
          </div>
        </div>
      ))}
      <button type="button" onClick={onSave} disabled={saving} data-testid="growth-save"
              className="min-h-[44px] px-5 rounded-xl bg-shPrimary text-bgHeader text-[13px] font-black uppercase tracking-widest disabled:opacity-60">
        {saving ? "Saving…" : "Save"}
      </button>
      <GrowthPartnerCodes />
    </div>
  );
}
