/* The little portal wording an owner can set in Settings → Client Portal
 * Controls. Older installs saved the app's then-default text into those
 * boxes; that text is not the owner's wording and must not override the
 * app's current wording (settings audit 2026-12-02, item 17).
 */
import { CLIENT_LABELS, portalLabel, portalNoBookingsMessage } from "./clientLabels";

test("a blank box, or one still holding the old default, uses the app's own wording", () => {
  expect(portalLabel({}, "credits", CLIENT_LABELS.creditPack)).toBe("Prepaid visits");
  expect(portalLabel({ credits: "" }, "credits", CLIENT_LABELS.creditPack)).toBe("Prepaid visits");
  expect(portalLabel({ credits: "Credits" }, "credits", CLIENT_LABELS.creditPack)).toBe("Prepaid visits");
  expect(portalLabel(undefined, "my_bookings", "My Bookings")).toBe("My Bookings");
});

test("wording the owner typed is used", () => {
  expect(portalLabel({ credits: "Day Passes" }, "credits", "Prepaid visits")).toBe("Day Passes");
  expect(portalLabel({ my_bookings: "  My Visits " }, "my_bookings", "My Bookings")).toBe("My Visits");
});

test("the old built-in no-bookings sentence counts as blank, so each tab keeps its own line", () => {
  expect(portalNoBookingsMessage({ no_bookings: "No bookings yet — book your dog's first day!" })).toBe("");
  expect(portalNoBookingsMessage({})).toBe("");
  expect(portalNoBookingsMessage(undefined)).toBe("");
  expect(portalNoBookingsMessage({ no_bookings: "Nothing booked. Call us!" })).toBe("Nothing booked. Call us!");
});
