import { useEffect, useState } from "react";
import { api, API_BASE, formatErr } from "../../lib/api";
import { LINK_PRESETS, hrefProblem, move, photoSrc } from "../../lib/websiteAdmin";

/* Small form pieces shared by the Website editor screens. Everything is a
 * controlled input; nothing here talks to the server except the photo picker,
 * which reads the website photo library. */

export const INPUT = "w-full bg-[var(--sh-card-base)] border border-shBorder rounded-md px-3 py-2 text-shText text-[14px] min-h-[44px] focus:border-shPrimary outline-none";
export const LABEL = "block text-[11px] font-black uppercase tracking-widest text-shTextMuted mb-1";

export function Field({ id, label, value, onChange, max, multiline = false, rows = 3, hint, placeholder, testid, recommended }) {
  const len = (value || "").length;
  const over = recommended && len > recommended;
  return (
    <div>
      <label htmlFor={id} className={LABEL}>{label}</label>
      {multiline
        ? <textarea id={id} rows={rows} value={value || ""} maxLength={max} placeholder={placeholder}
                    onChange={(e) => onChange(e.target.value)} className={INPUT} data-testid={testid} />
        : <input id={id} value={value || ""} maxLength={max} placeholder={placeholder}
                 onChange={(e) => onChange(e.target.value)} className={INPUT} data-testid={testid} />}
      <div className="flex justify-between gap-2 mt-1">
        <p className="text-[11px] text-shTextMuted">{hint}</p>
        {(max || recommended) && (
          <p className={`text-[11px] shrink-0 ${over ? "text-amber-300 font-bold" : "text-shTextMuted"}`}>
            {len}{recommended ? ` / ${recommended} shown in Google` : ` / ${max}`}
          </p>
        )}
      </div>
    </div>
  );
}

export function LinkInput({ id, value, onChange, testid }) {
  const isPreset = LINK_PRESETS.some((p) => p.value === value);
  const [custom, setCustom] = useState(!isPreset && !!value);
  const problem = value ? hrefProblem(value) : "";
  return (
    <div className="space-y-1">
      <select id={id} className={INPUT} data-testid={testid}
              value={custom ? "__custom" : (value || "")}
              onChange={(e) => {
                if (e.target.value === "__custom") { setCustom(true); onChange(isPreset ? "" : value); }
                else { setCustom(false); onChange(e.target.value); }
              }}>
        <option value="">Choose where it goes…</option>
        {LINK_PRESETS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
        <option value="__custom">A page or web address…</option>
      </select>
      {custom && (
        <input value={value || ""} onChange={(e) => onChange(e.target.value.trim())} className={INPUT}
               placeholder="/dog-daycare or https://…" aria-label="Link address" data-testid={testid && `${testid}-custom`} />
      )}
      {problem && <p className="text-[11px] text-red-300" role="alert">{problem}</p>}
    </div>
  );
}

export function ButtonsEditor({ idPrefix, buttons = [], onChange, max = 2, testid }) {
  const set = (i, patch) => onChange(buttons.map((b, n) => (n === i ? { ...b, ...patch } : b)));
  return (
    <div className="space-y-2" data-testid={testid}>
      <p className={LABEL}>Buttons</p>
      {buttons.map((b, i) => (
        <div key={i} className="grid grid-cols-1 sm:grid-cols-[1fr_1.3fr_auto_auto] gap-2 items-start border border-shBorder rounded-md p-2">
          <input aria-label={`Button ${i + 1} label`} value={b.label} maxLength={60} className={INPUT}
                 onChange={(e) => set(i, { label: e.target.value })} placeholder="Button label"
                 data-testid={testid && `${testid}-label-${i}`} />
          <LinkInput id={`${idPrefix}-btn-${i}`} value={b.href} onChange={(href) => set(i, { href })}
                     testid={testid && `${testid}-href-${i}`} />
          <select aria-label={`Button ${i + 1} style`} value={b.style || "primary"} className={INPUT}
                  onChange={(e) => set(i, { style: e.target.value })}>
            <option value="primary">Gold</option>
            <option value="secondary">Outline</option>
          </select>
          <button type="button" onClick={() => onChange(buttons.filter((_, n) => n !== i))}
                  className="text-shTextMuted hover:text-red-300 min-h-[44px] px-2" aria-label={`Remove button ${i + 1}`}>
            <i className="fas fa-trash" />
          </button>
        </div>
      ))}
      {buttons.length < max && (
        <button type="button" onClick={() => onChange([...buttons, { label: "", href: "action:meet_greet", style: buttons.length ? "secondary" : "primary" }])}
                className="text-[12px] font-black uppercase tracking-widest text-shSecondary min-h-[44px]"
                data-testid={testid && `${testid}-add`}>
          <i className="fas fa-plus mr-1" />Add button
        </button>
      )}
    </div>
  );
}

export function ItemsEditor({ idPrefix, items = [], onChange, labels = ["Title", "Text"], max = 16, testid }) {
  const set = (i, patch) => onChange(items.map((it, n) => (n === i ? { ...it, ...patch } : it)));
  return (
    <div className="space-y-2" data-testid={testid}>
      {items.map((it, i) => (
        <div key={i} className="border border-shBorder rounded-md p-2 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-black uppercase tracking-widest text-shTextMuted">{labels[0]} {i + 1}</span>
            <span className="flex gap-1">
              <IconBtn icon="fa-arrow-up" label="Move up" disabled={i === 0} onClick={() => onChange(move(items, i, -1))} />
              <IconBtn icon="fa-arrow-down" label="Move down" disabled={i === items.length - 1} onClick={() => onChange(move(items, i, 1))} />
              <IconBtn icon="fa-trash" label={`Remove ${labels[0].toLowerCase()} ${i + 1}`} onClick={() => onChange(items.filter((_, n) => n !== i))} />
            </span>
          </div>
          <input id={`${idPrefix}-item-${i}-title`} aria-label={`${labels[0]} ${i + 1}`} value={it.title} maxLength={160}
                 className={INPUT} onChange={(e) => set(i, { title: e.target.value })} data-testid={testid && `${testid}-title-${i}`} />
          <textarea id={`${idPrefix}-item-${i}-body`} aria-label={`${labels[1]} ${i + 1}`} value={it.body} maxLength={2000} rows={2}
                    className={INPUT} onChange={(e) => set(i, { body: e.target.value })} data-testid={testid && `${testid}-body-${i}`} />
        </div>
      ))}
      {items.length < max && (
        <button type="button" onClick={() => onChange([...items, { title: "", body: "" }])}
                className="text-[12px] font-black uppercase tracking-widest text-shSecondary min-h-[44px]"
                data-testid={testid && `${testid}-add`}>
          <i className="fas fa-plus mr-1" />Add {labels[0].toLowerCase()}
        </button>
      )}
    </div>
  );
}

export function IconBtn({ icon, label, onClick, disabled, testid, active }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} aria-label={label} title={label} data-testid={testid}
            className={`w-9 h-9 inline-flex items-center justify-center rounded-md border border-shBorder hover:border-shPrimary/50 disabled:opacity-30 ${active ? "text-shPrimary" : "text-shTextMuted"}`}>
      <i className={`fas ${icon}`} />
    </button>
  );
}

