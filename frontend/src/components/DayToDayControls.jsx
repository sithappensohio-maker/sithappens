// ───────────────────────────────────────────────────────────────────────
// Day-to-day operator settings, stored under `settings.day_to_day`.
//
// Six groups, each shown on its own Settings card: money rules, holiday and
// peak-season pricing, booking limits, email timing, the Shop loyalty
// discount, and vaccine rules. With no `section` it renders the read-only
// Operator Quick Controls hub instead.
//
// EVERY field here changes something in the app. The settings audit of
// 2026-12-02 removed the ones that didn't: the whole "Portal & UI Polish",
// "Service Operational Defaults" and "Finance Defaults" groups, the
// cancellation-fee tiers, and 31 fields that were shown greyed out as "Not
// enforced by the app yet". A setting that looks live and does nothing is
// worse than no setting, so nothing goes back in here until it works.
//
// Writes back through
// `set(section, key, value)` -> `setD2d({ ...d2d, [section]: { ...old, [key]: value } })`.
// ───────────────────────────────────────────────────────────────────────
import { QUIET_HOURS_HINT, asTimeValue } from "../lib/quietHours";
import { VAX_KEYS, VAX_OPTIONS } from "../lib/vaccineOptions";

const Field = ({ label, type = "text", value, onChange, hint, testId, options, placeholder }) => {
  if (type === "select") {
    return (
      <label className="block">
        <span className="block text-[12px] font-black text-shTextMuted uppercase tracking-widest mb-1">{label}</span>
        <select value={value ?? ""} onChange={(e) => onChange(e.target.value)} data-testid={testId}
                className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
          {(options || []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
        {hint && <span className="block text-[11px] text-shTextMuted mt-1">{hint}</span>}
      </label>
    );
  }
  if (type === "toggle") {
    return (
      <label className="flex items-start gap-3 cursor-pointer py-1">
        <input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)}
               data-testid={testId} className="accent-shPrimary w-4 h-4 mt-0.5 shrink-0" />
        <span className="min-w-0">
          <span className="block text-[14px] font-black uppercase tracking-widest text-shTextMuted">{label}</span>
          {hint && <span className="block text-[11px] text-shTextMuted normal-case font-normal mt-0.5">{hint}</span>}
        </span>
      </label>
    );
  }
  const isNum = type === "number";
  return (
    <label className="block">
      <span className="block text-[12px] font-black text-shTextMuted uppercase tracking-widest mb-1">{label}</span>
      <input type={type} value={value ?? ""}
             placeholder={placeholder || ""}
             onChange={(e) => onChange(isNum ? (e.target.value === "" ? "" : parseFloat(e.target.value)) : e.target.value)}
             data-testid={testId}
             className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
      {hint && <span className="block text-[11px] text-shTextMuted mt-1">{hint}</span>}
    </label>
  );
};

const Sub = ({ id, children }) => (
  <div className="bg-[var(--sh-card-base)]/40 border border-shBorder rounded-lg overflow-hidden" data-testid={`d2d-sub-${id}`}>
    <div className="p-4 space-y-4">{children}</div>
  </div>
);

// A surcharge is typed as a multiplier of the normal price. Said once, above the rows.
const MULTIPLIER_HELP = "The last box is what the price is multiplied by: 1.25 = 25% more, 1.5 = 50% more, 2 = double.";
const rowHeader = "text-[10px] font-black uppercase tracking-widest text-shTextMuted";

