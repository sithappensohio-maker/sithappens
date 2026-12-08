/* The groups the Photography pages list session types under.
 *
 * What these pin:
 *   - the three groups, in the order the owner asked for;
 *   - a group with nothing in it is not drawn;
 *   - a session type whose group this screen does not know is still shown
 *     (in the first group), never dropped;
 *   - inside a group: the owner's place number, then the cheaper one, then by name;
 *   - the pricing note says what the owner asked it to say.
 */
import { PHOTO_CATEGORIES, PHOTO_PRICE_NOTICE, categoryLabel, groupByCategory, inListingOrder } from "./photoCategories";

test("the groups and their order", () => {
  expect(PHOTO_CATEGORIES.map(([, label]) => label)).toEqual(["Studio Portraits", "Outdoor & Action", "Special Memories"]);
  expect(categoryLabel("outdoor_action")).toBe("Outdoor & Action");
  expect(categoryLabel("something else")).toBe("Studio Portraits");
});

test("session types are put in their groups, empty groups are left out, and none is ever dropped", () => {
  const items = [{ id: "a", c: "special_memories" }, { id: "b", c: "studio" }, { id: "c", c: "special_memories" }, { id: "d", c: "new_group_from_a_newer_server" }, { id: "e" }];
  const groups = groupByCategory(items, (it) => it.c);
  expect(groups.map((g) => [g.key, g.label, g.items.map((it) => it.id)])).toEqual([
    ["studio", "Studio Portraits", ["b", "d", "e"]],
    ["special_memories", "Special Memories", ["a", "c"]],
  ]);
  expect(groupByCategory([], (it) => it.c)).toEqual([]);
  expect(groupByCategory(null, (it) => it.c)).toEqual([]);
  // The public page passes the server's own list of groups.
  expect(groupByCategory(items, (it) => it.c, [["special_memories", "Keepsakes"]])[0].items.map((it) => it.id)).toEqual(["a", "b", "c", "d", "e"]);
});

test("inside a group: place number, then price, then name", () => {
  const list = [
    { name: "Zed", base_price: 10, photo_display_order: 20 },
    { name: "Bravo", base_price: 90, photo_display_order: 10 },
    { name: "Alpha", base_price: 90, photo_display_order: 10 },
    { name: "Cheap", base_price: 50, photo_display_order: 10 },
    { name: "Unplaced", base_price: 999 },   // no number = 0 = first
  ];
  const before = [...list];
  expect(inListingOrder(list).map((s) => s.name)).toEqual(["Unplaced", "Cheap", "Alpha", "Bravo", "Zed"]);
  expect(list).toEqual(before);   // the caller's list is not reordered under it
  expect(inListingOrder(undefined)).toEqual([]);
});

test("the pricing note", () => {
  expect(PHOTO_PRICE_NOTICE).toBe("All listed prices are photography session fees. Digital images, prints, and other photography products are purchased separately through ShootProof.");
});

test("the card grid is sized to what is in it, so a row is filled rather than left part empty", () => {
  const { sessionGrid } = require("./photoCategories");
  expect(sessionGrid(1)).toBe("grid gap-4 grid-cols-1");
  expect(sessionGrid(2)).toMatch(/sm:grid-cols-2$/);                 // two share the row
  expect(sessionGrid(3)).toMatch(/lg:grid-cols-3$/);                 // three make three columns
  expect(sessionGrid(4)).not.toMatch(/grid-cols-3/);                 // four make two rows of two, not three and one
  expect(sessionGrid(7)).toBe(sessionGrid(3));
  expect(sessionGrid(0)).toBe(sessionGrid(3));
});
