/* A session type's cover picture: the part the cards keep in view.
 *
 * What these pin:
 *   - nothing saved, or anything unreadable, is the middle, and the middle adds
 *     no style at all (so every cover saved before this behaves as it did);
 *   - a saved spot becomes the picture's position inside the card's frame;
 *   - a press on the picture becomes a spot on the picture, kept inside it;
 *   - the arrow keys move the spot and stop at the edges.
 */
import { CENTRE, coverFocus, coverFocusStyle, isCentre, nudged, positionFor, sameSpot, spotAt } from "./photoCover";

test("nothing saved is the middle, and the middle changes nothing on the card", () => {
  [undefined, null, "", "20,30", 7, {}, { x: "left", y: 10 }, { x: 10 }, { x: NaN, y: 3 }].forEach((saved) => {
    expect(coverFocus(saved)).toEqual({ x: 50, y: 50 });
    expect(coverFocusStyle(saved)).toBeUndefined();
  });
  expect(coverFocusStyle({ x: 50, y: 50 })).toBeUndefined();
  expect(isCentre(CENTRE)).toBe(true);
});

test("a saved spot is where the picture sits in the card's frame", () => {
  expect(coverFocusStyle({ x: 20, y: 80 })).toEqual({ objectPosition: "20% 80%" });
  expect(coverFocusStyle({ x: "35", y: 0 })).toEqual({ objectPosition: "35% 0%" });
  // Kept inside the picture, as whole numbers, whatever was stored.
  expect(coverFocus({ x: 140, y: -3 })).toEqual({ x: 100, y: 0 });
  expect(coverFocus({ x: 20.6, y: 79.4 })).toEqual({ x: 21, y: 79 });
  expect(sameSpot({ x: 1, y: 2 }, { x: 1, y: 2 })).toBe(true);
  expect(sameSpot({ x: 1, y: 2 }, { x: 1, y: 3 })).toBe(false);
});

test("once the picture's shape is known, the chosen part is put mid-frame as far as the picture allows", () => {
  const TALL = 800 / 1200, WIDE = 2400 / 800, CARD = 3 / 2;
  // A tall picture in the wide card: only up and down can move. Less than half of its height shows.
  expect(positionFor({ x: 10, y: 50 }, TALL, CARD)).toEqual({ x: 50, y: 50 });
  // A face near the top edge cannot be centred without blank space: the picture's top edge is shown.
  expect(positionFor({ x: 50, y: 18 }, TALL, CARD)).toEqual({ x: 50, y: 0 });
  expect(positionFor({ x: 50, y: 95 }, TALL, CARD)).toEqual({ x: 50, y: 100 });
  // Far enough from an edge, the part sits exactly mid-frame: with 4/9 of the height showing,
  // a spot 40% down needs the frame to start 17.8% down, which is 32% of the room there is to slide.
  expect(positionFor({ x: 50, y: 40 }, TALL, CARD)).toEqual({ x: 50, y: 32 });
  // A very wide picture: only left and right can move.
  expect(positionFor({ x: 75, y: 5 }, WIDE, CARD)).toEqual({ x: 100, y: 50 });
  expect(positionFor({ x: 40, y: 5 }, WIDE, CARD)).toEqual({ x: 30, y: 50 });
  // The card's own shape: nothing is cut, so nothing moves.
  expect(positionFor({ x: 5, y: 95 }, CARD, CARD)).toEqual({ x: 50, y: 50 });
  // Shape not known yet (the picture is still loading): the spot is used as it is.
  expect(positionFor({ x: 20, y: 80 }, 0, CARD)).toEqual({ x: 20, y: 80 });
  expect(coverFocusStyle({ x: 50, y: 18 }, TALL)).toEqual({ objectPosition: "50% 0%" });
  expect(coverFocusStyle({ x: 50, y: 50 }, TALL)).toBeUndefined();
});

test("a press on the picture is a spot on the picture", () => {
  const rect = { left: 100, top: 40, width: 200, height: 100 };
  expect(spotAt(150, 120, rect)).toEqual({ x: 25, y: 80 });
  expect(spotAt(100, 40, rect)).toEqual({ x: 0, y: 0 });
  // A drag that leaves the picture stops at its edge.
  expect(spotAt(900, -50, rect)).toEqual({ x: 100, y: 0 });
  // A picture that has not been laid out yet has no spots to press.
  expect(spotAt(10, 10, { left: 0, top: 0, width: 0, height: 0 })).toBeNull();
  expect(spotAt(10, 10, null)).toBeNull();
});

test("the arrow keys move the spot and stop at the edges", () => {
  expect(nudged({ x: 50, y: 50 }, "ArrowLeft")).toEqual({ x: 45, y: 50 });
  expect(nudged({ x: 50, y: 50 }, "ArrowDown")).toEqual({ x: 50, y: 55 });
  expect(nudged({ x: 98, y: 2 }, "ArrowRight")).toEqual({ x: 100, y: 2 });
  expect(nudged({ x: 98, y: 2 }, "ArrowUp")).toEqual({ x: 98, y: 0 });
  expect(nudged({ x: 50, y: 50 }, "Enter")).toBeNull();
});
