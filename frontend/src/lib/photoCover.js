/**
 * A session type's cover picture: which part of it the cards keep in view.
 *
 * The cards show the cover in one fixed wide shape, so a picture of any other
 * shape is cut. The owner marks the part that matters (the dog's face) and the
 * cut is made around it. The spot is `{ x, y }`, each 0-100 across and down the
 * picture; nothing saved means the middle.
 *
 * The spot is a place ON THE PICTURE, not a CSS value. `positionFor` turns it
 * into the `object-position` that puts that place as near the middle of the
 * frame as the picture allows (a face near the top edge cannot be centred
 * without showing blank space, so the picture's top edge is shown instead).
 * That needs the picture's own shape, which is only known once it has loaded;
 * until then the spot itself is used as the position, which is already close.
 */
export const CENTRE = Object.freeze({ x: 50, y: 50 });

const pct = (v) => Math.min(100, Math.max(0, Math.round(v)));

/** The spot to use for whatever was saved. Anything unreadable is the middle. */
export function coverFocus(saved) {
  if (!saved || typeof saved !== "object") return CENTRE;
  const x = Number(saved.x);
  const y = Number(saved.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return CENTRE;
  return { x: pct(x), y: pct(y) };
}

export const isCentre = (spot) => spot.x === CENTRE.x && spot.y === CENTRE.y;
export const sameSpot = (a, b) => a.x === b.x && a.y === b.y;

/** The shape of a session type's card picture (width / height). */
export const CARD_SHAPE = 3 / 2;

const along = (at, seen) => {
  // `seen` = the share of this side that fits in the frame. Slide the picture so `at` sits mid-frame, without running past an edge.
  const slid = (at / 100 - seen / 2) / (1 - seen);
  return Math.round(Math.min(1, Math.max(0, slid)) * 1000) / 10;
};

/**
 * Where the picture sits in its frame (`object-position`, 0-100 each way) so
 * the spot is as near the middle of the frame as it can be. Shapes are
 * width / height. With no picture shape yet, the spot is used as it is.
 */
export function positionFor(spot, pictureShape, frameShape = CARD_SHAPE) {
  if (!(pictureShape > 0) || !(frameShape > 0)) return spot;
  if (pictureShape > frameShape) return { x: along(spot.x, frameShape / pictureShape), y: 50 };   // wider than the frame: the sides are cut
  if (pictureShape < frameShape) return { x: 50, y: along(spot.y, pictureShape / frameShape) };   // taller: the top and bottom are cut
  return { x: 50, y: 50 };   // the same shape: nothing is cut
}

/** The style for a card's picture. Nothing for the middle: that is what a browser does anyway. */
export function coverFocusStyle(saved, pictureShape = 0, frameShape = CARD_SHAPE) {
  const spot = coverFocus(saved);
  if (isCentre(spot)) return undefined;
  const at = positionFor(spot, pictureShape, frameShape);
  return { objectPosition: `${at.x}% ${at.y}%` };
}

/** Where on the picture a press landed, as a spot. Null when the picture has no size yet. */
export function spotAt(clientX, clientY, rect) {
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
  return { x: pct(((clientX - rect.left) / rect.width) * 100), y: pct(((clientY - rect.top) / rect.height) * 100) };
}

/** The spot moved by an arrow key, or null for any other key. */
export function nudged(spot, key, step = 5) {
  const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[key];
  return move ? { x: pct(spot.x + move[0]), y: pct(spot.y + move[1]) } : null;
}
