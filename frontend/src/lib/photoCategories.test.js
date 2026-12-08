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

test("Photography Collections: the photography packs in a Shop catalogue, and what each card says", () => {
  const { photoPacks, packWords } = require("./photoCategories");
  const catalog = { items: [
    { kind: "credit_pack", id: "p1", service_type: "photography", name: "From Paws to Grown", qty: 3, effective_price: 125 },
    { kind: "credit_pack", id: "p2", service_type: "daycare", name: "10 Days", qty: 10, effective_price: 300 },
    { kind: "product", id: "p3", service_type: "photography", name: "A mug" }, null] };
  expect(photoPacks(catalog).map((p) => p.id)).toEqual(["p1"]);
  expect(photoPacks(catalog.items).map((p) => p.id)).toEqual(["p1"]);   // some answers are a plain list
  expect(photoPacks(null)).toEqual([]);

  const sitPretty = { name: "The Sit Pretty Session", base_price: 50, session_fee: { accepts_credit: true } };
  const topDog = { name: "The Top Dog Experience", base_price: 90, session_fee: { accepts_credit: false } };
  // Three $50 sessions for $125: what they would cost one at a time, and what the pack saves.
  expect(packWords(catalog.items[0], [sitPretty, topDog])).toEqual({ sessions: "3 sessions", price: "$125.00",
    regular: "Regular value $150.00", saves: "Save $25.00", usedOn: ["The Sit Pretty Session"] });
  // It never guesses: no saving is claimed when the sessions a credit pays for cost different amounts, or none are set yet.
  const both = packWords(catalog.items[0], [sitPretty, { ...topDog, session_fee: { accepts_credit: true } }]);
  expect([both.regular, both.saves, both.usedOn.length]).toEqual(["", "", 2]);
  expect(packWords(catalog.items[0], [topDog])).toMatchObject({ regular: "", saves: "", usedOn: [] });
  // A pack that costs as much as the sessions saves nothing, and says nothing about saving.
  expect(packWords({ qty: 3, effective_price: 150 }, [sitPretty]).saves).toBe("");
  // A price the public Shop hides stays hidden.
  expect(packWords({ qty: 1 }, [sitPretty])).toMatchObject({ sessions: "1 session", price: "" });
});