export default function DayToDayControls({ d2d, setD2d, section }) {
  const v = d2d || {};
  const set = (sec, key, val) =>
    setD2d({ ...v, [sec]: { ...(v[sec] || {}), [key]: val } });

  // With no `section`: the read-only Operator Quick Controls hub.
  if (!section) return <OperatorQuickControls d2d={v} />;

  const m = v.money || {};
  const s = v.seasonal || {};
  const g = v.guardrails || {};
  const c = v.comms || {};
  const l = v.loyalty || {};
  const co = v.compliance || {};

  const addHolidaySurcharge = () =>
    set("seasonal", "holiday_surcharges", [...(s.holiday_surcharges || []), { date: "", multiplier: 1.5, label: "" }]);
  const updateHoliday = (idx, key, val) =>
    set("seasonal", "holiday_surcharges", (s.holiday_surcharges || []).map((h, i) => i === idx ? { ...h, [key]: val } : h));
  const removeHoliday = (idx) => set("seasonal", "holiday_surcharges", (s.holiday_surcharges || []).filter((_, i) => i !== idx));

  const addPeak = () => set("seasonal", "peak_season_ranges", [...(s.peak_season_ranges || []), { start: "", end: "", multiplier: 1.25, label: "" }]);
  const updatePeak = (idx, key, val) => set("seasonal", "peak_season_ranges", (s.peak_season_ranges || []).map((p, i) => i === idx ? { ...p, [key]: val } : p));
  const removePeak = (idx) => set("seasonal", "peak_season_ranges", (s.peak_season_ranges || []).filter((_, i) => i !== idx));

  return (
    <div className="space-y-3" data-testid="day-to-day-controls">
      {/* MONEY ───────────────────────────────────────────────── */}
      {section === "money" && (
      <Sub id="money">
        <Field label="Show tipping prompt at checkout" type="toggle" value={m.tipping_enabled}
               onChange={(val) => set("money", "tipping_enabled", val)} testId="d2d-tipping-enabled"
               hint="Adds a tip step to the checkout with quick-pick percentages." />
        <Field label="Tip percentages offered (comma-separated)" value={(m.tip_presets_pct || []).join(",")}
               onChange={(val) => set("money", "tip_presets_pct", val.split(",").map(x => parseFloat(x.trim())).filter(x => !isNaN(x)))}
               testId="d2d-tip-presets" hint="Example: 15,18,20" placeholder="15,18,20" />
        <Field label="Allow a custom tip amount" type="toggle" value={m.tip_allow_custom !== false}
               onChange={(val) => set("money", "tip_allow_custom", val)} testId="d2d-tip-custom"
               hint="Off = only the percentages above, no typed-in amount." />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Daycare late pickup fee ($ per 15 min)" type="number" value={m.late_pickup_fee_per_15min}
                 onChange={(val) => set("money", "late_pickup_fee_per_15min", val)} testId="d2d-late-fee"
                 hint="Daycare only: per 15 minutes past the pickup time on the booking. 0 = off. Boarding uses its own pickup rule in Stay Pricing & Discounts." />
          <Field label="Daycare late pickup grace minutes" type="number" value={m.late_pickup_grace_min}
                 onChange={(val) => set("money", "late_pickup_grace_min", val)} testId="d2d-late-grace"
                 hint="No daycare late fee within this many minutes of the pickup time." />
        </div>
        <Field label="Refuse new client bookings when they owe more than ($)" type="number" value={m.auto_decline_if_balance_over}
               onChange={(val) => set("money", "auto_decline_if_balance_over", val)} testId="d2d-auto-decline"
               hint="0 = off. A client over this amount is asked to pay their balance before booking online. Staff can still book for them." />
        <Field label="Round the service price to a whole dollar at checkout" type="toggle" value={m.round_to_dollar}
               onChange={(val) => set("money", "round_to_dollar", val)} testId="d2d-round"
               hint="Rounds the service price on a booking checkout. Add-ons, sales tax, the Register and the Shop are not rounded." />
      </Sub>
      )}

      {/* SEASONAL ─────────────────────────────────────────────── */}
      {section === "seasonal" && (
      <Sub id="seasonal">
        <p className="text-[12px] text-shTextMuted" data-testid="d2d-multiplier-help">
          Surcharges are added at checkout. {MULTIPLIER_HELP}
        </p>
        <div>
          <div className="flex items-center justify-between mb-2">
            <span className="text-[13px] font-black uppercase tracking-widest text-shTextMuted">Holiday surcharges</span>
            <button type="button" onClick={addHolidaySurcharge} data-testid="d2d-holiday-add"
                    className="text-[12px] font-black uppercase tracking-widest text-shPrimary hover:text-shText">+ Holiday</button>
          </div>
          <p className="text-[11px] text-shTextMuted mb-2">A holiday on any night of a boarding stay applies to the whole stay.</p>
          <div className="space-y-2">
            {(s.holiday_surcharges || []).length > 0 && (
              <div className="grid grid-cols-12 gap-2 px-2">
                <span className={`col-span-3 ${rowHeader}`}>Date</span>
                <span className={`col-span-5 ${rowHeader}`}>Name</span>
                <span className={`col-span-3 ${rowHeader}`}>Multiply price by</span>
              </div>
            )}
            {(s.holiday_surcharges || []).map((h, i) => (
              <div key={i} className="grid grid-cols-12 gap-2 bg-[var(--sh-card-base)]/40 rounded p-2 border border-shBorder" data-testid={`d2d-holiday-row-${i}`}>
                <input type="date" value={h.date || ""} onChange={(e) => updateHoliday(i, "date", e.target.value)} aria-label="Holiday date"
                       className="col-span-3 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                <input type="text" placeholder="Name (e.g. Christmas)" value={h.label || ""} onChange={(e) => updateHoliday(i, "label", e.target.value)} aria-label="Holiday name"
                       className="col-span-5 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                <input type="number" step="0.05" placeholder="1.5" value={h.multiplier ?? ""} onChange={(e) => updateHoliday(i, "multiplier", parseFloat(e.target.value))} aria-label="Multiply price by"
                       className="col-span-3 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                <button type="button" onClick={() => removeHoliday(i)} className="col-span-1 text-red-400 hover:text-red-300" aria-label="Remove holiday">
                  <i className="fas fa-trash text-sm" />
                </button>
              </div>
            ))}
            {(s.holiday_surcharges || []).length === 0 && <p className="text-[12px] text-shTextMuted italic">No holidays yet — click + to add one.</p>}
          </div>
        </div>
        <div>
          <div className="flex items-center justify-between mb-2">
            <span className="text-[13px] font-black uppercase tracking-widest text-shTextMuted">Peak season ranges</span>
            <button type="button" onClick={addPeak} data-testid="d2d-peak-add"
                    className="text-[12px] font-black uppercase tracking-widest text-shPrimary hover:text-shText">+ Range</button>
          </div>
          <p className="text-[11px] text-shTextMuted mb-2">Only the nights inside the range are charged more.</p>
          <div className="space-y-2">
            {(s.peak_season_ranges || []).length > 0 && (
              <div className="grid grid-cols-12 gap-2 px-2">
                <span className={`col-span-3 ${rowHeader}`}>First day</span>
                <span className={`col-span-3 ${rowHeader}`}>Last day</span>
                <span className={`col-span-3 ${rowHeader}`}>Name</span>
                <span className={`col-span-2 ${rowHeader}`}>Multiply by</span>
              </div>
            )}
            {(s.peak_season_ranges || []).map((p, i) => (
              <div key={i} className="grid grid-cols-12 gap-2 bg-[var(--sh-card-base)]/40 rounded p-2 border border-shBorder" data-testid={`d2d-peak-row-${i}`}>
                <input type="date" value={p.start || ""} onChange={(e) => updatePeak(i, "start", e.target.value)} aria-label="First day"
                       className="col-span-3 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                <input type="date" value={p.end || ""} onChange={(e) => updatePeak(i, "end", e.target.value)} aria-label="Last day"
                       className="col-span-3 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                <input type="text" placeholder="Name" value={p.label || ""} onChange={(e) => updatePeak(i, "label", e.target.value)} aria-label="Season name"
                       className="col-span-3 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                <input type="number" step="0.05" placeholder="1.25" value={p.multiplier ?? ""} onChange={(e) => updatePeak(i, "multiplier", parseFloat(e.target.value))} aria-label="Multiply price by"
                       className="col-span-2 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                <button type="button" onClick={() => removePeak(i)} className="col-span-1 text-red-400 hover:text-red-300" aria-label="Remove range">
                  <i className="fas fa-trash text-sm" />
                </button>
                {(!p.start || !p.end) && (
                  <p className="col-span-12 text-[12px] text-amber-300 normal-case" data-testid={`d2d-peak-incomplete-${i}`}>
                    Add a start and an end date. Until both are set, this range is ignored.
                  </p>
                )}
              </div>
            ))}
            {(s.peak_season_ranges || []).length === 0 && <p className="text-[12px] text-shTextMuted italic">No peak ranges yet — click + to add one.</p>}
          </div>
        </div>
      </Sub>
      )}

      {/* BOOKING LIMITS ──────────────────────────────────────── */}
      {section === "guardrails" && (
      <Sub id="guardrails">
        <div className="text-[12px] text-shTextMuted space-y-1" data-testid="d2d-guardrails-order">
          <p>These limits apply to every service. Staff are held to them too, unless they tick &ldquo;Override&rdquo; on the booking form.</p>
          <p>
            <b className="text-shText">Same-day and minimum notice are also set per service in Booking Flow Controls.</b> A
            service with its own setting there uses that and ignores the one here. Otherwise both this page and the
            service&apos;s category must allow the booking, so the stricter one wins.
          </p>
        </div>
        <Field label="Allow same-day bookings" type="toggle" value={g.same_day_booking_allowed}
               onChange={(val) => set("guardrails", "same_day_booking_allowed", val)} testId="d2d-sameday"
               hint="Off blocks booking for today on any service that has no same-day setting of its own. On still needs the service's category to allow same-day in Booking Flow Controls." />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Minimum notice for a booking (hours)" type="number" value={g.min_advance_booking_hours}
                 onChange={(val) => set("guardrails", "min_advance_booking_hours", val)} testId="d2d-min-adv"
                 hint="0 = off. Skipped for a service that has its own minimum notice in Booking Flow Controls." />
          <Field label="Minimum notice for a weekend booking (hours)" type="number" value={g.weekend_lead_time_hours}
                 onChange={(val) => set("guardrails", "weekend_lead_time_hours", val)} testId="d2d-wknd-lead"
                 hint="0 = off. A separate minimum for Saturday and Sunday bookings." />
          <Field label="Max bookings per dog per day" type="number" value={g.max_bookings_per_client_per_day}
                 onChange={(val) => set("guardrails", "max_bookings_per_client_per_day", val)} testId="d2d-max-bkpd"
                 hint="0 = unlimited. Each dog is counted on its own, so a family with two dogs isn't blocked." />
          <Field label="Longest boarding stay (nights)" type="number" value={g.max_consecutive_boarding_nights}
                 onChange={(val) => set("guardrails", "max_consecutive_boarding_nights", val)} testId="d2d-max-bnights"
                 hint="0 = unlimited." />
          <Field label="Max dogs per kennel" type="number" value={g.max_dogs_per_kennel}
                 onChange={(val) => set("guardrails", "max_dogs_per_kennel", val)} testId="d2d-max-kennel"
                 hint="Checked when a kennel is picked on a boarding booking." />
          <Field label="Warn when there are more than this many dogs per staff member" type="number" value={g.staff_dog_ratio_warn_at}
                 onChange={(val) => set("guardrails", "staff_dog_ratio_warn_at", val)} testId="d2d-ratio"
                 hint="A warning on the Staff screen and at end of day. It never blocks a booking." />
        </div>
        <Field label="Refuse bookings for dogs with missing or expired vaccines" type="toggle" value={g.block_bookings_if_vaccines_expired}
               onChange={(val) => set("guardrails", "block_bookings_if_vaccines_expired", val)} testId="d2d-block-vax"
               hint="Off turns off every vaccine check at booking, including the certificate requirement in Vaccine Rules." />
      </Sub>
      )}

      {/* EMAIL TIMING ────────────────────────────────────────── */}
      {section === "comms" && (
      <Sub id="comms">
        <Field label="Send appointment reminder emails" type="toggle" value={c.appointment_reminder_enabled}
               onChange={(val) => set("comms", "appointment_reminder_enabled", val)} testId="d2d-rmd-enabled"
               hint="For timed appointments: training, grooming, photography, Meet & Greets and video sessions. Not daycare or boarding." />
        <Field label="Send the reminder this many hours ahead" type="number" value={c.reminder_email_hours_before}
               onChange={(val) => set("comms", "reminder_email_hours_before", val)} testId="d2d-rmd-hours"
               hint="Reminders go out once a day, so this is rounded to whole days: 24 = the day before, 48 = two days before." />
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
          <Field label="Quiet hours on" type="toggle" value={c.quiet_hours_enabled}
                 onChange={(val) => set("comms", "quiet_hours_enabled", val)} testId="d2d-quiet-en" />
          <Field label="Quiet hours start" type="time" value={asTimeValue(c.quiet_hours_start)}
                 onChange={(val) => set("comms", "quiet_hours_start", val)} testId="d2d-quiet-start" placeholder="21:00" />
          <Field label="Quiet hours end" type="time" value={asTimeValue(c.quiet_hours_end)}
                 onChange={(val) => set("comms", "quiet_hours_end", val)} testId="d2d-quiet-end" placeholder="08:00" />
        </div>
        <p className="text-[11px] text-shTextMuted" data-testid="d2d-quiet-hint">{QUIET_HOURS_HINT}</p>
      </Sub>
      )}

      {/* SHOP LOYALTY DISCOUNT ───────────────────────────────── */}
      {section === "loyalty" && (
      <Sub id="loyalty">
        <p className="text-[12px] text-shTextMuted">
          Regular clients get a percentage off everything in the Shop, automatically. It is shown to them on the Shop page
          and is never combined with a discount code: whichever is bigger applies.
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Visits needed for the Shop discount" type="number" value={l.loyalty_tier_bronze_visits}
                 onChange={(val) => set("loyalty", "loyalty_tier_bronze_visits", val)} testId="d2d-bronze"
                 hint="A client with at least this many completed visits, across all their dogs, gets the discount." />
          <Field label="Shop discount (%)" type="number" value={l.loyalty_tier_bronze_shop_discount_pct}
                 onChange={(val) => set("loyalty", "loyalty_tier_bronze_shop_discount_pct", val)} testId="d2d-bronze-shop-pct"
                 hint="0 turns the discount off." />
        </div>
      </Sub>
      )}

      {/* VACCINE RULES ───────────────────────────────────────── */}
      {section === "compliance" && (
      <Sub id="compliance">
        <div>
          <span className="block text-[12px] font-black text-shTextMuted uppercase tracking-widest mb-1">
            Vaccines required per service (none picked = use the list in Vaccine Requirements)
          </span>
          <div className="grid grid-cols-1 gap-2">
            {["daycare","boarding","training","grooming","photography"].map(svc => {
              const picked = (co.vaccines_per_service || {})[svc] || [];
              const setPicked = (next) => set("compliance", "vaccines_per_service", { ...(co.vaccines_per_service || {}), [svc]: next });
              // A name saved before these were buttons (or mistyped) that no dog's record can match.
              const unknown = picked.filter((k) => !VAX_KEYS.includes(k));
              return (
                <div key={svc} className="space-y-1.5" data-testid={`d2d-vax-${svc}`}>
                  <span className="block text-[13px] font-black uppercase tracking-widest text-shSecondary">{svc}</span>
                  <div className="flex flex-wrap gap-1.5">
                    {VAX_OPTIONS.map((vx) => {
                      const on = picked.includes(vx.key);
                      return (
                        <button key={vx.key} type="button" aria-pressed={on} data-testid={`d2d-vax-${svc}-${vx.key}`}
                                onClick={() => setPicked(on ? picked.filter((k) => k !== vx.key) : [...picked, vx.key])}
                                className={`px-2.5 py-1.5 rounded border text-[12px] font-black uppercase tracking-widest transition ${on ? "bg-shPrimary text-bgHeader border-shPrimary" : "bg-[var(--sh-card-base)] text-shTextMuted border-shBorder hover:border-shPrimary/50"}`}>
                          {vx.label}
                        </button>
                      );
                    })}
                    {unknown.map((k) => (
                      <button key={k} type="button" data-testid={`d2d-vax-${svc}-unknown-${k}`}
                              onClick={() => setPicked(picked.filter((x) => x !== k))}
                              title="Not a vaccine the app knows. No dog can meet it, so it blocks this service. Click to remove."
                              className="px-2.5 py-1.5 rounded border border-red-400/60 bg-red-500/15 text-red-300 text-[12px] font-black normal-case">
                        <i className="fas fa-triangle-exclamation mr-1"/>&ldquo;{k}&rdquo; isn&apos;t a known vaccine: remove<i className="fas fa-xmark ml-1.5"/>
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="A vaccine that expires on the day of the visit counts as expired" type="toggle" value={co.block_on_expiry_day}
                 onChange={(val) => set("compliance", "block_on_expiry_day", val)} testId="d2d-expiry-day"
                 hint="Off = the dog can still come on the expiry day itself, and is refused from the day after." />
          <Field label="Require an approved vaccine certificate to book" type="toggle" value={co.vaccine_doc_upload_required}
                 onChange={(val) => set("compliance", "vaccine_doc_upload_required", val)} testId="d2d-doc-req"
                 hint="A dog with no approved certificate on file can't be booked until one is uploaded and approved." />
        </div>
        <p className="text-[11px] text-shTextMuted">
          Both switches need &ldquo;Refuse bookings for dogs with missing or expired vaccines&rdquo; to be on, in Booking Limits.
        </p>
      </Sub>
      )}
    </div>
  );
}

// ───────────────────────────────────────────────────────────────────────
// Operator Quick Controls hub: read-only cards showing the current value of
// the rules changed most often, each with a button that opens the card where
// it is edited. Every line shows a setting that works; the lines that used to
// report dead settings ("Vacation mode", "Waiver re-sign", "Referral reward",
// "Fiscal year"...) went when those settings were removed.
// ───────────────────────────────────────────────────────────────────────
function OperatorQuickControls({ d2d }) {
  const v = d2d || {};
  const m = v.money || {};
  const s = v.seasonal || {};
  const g = v.guardrails || {};
  const c = v.comms || {};
  const l = v.loyalty || {};
  const co = v.compliance || {};

  const goto = (cat, sub) => {
    window.dispatchEvent(new CustomEvent("sh:settings-jump", { detail: { cat, sub } }));
  };
  const hours = (n) => (Number(n) > 0 ? `${n} h` : "None");
  const bronzeVisits = Number(l.loyalty_tier_bronze_visits ?? 10);
  const bronzePct = Number(l.loyalty_tier_bronze_shop_discount_pct ?? 10);

  const cards = [
    {
      label: "Booking Limits",
      lines: [
        ["Same-day bookings", g.same_day_booking_allowed !== false ? "Left to each service" : "Blocked here", g.same_day_booking_allowed !== false ? "shPrimary" : "shAccent"],
        ["Minimum notice", hours(g.min_advance_booking_hours)],
        ["Vaccine check at booking", g.block_bookings_if_vaccines_expired !== false ? "On" : "Off", g.block_bookings_if_vaccines_expired !== false ? "shPrimary" : "shAccent"],
      ],
      cta: { label: "Open booking limits", cat: "ops", sub: "_d2d_guardrails" },
      icon: "fa-shield", color: "shSecondary",
    },
    {
      label: "Holiday & Peak Pricing",
      lines: [
        ["Holidays", `${(s.holiday_surcharges || []).length}`],
        ["Peak season ranges", `${(s.peak_season_ranges || []).filter((p) => p.start && p.end).length}`],
      ],
      cta: { label: "Open holiday pricing", cat: "pricing", sub: "_d2d_seasonal" },
      icon: "fa-calendar-star", color: "shAccent",
    },
    {
      label: "Money & Checkout",
      lines: [
        ["Tipping at checkout", m.tipping_enabled ? `On · ${(m.tip_presets_pct || []).join("/")}%` : "Off", m.tipping_enabled ? "shPrimary" : null],
        ["Daycare late pickup fee", Number(m.late_pickup_fee_per_15min) > 0 ? `$${m.late_pickup_fee_per_15min} per 15 min` : "Off"],
        ["Round to whole dollar", m.round_to_dollar ? "On" : "Off"],
      ],
      cta: { label: "Open money rules", cat: "pricing", sub: "_d2d_money" },
      icon: "fa-dollar-sign", color: "shPrimary",
    },
    {
      label: "Email Timing",
      lines: [
        ["Quiet hours", c.quiet_hours_enabled ? `${c.quiet_hours_start || "?"} → ${c.quiet_hours_end || "?"}` : "Off", c.quiet_hours_enabled ? "shPrimary" : "shAccent"],
        ["Appointment reminders", c.appointment_reminder_enabled !== false ? `${c.reminder_email_hours_before ?? 24} h ahead` : "Off", c.appointment_reminder_enabled !== false ? "shPrimary" : "shAccent"],
      ],
      cta: { label: "Open email timing", cat: "comms", sub: "_d2d_comms" },
      icon: "fa-moon", color: "purple-300",
    },
    {
      label: "Vaccine Rules",
      lines: [
        ["Expires on the visit day", co.block_on_expiry_day ? "Counts as expired" : "Still allowed"],
        ["Certificate required to book", co.vaccine_doc_upload_required ? "Yes" : "No"],
      ],
      cta: { label: "Open vaccine rules", cat: "compliance", sub: "_d2d_compliance" },
      icon: "fa-syringe", color: "red-400",
    },
    {
      label: "Shop Loyalty Discount",
      lines: [
        ["Discount", bronzeVisits > 0 && bronzePct > 0 ? `${bronzePct}% after ${bronzeVisits} visits` : "Off", bronzeVisits > 0 && bronzePct > 0 ? "shPrimary" : null],
      ],
      cta: { label: "Open Shop loyalty discount", cat: "rewards", sub: "_d2d_loyalty" },
      icon: "fa-trophy", color: "amber-400",
    },
  ];

  return (
    <div className="space-y-5" data-testid="operator-quick-controls">
      <div className="bg-shPrimary/10 border border-shPrimary/30 rounded-lg p-3">
        <p className="text-[12px] font-black uppercase tracking-[0.25em] text-shPrimary mb-1">
          <i className="fas fa-bolt mr-1.5"/>Operator Quick Controls
        </p>
        <p className="text-[13px] text-shTextMuted normal-case leading-snug">
          The current value of the rules you change most often. Nothing is edited here: the button on each card opens the place it is set.
        </p>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {cards.map((card, i) => (
          <div key={i} className="bg-[var(--sh-card-base)]/50 border border-shBorder rounded-xl p-4 flex flex-col gap-3" data-testid={`qc-card-${card.cta.sub}`}>
            <div className="flex items-start gap-3">
              <div className={`w-10 h-10 rounded-lg flex items-center justify-center text-[16px] shrink-0 bg-${card.color}/15 text-${card.color}`}>
                <i className={`fas ${card.icon}`}/>
              </div>
              <h3 className="text-[14px] font-black uppercase tracking-widest text-shText">{card.label}</h3>
            </div>
            <dl className="space-y-1 text-[13px] pl-1">
              {card.lines.map(([k, val, accent], j) => (
                <div key={j} className="flex items-baseline justify-between gap-3 normal-case">
                  <dt className="text-shTextMuted">{k}</dt>
                  <dd className={`font-bold ${accent === "shPrimary" ? "text-shPrimary" : accent === "shAccent" ? "text-shAccent" : "text-shText"}`}>{val}</dd>
                </div>
              ))}
            </dl>
            <button
              type="button"
              onClick={() => goto(card.cta.cat, card.cta.sub)}
              data-testid={`qc-goto-${card.cta.sub}`}
              className="self-start text-[11px] font-black uppercase tracking-widest text-shSecondary hover:text-shPrimary transition inline-flex items-center gap-1"
            >
              {card.cta.label} <i className="fas fa-arrow-right text-[10px]"/>
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
