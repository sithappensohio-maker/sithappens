import { useState } from "react";

/* Settings → Capacity: how many dogs daycare takes a day and boarding takes a
 * night. Kennel names are NOT edited here: there is one kennel list, the
 * Kennel Board's, and the staff booking form reads it too (owner decision
 * 2026-12-02). This panel used to keep a second list that never matched. */

function Field({ label, value, onChange, testId }) {
  return (
    <div>
      <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">{label}</label>
      <input type="number" value={value} onChange={(e) => onChange(e.target.value)} data-testid={testId}
             className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm focus:border-shSecondary outline-none" />
    </div>
  );
}

export default function CapacityPanel({ s, save, saving }) {
  const [dcCap, setDcCap] = useState(s.daycare_capacity);
  const [bdCap, setBdCap] = useState(s.boarding_capacity);
  const kennels = Array.isArray(s.kennels) ? s.kennels : [];
  const openKennelBoard = () => window.dispatchEvent(new CustomEvent("sh:nav", { detail: "kennel" }));

  return (
    <div className="space-y-6" data-testid="capacity-panel">
      <div className="grid grid-cols-2 gap-4">
        <Field label="Daycare Daily Capacity" value={dcCap} onChange={(v) => setDcCap(parseInt(v) || 0)} testId="daycare-cap" />
        <Field label="Boarding Nightly Capacity" value={bdCap} onChange={(v) => setBdCap(parseInt(v) || 0)} testId="boarding-cap" />
      </div>

      <div data-testid="capacity-kennels">
        <h4 className="text-xs font-black text-shSecondary uppercase tracking-widest">Kennels</h4>
        <p className="text-[15px] text-shTextMuted mt-1">
          Kennel names are edited on the Kennel Board, under Labels. The same list fills the Kennel dropdown when staff book a boarding stay.
        </p>
        {kennels.length > 0 && (
          <p className="text-[14px] text-shText mt-2 break-words" data-testid="capacity-kennel-names">{kennels.join(" · ")}</p>
        )}
        <button type="button" onClick={openKennelBoard} data-testid="capacity-open-kennel-board"
                className="mt-3 px-4 py-2 rounded border border-shBorder text-[13px] font-black uppercase tracking-widest text-shTextMuted hover:border-shSecondary hover:text-shSecondary">
          <i className="fas fa-warehouse mr-2" />Open the Kennel Board
        </button>
      </div>

      <div className="flex justify-end pt-4 border-t border-shBorder">
        <button onClick={() => save({ daycare_capacity: dcCap, boarding_capacity: bdCap })} disabled={saving} data-testid="save-settings"
                className="bg-shPrimary text-bgHeader px-8 py-3 rounded font-black text-[14px] uppercase tracking-widest shadow-xl disabled:opacity-50">
          {saving ? "Saving…" : "Save Changes"}
        </button>
      </div>
    </div>
  );
}