/** Choose a photo (or several) from the website photo library. */
export function PhotoPicker({ value, values, multiple = false, onChange, testid }) {
  const [open, setOpen] = useState(false);
  const [photos, setPhotos] = useState(null);
  const [err, setErr] = useState("");
  const chosen = multiple ? (values || []) : (value ? [value] : []);

  useEffect(() => {
    if (!open || photos) return;
    api.get("/admin/website/photos")
      .then((r) => setPhotos(r.data?.photos || []))
      .catch((e) => setErr(formatErr(e.response?.data?.detail) || "Couldn't load the photo library."));
  }, [open, photos]);

  const toggle = (id) => {
    if (!multiple) { onChange(id); setOpen(false); return; }
    onChange(chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id]);
  };

  return (
    <div data-testid={testid}>
      <p className={LABEL}>{multiple ? "Photos" : "Photo"}</p>
      <div className="flex flex-wrap gap-2 items-center">
        {chosen.map((id) => (
          <span key={id} className="relative">
            <img src={photoSrc(API_BASE, id, "thumb")} alt="" className="w-16 h-16 object-cover rounded-md border border-shBorder" />
            <button type="button" aria-label="Remove photo" onClick={() => onChange(multiple ? chosen.filter((x) => x !== id) : null)}
                    className="absolute -top-2 -right-2 w-6 h-6 rounded-full bg-red-500 text-white text-[11px]">
              <i className="fas fa-xmark" />
            </button>
          </span>
        ))}
        <button type="button" onClick={() => setOpen((v) => !v)} data-testid={testid && `${testid}-open`}
                className="min-h-[44px] px-3 rounded-md border border-dashed border-shBorder text-[12px] font-black uppercase tracking-widest text-shSecondary">
          <i className="fas fa-images mr-1" />{open ? "Close library" : chosen.length && !multiple ? "Change photo" : "Choose from library"}
        </button>
      </div>
      {open && (
        <div className="mt-2 border border-shBorder rounded-md p-2 max-h-72 overflow-auto" data-testid={testid && `${testid}-library`}>
          {err && <p className="text-[12px] text-red-300">{err}</p>}
          {!photos && !err && <p className="text-[12px] text-shTextMuted">Loading…</p>}
          {photos && photos.length === 0 && <p className="text-[12px] text-shTextMuted">No photos yet. Add some on the Photos tab.</p>}
          <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
            {(photos || []).map((p) => (
              <button type="button" key={p.id} onClick={() => toggle(p.id)} aria-pressed={chosen.includes(p.id)}
                      data-testid={testid && `${testid}-pick-${p.id}`}
                      className={`rounded-md overflow-hidden border-2 ${chosen.includes(p.id) ? "border-shPrimary" : "border-transparent"}`}>
                <img src={photoSrc(API_BASE, p.id, "thumb")} alt={p.alt || p.filename} className="w-full aspect-square object-cover" />
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
