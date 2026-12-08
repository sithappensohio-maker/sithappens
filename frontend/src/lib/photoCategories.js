// The groups the Photography pages list session types under, and the order
// inside a group. The server decides which group a session type is in
// (backend/domains/photography/service_fields.py: category_of); this file
// only draws that answer the same way on the public page, the client's
// Photography page and the admin Session Types screen.

export const PHOTO_CATEGORIES = [
  ["studio", "Studio Portraits"],
  ["outdoor_action", "Outdoor & Action"],
  ["special_memories", "Special Memories"],
];

export const categoryLabel = (key) => (PHOTO_CATEGORIES.find(([k]) => k === key) || PHOTO_CATEGORIES[0])[1];

// Shown wherever session prices are listed.
export const PHOTO_PRICE_NOTICE = "All listed prices are photography session fees. Digital images, prints, and other photography products are purchased separately through ShootProof.";

// One sentence under it, for anyone wondering who does what.
export const PHOTO_WHO_DOES_WHAT = "You book and pay for your session here. Your gallery, photo orders and delivery are handled by ShootProof.";

// A grid sized to what is in it, so a row is filled instead of left part
// empty: two cards share the row, three make three columns, four make two
// rows of two. (Written out in full: Tailwind only keeps class names it can
// read in the source.) A card never gets wider than SESSION_CARD's cap, so a
// group of one does not become a billboard.
const GRID_FOR = {
  1: "grid gap-4 grid-cols-1",
  2: "grid gap-4 grid-cols-1 sm:grid-cols-2",
  3: "grid gap-4 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
  4: "grid gap-4 grid-cols-1 sm:grid-cols-2",
};
export const sessionGrid = (count) => GRID_FOR[count] || GRID_FOR[3];
export const SESSION_CARD = "w-full max-w-[36rem]";

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * Session types from GET /services in the order the pages show them inside a
 * group: the owner's place number, then the cheaper one, then by name. (The
 * public page's list arrives already in this order.)
 */
export function inListingOrder(services) {
  return [...(services || [])].sort((a, b) => num(a.photo_display_order) - num(b.photo_display_order)
    || num(a.base_price) - num(b.base_price)
    || String(a.name || "").localeCompare(String(b.name || "")));
}

/**
 * [{ key, label, items }] for every group that has something in it, in page
 * order. `categoryOf(item)` reads the item's group; one with a group this
 * screen does not know is put in the first group, never dropped.
 */
export function groupByCategory(items, categoryOf, categories = PHOTO_CATEGORIES) {
  const known = new Set(categories.map(([key]) => key));
  const first = categories[0][0];
  return categories
    .map(([key, label]) => ({ key, label, items: (items || []).filter((it) => (known.has(categoryOf(it)) ? categoryOf(it) : first) === key) }))
    .filter((group) => group.items.length > 0);
}

// ───────────────────────────── Photography Collections (prepaid photography packs)

/** The photography packs in a Shop catalogue answer ({ items } or a plain list). */
export function photoPacks(catalog) {
  const items = Array.isArray(catalog) ? catalog : (catalog?.items || []);
  return items.filter((it) => it && it.kind === "credit_pack" && it.service_type === "photography");
}

const usd = (n) => `$${Number(n || 0).toFixed(2)}`;

/**
 * What a pack's card says. `sessionTypes` are the session types on the page
 * (each with base_price and session_fee.accepts_credit): when every type a
 * credit pays for costs the same, the card can say what the sessions would
 * cost one at a time and what the pack saves. It never guesses otherwise.
 */
export function packWords(pack, sessionTypes = []) {
  const count = Number(pack.display_quantity || pack.qty || 0);
  const price = pack.effective_price ?? pack.price;
  const hasPrice = price !== undefined && price !== null;
  const prices = [...new Set((sessionTypes || []).filter((t) => t?.session_fee?.accepts_credit).map((t) => Number(t.base_price || 0)))];
  const regular = prices.length === 1 && count > 0 ? Math.round(prices[0] * count * 100) / 100 : 0;
  const saves = hasPrice && regular > Number(price) + 0.005 ? Math.round((regular - Number(price)) * 100) / 100 : 0;
  return {
    sessions: count > 0 ? `${count} session${count === 1 ? "" : "s"}` : "",
    price: hasPrice ? usd(price) : "",
    regular: saves > 0 ? `Regular value ${usd(regular)}` : "",
    saves: saves > 0 ? `Save ${usd(saves)}` : "",
    usedOn: (sessionTypes || []).filter((t) => t?.session_fee?.accepts_credit).map((t) => t.name).filter(Boolean),
  };
}
