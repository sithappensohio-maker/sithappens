import { useState } from "react";
import { api, API_BASE } from "../../lib/api";
import { toast } from "sonner";

// Theme Studio — one self-contained image-upload slot. Mirrors
// ShopImageUpload's API-ownership shape (the WIDGET itself owns the
// upload/delete calls; the parent only ever stores an asset id), but talks
// to the new, genuinely-public /theme-assets backend instead of the
// session-gated /shop/media one, and never recompresses the file (several
// slots are transparent PNGs or animated GIF/WEBP — canvas recompression
// would flatten/destroy both).
//
// Asset lifecycle (same rule as ShopImageUpload's deleteIfTemporary):
//   - `originalAssetId` is whatever this slot already had saved when the
//     editing session opened (null for an empty slot). This widget never
//     deletes that one itself — only the parent, after ITS OWN save
//     succeeds, may delete the true original.
//   - Any OTHER asset id currently showing (i.e. `assetId !== originalAssetId`)
//     is a not-yet-saved upload from this same editing session, so it's
//     always safe for this widget to delete it immediately when replaced
//     or removed — nothing points to it yet.
export default function ThemeAssetSlot({
  slotKey,
  label,
  hint,
  accept,
  isAnimation = false,
  previewSize = "card",
  aspectRatio = 1,
  assetId,
  originalAssetId = null,
  onChange,
  // Focus picker (only for slots the app crops to fit, see
  // THEME_ASSET_SLOT_CONFIG's `focus` flag): {x, y} in percent, or null for
  // the default framing.
  focusable = false,
  focus = null,
  onFocusChange,
  // Very wide banners (hero, event, section header) take a whole grid row,
  // so their picture is tall enough to aim the focus point on.
  wide = false,
}) {
  const [uploading, setUploading] = useState(false);

  const deleteIfTemporary = (id) => {
    if (id && id !== originalAssetId) {
      api.delete(`/theme-assets/${id}`).catch(() => {}); // best-effort
    }
  };

  const readAsDataUrl = (file) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });

  const handleFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) { e.target.value = ""; return; }

    const acceptedTypes = accept.split(",").map((t) => t.trim());
    if (!acceptedTypes.includes(file.type)) {
      if (isAnimation) {
        toast.error("Only GIF or WEBP files work here — use one of the other image slots for a regular picture.");
      } else if (file.type === "image/gif") {
        toast.error("GIFs only work in the Animation slot — this one needs a still image.");
      } else {
        toast.error("That file type isn't supported for this slot.");
      }
      e.target.value = "";
      return;
    }

    const previousAssetId = assetId;
    setUploading(true);
    try {
      // No canvas/compressImage here on purpose — that path always flattens
      // to an opaque-background JPEG, which would destroy PNG transparency
      // and animation frames. Post the raw file bytes verbatim; the backend
      // builds its own correctly-sized derivatives server-side (Pillow).
      const dataUrl = await readAsDataUrl(file);
      const { data } = await api.post("/theme-assets", { data: dataUrl, filename: file.name, slot: slotKey });
      deleteIfTemporary(previousAssetId); // replacing an unsaved temp upload — safe to drop it now
      onChange(data.asset_id);
    } catch (err) {
      toast.error(err?.response?.data?.detail || "Could not upload image");
    } finally {
      setUploading(false);
      e.target.value = "";
    }
  };

  const handleRemove = () => {
    deleteIfTemporary(assetId); // only deletes if this was a not-yet-saved upload
    onChange(null);
  };

  const size = isAnimation ? "original" : previewSize;
  const showPicker = focusable && !!assetId && typeof onFocusChange === "function";
  const fx = Number.isFinite(Number(focus?.x)) ? Number(focus.x) : 50;
  const fy = Number.isFinite(Number(focus?.y)) ? Number(focus.y) : 50;

  const pickFromClick = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = Math.round(((e.clientX - rect.left) / rect.width) * 100);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * 100);
    onFocusChange({ x: Math.min(100, Math.max(0, x)), y: Math.min(100, Math.max(0, y)) });
  };

  const nudge = (e) => {
    const step = e.shiftKey ? 10 : 5;
    const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const m = moves[e.key];
    if (!m) return;
    e.preventDefault();
    onFocusChange({ x: Math.min(100, Math.max(0, fx + m[0])), y: Math.min(100, Math.max(0, fy + m[1])) });
  };

  return (
    <div className={`bg-[var(--sh-card-base)] border border-shBorder rounded-lg p-3 ${wide ? "col-span-2 sm:col-span-3" : ""}`} data-testid={`theme-asset-slot-${slotKey}`}>
      <div className="text-[12px] font-black text-shText uppercase tracking-widest">{label}</div>
      {hint && <div className="text-[11px] text-shTextMuted mt-0.5">{hint}</div>}

      {/* Theme Studio — the preview box's own shape now matches this slot's
          real aspect ratio (see ThemeStudio.jsx's hintAspectRatio) instead
          of a one-size-fits-all square. A wide/short slot (hero, sidebar
          banner, section header, dashboard tile, event banner, login
          background) used to show its upload center-cropped to a square
          here — a much harder crop than the real wide/short box ever
          applies — which could mislead an admin into thinking a landscape
          photo would render more cropped than it actually does. */}
      <div className={`mt-2 w-full flex items-center justify-center overflow-hidden ${showPicker ? "" : "max-h-32"}`}>
        {showPicker ? (
          // The WHOLE image (not the cropped preview) so any spot can be
          // picked; the Live Preview below shows the resulting crop.
          <button
            type="button"
            onClick={pickFromClick}
            onKeyDown={nudge}
            className="relative block w-full cursor-crosshair border border-shBorder rounded overflow-hidden focus:outline-none focus-visible:ring-2 focus-visible:ring-shPrimary"
            aria-label={`${label}: focus point ${fx}% across, ${fy}% down. Click the part of the picture that must stay in view, or use the arrow keys.`}
            data-testid={`theme-asset-slot-${slotKey}-focus`}
          >
            <img
              src={`${API_BASE}/theme-assets/${assetId}/${size}`}
              className="block w-full h-auto"
              alt=""
              draggable={false}
            />
            <span
              aria-hidden="true"
              className="absolute w-3.5 h-3.5 -ml-[7px] -mt-[7px] rounded-full border-2 border-white pointer-events-none"
              style={{ left: `${fx}%`, top: `${fy}%`, boxShadow: "0 0 0 2px rgba(0,0,0,.65)" }}
            />
          </button>
        ) : assetId ? (
          <div className="w-full max-h-32 border border-shBorder rounded overflow-hidden" style={{ aspectRatio, minHeight: 40 }}>
            <img
              src={`${API_BASE}/theme-assets/${assetId}/${size}`}
              className="w-full h-full object-cover rounded"
              alt=""
            />
          </div>
        ) : (
          <div className="w-full max-h-32 border border-dashed border-shBorder rounded flex items-center justify-center text-shTextMuted" style={{ aspectRatio, minHeight: 40 }}>
            <i className={isAnimation ? "fas fa-film" : "fas fa-image"} />
          </div>
        )}
      </div>

      <div className="mt-2 flex items-center gap-3">
        <label className="min-h-9 px-3 rounded border border-shBorder text-shText font-black text-[11px] uppercase tracking-widest hover:border-shPrimary/50 cursor-pointer inline-flex items-center justify-center">
          {uploading ? "Uploading…" : "Upload"}
          <input
            type="file"
            accept={accept}
            className="hidden"
            onChange={handleFile}
            disabled={uploading}
            data-testid={`theme-asset-slot-${slotKey}-input`}
          />
        </label>
        {showPicker && focus && (
          <button
            type="button"
            onClick={() => onFocusChange(null)}
            className="text-shTextMuted hover:text-shText text-[11px] font-black uppercase tracking-widest"
            data-testid={`theme-asset-slot-${slotKey}-focus-reset`}
          >
            Reset focus
          </button>
        )}
        {assetId && (
          <button
            type="button"
            onClick={handleRemove}
            className="text-shTextMuted hover:text-red-400 text-[11px] font-black uppercase tracking-widest"
            data-testid={`theme-asset-slot-${slotKey}-remove`}
          >
            Remove
          </button>
        )}
      </div>
      {showPicker && (
        <p className="text-[11px] text-shTextMuted mt-1.5">
          Click the part that must always show, like a dog&apos;s face. Smaller screens crop around that spot.
        </p>
      )}
    </div>
  );
}
