import { CENTRE, isCentre, nudged, spotAt } from "../../lib/photoCover";
import CoverPicture from "./CoverPicture";

/**
 * Choose the part of a cover picture the cards keep in view.
 *
 * Left: the whole picture. Press or drag on the part that matters and a dot
 * marks it. Right: the picture cut to the card's own shape, so the owner sees
 * the result before saving. Nothing is saved here: the editor saves the spot
 * with the session type.
 */
export default function CoverFocusPicker({ src, focus, onChange }) {
  const pick = (e) => {
    const spot = spotAt(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect());
    if (spot) onChange(spot);
  };
  const onKeyDown = (e) => {
    const next = nudged(focus, e.key);
    if (!next) return;
    e.preventDefault();
    onChange(next);
  };
  return (
    <div className="flex flex-wrap items-start gap-4 mt-2" data-testid="photo-type-cover-focus-block">
      <div>
        <p className="text-[12px] text-shTextMuted mb-1"><i className="fas fa-hand-pointer mr-1.5" />Press the part to keep in view</p>
        <div
          className="relative inline-block rounded-md overflow-hidden border border-shBorder cursor-crosshair select-none touch-none align-top focus:outline-none focus-visible:ring-2 focus-visible:ring-shAccent"
          tabIndex={0}
          role="group"
          aria-label="The whole cover picture. Press or drag on the part to keep in view. The arrow keys move the spot."
          onPointerDown={(e) => { e.currentTarget.setPointerCapture?.(e.pointerId); pick(e); }}
          onPointerMove={(e) => { if (e.buttons) pick(e); }}
          onPointerUp={(e) => e.currentTarget.releasePointerCapture?.(e.pointerId)}
          onKeyDown={onKeyDown}
          data-testid="photo-type-cover-focus"
        >
          <img src={src} alt="" draggable={false} className="block max-w-full max-h-56 w-auto h-auto pointer-events-none" />
          {/* A ring, not a filled dot: it must not hide the face it marks. */}
          <span
            className="absolute w-8 h-8 rounded-full border-[3px] border-white pointer-events-none"
            style={{ left: `${focus.x}%`, top: `${focus.y}%`, transform: "translate(-50%, -50%)", boxShadow: "0 0 0 2px rgba(0,0,0,0.65), inset 0 0 0 2px rgba(0,0,0,0.65)" }}
            data-testid="photo-type-cover-focus-dot"
          />
        </div>
      </div>
      <div>
        <p className="text-[12px] text-shTextMuted mb-1"><i className="fas fa-crop-simple mr-1.5" />How the card shows it</p>
        <CoverPicture src={src} focus={focus} alt="Cover as the card shows it" className="w-48 aspect-[3/2] rounded-md object-cover border border-shBorder"
                      data-testid="photo-type-cover-preview" />
        {!isCentre(focus) && (
          <button type="button" className="block text-[13px] underline text-shTextMuted min-h-[44px]" onClick={() => onChange(CENTRE)} data-testid="photo-type-cover-focus-reset">
            Back to the middle
          </button>
        )}
      </div>
    </div>
  );
}
