import { useCallback, useState } from "react";
import { CARD_SHAPE, coverFocusStyle } from "../../lib/photoCover";

/**
 * A session type's cover picture in a card: cut to the card's shape around
 * the part the owner chose (lib/photoCover). One component for the client
 * portal card, the public page card and the editor's preview, so the preview
 * is exactly what the cards show.
 *
 * The cut needs the picture's own shape, read when it loads. A picture with
 * no chosen spot gets no style at all and is cut around the middle, as before.
 */
export default function CoverPicture({ src, focus, frameShape = CARD_SHAPE, className = "", alt = "", ...rest }) {
  const [shape, setShape] = useState(0);
  const measure = useCallback((img) => {
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) setShape(img.naturalWidth / img.naturalHeight);
  }, []);
  return (
    <img src={src} alt={alt} ref={(img) => { if (img?.complete) measure(img); }} onLoad={(e) => measure(e.currentTarget)}
         className={className} style={coverFocusStyle(focus, shape, frameShape)} {...rest} />
  );
}
