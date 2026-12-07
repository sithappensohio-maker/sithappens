/* Front Desk — the unified Money Hub / front-desk checkout shell.
 *
 * This screen is a FRONT END to Sit Happens' existing authoritative systems.
 * It does NOT recompute booking/service pricing, credit eligibility, or
 * invoice math anywhere — those all continue to flow through the exact
 * same endpoints/components already in production:
 *   - Retail cart lines price + total server-side via POST /pos/sales/preview
 *     and commit via POST /pos/sales (new, this phase — the only genuinely
 *     new accounting surface here, and it writes exactly one retail_sales
 *     row per completed sale).
 *   - "Check Out Dog" launches the EXISTING <CheckoutModal> component
 *     unmodified — same credit deduction, pricing, add-ons, hardware tokens.
 *   - "Pay Invoice / Pay Tab" launches the EXISTING <TakePaymentModal>
 *     component unmodified.
 * Credits are never spendable on retail lines (matches existing business
 * rules — see the pos_sales trace notes) and are only ever shown/consumed
 * inside those embedded, unmodified components.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, formatErr, vaccineWarningOf } from "../lib/api";
import { useAuth } from "../lib/auth";
import { emitRegisterChanged } from "../lib/registerBus";
import { printGiftCard } from "../lib/printGiftCard";
import { toast } from "sonner";
import PageHero from "../components/PageHero";
import RegisterHub from "../components/RegisterHub";
import PendingActionsPanel, { PENDING_ACTION_TARGET_KEY } from "../components/PendingActionsPanel";
import { CheckoutModal } from "../components/CheckoutModal";
import TakePaymentModal from "../components/TakePaymentModal";
import StripeRefundModal from "../components/StripeRefundModal";
import ShopRefundModal from "../components/ShopRefundModal";
import ItemThumbnail from "../components/ItemThumbnail";
import AdminBookingModal from "../components/AdminBookingModal";
import WalkInModal from "../components/WalkInModal";
import GuestDogModal from "../components/GuestDogModal";
import SellPhotosModal from "../components/frontdesk/SellPhotosModal";
import { loadPhotoSales } from "../lib/photoDesk";
import { friendsFamilyOn } from "../lib/friendsFamily";
import PrintifyFulfillmentModal from "../components/PrintifyFulfillmentModal";
import PrintifyStockDecisionModal from "../components/PrintifyStockDecisionModal";
import { RegisterTab } from "./Staff";
import {
  checkPosHealth,
  printReceipt as posPrintReceipt,
  openDrawer as posOpenDrawer,
} from "../lib/posAgent";
import { useLiveRefresh } from "../lib/useLiveRefresh";
import { useConfirm } from "../lib/useConfirm";
import { useOptionalPromptDialog } from "../lib/promptCtx";
import { askRegisterPin } from "../lib/registerPin";
import { classifyVisit, visitStatusLabel, visitCounts, filterVisits, sortVisits, isMissedCheckout } from "../lib/frontDeskVisits";
import { creditPackStaffLine, pickupActionToast, groupVariantsByColor, stripHtmlTags } from "../lib/shopPolish";
import {
  FrontDeskStatCard, FrontDeskQuickAction, FrontDeskToolButton, FrontDeskStatusChip,
  FrontDeskDogAvatar, FrontDeskSectionHeader, CatalogCategoryTile,
} from "../components/frontdesk/FrontDeskBits";
import ReceiptLogo from "../components/ReceiptLogo";
import StuckOnlinePayments from "../components/StuckOnlinePayments";

// "card" is a manually-recorded/offline card payment (an external reader,
// written down by hand) — "stripe_terminal" is the actual Stripe Terminal
// reader charge, verified live against Stripe before a sale carrying it
// can commit (see _create_pos_sale_impl).
const TENDER_LABELS = { cash: "Cash", card: "Card", check: "Check", venmo: "Venmo", paypal: "PayPal", other: "Other", gift_card: "Gift Card", stripe_terminal: "Card (Reader)" };
const money = (n) => `$${Number(n || 0).toFixed(2)}`;

export default function Pos({ onOpenShopManager } = {}) {
  const auth = useAuth();
  const { can } = auth;
  const confirm = useConfirm();
  const promptDialog = useOptionalPromptDialog();
  const canBookingEdit = can("booking_edit");
  // Walk-in intake creates an owner + dog, so it follows clients_edit — the
  // same permission the Client Hub uses — rather than booking_edit.
  const canClientsEdit = can("clients_edit");
  // Permission-bug checkpoint: these used to gate on a blanket `role ===
  // "admin"` check, which — since every account that can even open Front
  // Desk has `role: "admin"` regardless of its restricted `staff_role` — showed
  // every one of these trusted-only controls to front-desk/trainer/care
  // staff too. Mapped onto the closest existing permission keys instead, so a
  // restricted staff_role (front_desk, trainer, daycare_staff, boarding_staff,
  // read_only — none of which carry these keys) no longer sees them, while
  // manager/owner (which do) are unaffected.
  const canDrawerAndRefunds = can("finance_reports");   // open drawer, Online Payments/refund panel
  const canPricingActions = can("pricing");             // manage products, custom item, discount
  const canVoid = can("delete_records");                // void a completed sale

  // ── Register + hardware status ──────────────────────────────────────────
  // Step 3: status fetching/opening/closed-banner UI moved into RegisterHub,
  // which pushes each status result back up via onStatusChange so the cart's
  // cash gating below keeps working from the same single fetch.
  const [registerStatus, setRegisterStatus] = useState(null);
  const [printerReady, setPrinterReady] = useState(null);
  // One register panel at a time. The active panel renders directly beneath
  // the register controls (see the render section), so opening one is always
  // visible regardless of how long Action Required / Today's Visits grow —
  // the fix for the "buttons look dead" 8,000px-jump regression, done in
  // layout instead of scrollIntoView.
  const [activePanel, setActivePanel] = useState(null);
  // Action Required → "Online payment needs attention" lands here with the
  // Online payments panel already open.
  useEffect(() => {
    const PANELS = { online_payments: "payments", online_orders: "orders" };
    const openTarget = () => {
      let target = null;
      try { target = JSON.parse(sessionStorage.getItem(PENDING_ACTION_TARGET_KEY) || "null"); } catch { /* ignore */ }
      const panel = PANELS[target?.panel];
      if (panel) {
        setActivePanel(panel);
        try { sessionStorage.removeItem(PENDING_ACTION_TARGET_KEY); } catch { /* ignore */ }
        // Same nudge as the panel buttons, so the opened panel is on screen.
        setTimeout(() => document.querySelector("[data-register-panel]")?.scrollIntoView({ behavior: "smooth", block: "nearest" }), 80);
      }
    };
    openTarget();
    // Clicked from Front Desk's own Action Required panel: already mounted.
    const onNav = () => setTimeout(openTarget, 0);
    window.addEventListener("sh:nav", onNav);
    return () => window.removeEventListener("sh:nav", onNav);
  }, []);
  const toggleRegisterPanel = (key) => {
    const next = activePanel === key ? null : key;
    setActivePanel(next);
    // Small mobile courtesy only: block "nearest" is a no-op when the panel
    // (which sits directly beneath the controls) is already on screen, and a
    // minimal nudge when the stacked mobile header pushes it past the fold.
    // Never the old thousands-of-pixels jump.
    if (next) setTimeout(() => document.querySelector("[data-register-panel]")?.scrollIntoView({ behavior: "smooth", block: "nearest" }), 80);
  };
  const drawerFormOpen = activePanel === "drawer";
  const recentOpen = activePanel === "recent";
  const onlinePaymentsOpen = activePanel === "payments";
  const onlineOrdersOpen = activePanel === "orders";
  const registerToolsOpen = activePanel === "tools";
  const [drawerReason, setDrawerReason] = useState("Make change");
  const [drawerCustomReason, setDrawerCustomReason] = useState("");
  const [drawerBusy, setDrawerBusy] = useState(false);
  // Register Tools remount key — the prominent Close Register button routes
  // into the EXISTING Close Day workflow by remounting RegisterTab with
  // sh_register_default_tab preset (its documented deep-link mechanism).
  const [registerToolsKey, setRegisterToolsKey] = useState(0);
  const registerToolsRef = useRef(null);
  useEffect(() => {
    const check = () => checkPosHealth().then((r) => setPrinterReady(r.ready));
    check();
    const t = setInterval(check, 30000);
    return () => clearInterval(t);
  }, []);

  const openCloseoutWorkflow = () => {
    try { localStorage.setItem("sh_register_default_tab", "closeout"); } catch { /* ignore */ }
    setActivePanel("tools");
    setRegisterToolsKey((k) => k + 1);
    // The tools panel now lives directly beneath the register controls, so
    // this is a small "make sure the panel header is on screen" nudge (a
    // no-op when it's already visible) — not the old 8,000px page jump.
    setTimeout(() => registerToolsRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }), 60);
  };

  const submitManualDrawer = async () => {
    const reason = drawerReason === "Other" ? drawerCustomReason.trim() : drawerReason;
    if (!reason || reason.length < 3) { toast.error("Enter a reason (3+ characters)"); return; }
    setDrawerBusy(true);
    try {
      const { data } = await api.post("/admin/pos/open-drawer", { reason });
      const result = await posOpenDrawer(data.open_drawer_token);
      if (result.ok) { toast.success("Drawer opened"); setActivePanel((cur) => (cur === "drawer" ? null : cur)); setDrawerCustomReason(""); }
      else toast.error(result.error || "Drawer failed to open");
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not authorize drawer open");
    }
    setDrawerBusy(false);
  };

  const registerOpen = registerStatus?.status === "OPEN";

  // ── Today's Visits — the operational arrival/pickup roster ───────────────
  // A thin front-end over the EXISTING operational roster (GET
  // /employee/roster-today) and the EXISTING check-in/check-out endpoints —
  // checked_in_at/checked_out_at/status on the booking document remain the
  // only source of truth. Never a second attendance collection.
  const [roster, setRoster] = useState([]);
  const [rosterLoading, setRosterLoading] = useState(true);
  const [visitsTab, setVisitsTab] = useState("expected");
  const [visitsSearch, setVisitsSearch] = useState("");
  const [visitsExpanded, setVisitsExpanded] = useState(false);
  const VISITS_COLLAPSED_LIMIT = 5;
  const [checkInBusyId, setCheckInBusyId] = useState(null);
  const [quickCheckinOpen, setQuickCheckinOpen] = useState(false);
  // Walk-in intake: someone not on file, here for a quick service. Creating
  // the record is never the goal on its own — the point is to serve the dog —
  // so the new pair is handed straight to the booking modal.
  const [walkInOpen, setWalkInOpen] = useState(false);
  const [walkInBooking, setWalkInBooking] = useState(null);
  // "Sell photos" — always there (owner, 2026-12-06: "selling photos should
  // always be available"), for staff who could open the Photo Specials and
  // Events screens anyway (the server asks for the same permission). It opens
  // their own sale screen; see SellPhotosModal. The list says what is on
  // today (the window opens on it) and what else can be picked; it is read
  // again each time the window opens, so a special set up today is there.
  // null = not read yet, false = could not be read.
  const canSellPhotos = can("manage_events");
  const [photoPlaces, setPhotoPlaces] = useState(null);
  const [sellPhotosOpen, setSellPhotosOpen] = useState(false);
  const loadPhotoPlaces = useCallback(() => {
    if (!canSellPhotos) return;
    loadPhotoSales().then(setPhotoPlaces).catch(() => setPhotoPlaces((had) => had || false));
  }, [canSellPhotos]);
  useEffect(() => { loadPhotoPlaces(); }, [loadPhotoPlaces]);
  const photosToday = (photoPlaces || []).filter((p) => p.today);
  // Front Desk V2 — "Book a Service" quick action opens the SAME existing
  // AdminBookingModal used everywhere else, just without the check-in preset.
  const [bookServiceOpen, setBookServiceOpen] = useState(false);
  // First-use staff guidance card — contextual help only, dismiss per visit.
  const [guideDismissed, setGuideDismissed] = useState(false);
  const visitsRef = useRef(null);
  const jumpToVisits = (tab) => {
    setVisitsTab(tab); setVisitsExpanded(false);
    setTimeout(() => visitsRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }), 60);
  };

  const loadRoster = () => api.get("/employee/roster-today")
    .then(({ data }) => { const rows = data.roster || []; setRoster(rows); return rows; })
    .catch(() => { setRoster([]); return []; })
    .finally(() => setRosterLoading(false));
  useEffect(() => { loadRoster(); }, []);
  // 45s cadence — a lean single-endpoint roster poll, not a dashboard-style
  // reload. Auto-pauses while CheckoutModal/AdminBookingModal hold the
  // shared edit lock (see useEditLock in those components).
  useLiveRefresh(loadRoster, { intervalMs: 45_000 });

  const rosterCounts = useMemo(() => visitCounts(roster), [roster]);
  // Overdue pickups — dogs still on-site past their stay's scheduled end.
  // Real roster data (isMissedCheckout), never a fabricated "pickups" metric.
  const overduePickups = useMemo(
    () => roster.filter((r) => classifyVisit(r) === "on_site" && isMissedCheckout(r)).length,
    [roster],
  );
  const visitsFiltered = useMemo(
    () => sortVisits(filterVisits(roster, visitsTab, visitsSearch), visitsTab),
    [roster, visitsTab, visitsSearch],
  );
  const visitsVisible = visitsExpanded ? visitsFiltered : visitsFiltered.slice(0, VISITS_COLLAPSED_LIMIT);

  // Real dog photo per visible roster row, fetched lazily and cached by dog
  // id — the roster poll itself (GET /employee/roster-today) deliberately
  // never carries photos, so a 45s auto-refresh doesn't resend the same
  // image bytes for dogs that haven't changed. Only fetches for rows
  // actually on screen, same pattern as AdminBookingModal's dogPhotos.
  const [dogPhotos, setDogPhotos] = useState({});
  const fetchedPhotoIdsRef = useRef(new Set());
  // React 18 StrictMode (frontend/src/index.js) mounts every component once,
  // tears it down, then mounts it again, purely in dev, to surface missing
  // cleanup. A ref flipped true ONLY in the cleanup and never reset on
  // (re)mount stays stuck true forever after that dance, silently dropping
  // every setState this guard protects for the rest of the component's real
  // life — reset it on mount too, not just on unmount.
  const unmountedRef = useRef(false);
  useEffect(() => { unmountedRef.current = false; return () => { unmountedRef.current = true; }; }, []);
  useEffect(() => {
    const ids = visitsVisible.map((r) => r.dog_id).filter((id) => id && !fetchedPhotoIdsRef.current.has(id));
    ids.forEach((id) => {
      fetchedPhotoIdsRef.current.add(id);
      api.get(`/dogs/${id}`)
        .then(({ data }) => { if (!unmountedRef.current) setDogPhotos((prev) => ({ ...prev, [id]: data?.photo || "" })); })
        .catch(() => { if (!unmountedRef.current) setDogPhotos((prev) => ({ ...prev, [id]: "" })); });
    });
  }, [visitsVisible]);

  const captureGeo = () => new Promise((resolve) => {
    if (!navigator.geolocation) return resolve({});
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy_m: pos.coords.accuracy }),
      () => resolve({}),
      { enableHighAccuracy: true, timeout: 5000, maximumAge: 30000 },
    );
  });
  const [checkoutLoadingId, setCheckoutLoadingId] = useState(null);

  // ── Product catalog ──────────────────────────────────────────────────────
  // Front Desk product/register-integration fix — this used to call
  // /pos/products (physical retail products only, and its own dead
  // free-text /pos/products/categories distinct-value list) which is why
  // items configured only as credit packs/training programs, or under the
  // real category taxonomy, never appeared here ("No products found" even
  // though items existed and were marked Show on Register). Now loads the
  // SAME canonical catalog Shop Manager/the client Shop already use
  // (products + credit packs + training programs, one `kind`-tagged list),
  // just filtered on show_at_register instead of show_online/
  // available_online — not a second product system.
  const [products, setProducts] = useState([]);
  const [activeCategory, setActiveCategory] = useState("");
  const [productSearch, setProductSearch] = useState("");
  const loadProducts = (clientId) => {
    return api.get("/pos/catalog", { params: clientId ? { client_id: clientId } : {} })
      .then(({ data }) => { const items = data?.items || []; setProducts(items); return items; })
      .catch(() => { setProducts([]); return []; });
  };
  useEffect(() => { loadProducts(); }, []);

  // Cart lines snapshot their price at add-time, but switching which client
  // is selected (or clearing back to Walk-in) re-resolves grandfathered
  // pricing — without this, a line already in the cart would keep showing
  // its old price/badge even though the actual charge at checkout has moved
  // on, which is exactly the kind of mismatch a cashier must never see.
  const CATALOG_ID_FIELD = { retail: "product_id", credit_pack: "pack_id", training_program: "program_id" };
  const CATALOG_KIND_FOR_CART = { retail: "product", credit_pack: "credit_pack", training_program: "training_program" };
  const resyncCartPricing = (items) => {
    setCartLines((lines) => lines.map((l) => {
      const idField = CATALOG_ID_FIELD[l.kind];
      if (!idField) return l; // custom lines have no catalog counterpart
      const match = items.find((it) => it.kind === CATALOG_KIND_FOR_CART[l.kind] && it.id === l[idField]);
      if (!match) return l;
      if (l.variant_id) {
        // Variant pricing never carries a per-client override (see addItem) —
        // just re-read the matched variant's own current price.
        const variant = match.variants?.find((v) => v.id === l.variant_id);
        if (!variant) return l; // the variant itself vanished — leave the line as last known, checkout will refuse it cleanly
        return { ...l, unit_price: variant.price, list_price: variant.price, has_price_override: false };
      }
      return { ...l, unit_price: match.effective_price, list_price: match.list_price, has_price_override: match.has_price_override };
    }));
  };

  // Categories are generated from whatever's actually in the loaded
  // catalog's real taxonomy (category_id/category_name) — never hardcoded,
  // and never the old dead free-text `category` field new items don't set.
  const categoryPills = useMemo(() => {
    const map = new Map();
    for (const p of products) {
      if (!p.category_id) continue;
      if (!map.has(p.category_id)) map.set(p.category_id, { id: p.category_id, label: p.category_name || "Category", count: 0 });
      map.get(p.category_id).count += 1;
    }
    return Array.from(map.values()).sort((a, b) => a.label.localeCompare(b.label));
  }, [products]);

  const filteredProducts = useMemo(() => {
    const q = productSearch.trim().toLowerCase();
    return products.filter((p) => {
      if (activeCategory && p.category_id !== activeCategory) return false;
      if (!q) return true;
      const variantText = (p.variants || []).flatMap((v) => [v.name, v.sku]);
      const haystack = [p.name, stripHtmlTags(p.description), p.sku, p.category_name, p.category, p.service_type, p.program_type, ...variantText]
        .filter(Boolean).join(" ").toLowerCase();
      return haystack.includes(q);
    });
  }, [products, activeCategory, productSearch]);

  // Barcode scanner support — a USB/Bluetooth scanner is just a keyboard: it
  // types the code into whatever's focused, then sends Enter. A cashier
  // typing a partial name and hitting Enter must never auto-add something —
  // only an EXACT sku match does, which is what a real scan always produces
  // (never a substring match the way the live search-as-you-type above is).
  const productSearchRef = useRef(null);
  const scanProductBySku = (e) => {
    if (e.key !== "Enter") return;
    const code = productSearch.trim().toLowerCase();
    if (!code) return;
    for (const p of products) {
      if (p.kind !== "product") continue;
      if ((p.sku || "").trim().toLowerCase() === code) { addItem(p); setProductSearch(""); productSearchRef.current?.focus(); return; }
      // A variant's own barcode identifies the exact option — skip the
      // picker and add it directly, same as scanning a plain product does.
      const variant = (p.variants || []).find((v) => (v.sku || "").trim().toLowerCase() === code);
      if (variant) { addItem(p, variant); setProductSearch(""); productSearchRef.current?.focus(); return; }
    }
    toast.error(`No product found for code "${productSearch.trim()}"`);
  };

  // Declared here (ahead of the Client panel section below) because the
  // cart/pricing logic that follows needs to read it — addItem's
  // client-required guard and the live pricing-preview effect both key off
  // which client (if any) is selected.
  const [selectedClient, setSelectedClient] = useState(null);

  // ── Cart ─────────────────────────────────────────────────────────────────
  const [cartLines, setCartLines] = useState([]);
  const [discount, setDiscount] = useState(null);
  const [priced, setPriced] = useState(null);
  // A stocked Printify item that came up short (some stock, not enough) —
  // resolved per line, keyed "productId:variantId" (see cartLinesPayload
  // below and PrintifyStockDecisionModal). null/absent means "no decision
  // made/needed yet"; the server only ever actually asks for one when a
  // line's stock is genuinely partial.
  const [printifyStockChoices, setPrintifyStockChoices] = useState({});
  // The shortfall list from a 409 "printify_stock_decision_needed" refusal
  // — non-null opens PrintifyStockDecisionModal.
  const [printifyStockDecision, setPrintifyStockDecision] = useState(null);

  // Maps a catalog item's `kind` ("product"|"credit_pack"|"training_program")
  // to the cart line "kind" + the id field that line stores it under. Retail
  // keeps its historical "retail"/"product_id" naming (unchanged wire shape
  // for /pos/sales); packs/programs are new cart line kinds.
  const CART_KIND = { product: "retail", credit_pack: "credit_pack", training_program: "training_program" };
  const CART_ID_FIELD = { retail: "product_id", credit_pack: "pack_id", training_program: "program_id" };

  // A product with variants (e.g. sizes) can't be added directly from the
  // tile — tapping it opens this picker instead; addItem is then called
  // with the chosen variant. null when no picker is open.
  const [variantPickerItem, setVariantPickerItem] = useState(null);
  // Which color's size list is showing in the picker below — only
  // meaningful once that item's variants actually group by color (a
  // Printify item can easily carry 70+ variants); reset every time the
  // picker opens for a (possibly different) item.
  const [variantPickerColor, setVariantPickerColor] = useState(null);
  useEffect(() => { setVariantPickerColor(null); }, [variantPickerItem]);

  const addItem = (item, variant, personalization) => {
    const cartKind = CART_KIND[item.kind];
    if (cartKind !== "retail" && !selectedClient) {
      toast.error(item.kind === "credit_pack"
        ? "Select a client first — credit packs are tied to a client's account."
        : "Select a client first — training programs are tied to a client's account.");
      return;
    }
    if (item.kind === "product" && variant && item.sales_destination !== "printify") {
      // Printify makes each size on demand — never a real stock_on_hand to
      // check here (same bypass as the register's own pricing/commit, see
      // backend's price_pos_cart and _create_pos_sale_impl).
      const inCart = cartLines.find((l) => l.kind === "retail" && l.product_id === item.id && l.variant_id === variant.id)?.qty || 0;
      if (inCart + 1 > Number(variant.stock_on_hand || 0) + 0.0005) {
        toast.error(`Only ${variant.stock_on_hand} in stock for ${item.name} (${variant.name}).`);
        return;
      }
    } else if (item.kind === "product" && !variant && item.track_inventory) {
      // `!variant` matters now that a Printify product can carry
      // track_inventory too (register-only stock-first fulfillment) — a
      // Printify product always has at least one variant, so it's already
      // routed through the branch above (which correctly skips it); without
      // this guard it would ALSO match here and get checked against this
      // product's own stock_on_hand field, which is never populated for a
      // variant-based product and would refuse every add outright. Letting
      // it through here is what lets the actual sale attempt ask the
      // cashier a real question instead of a client-side guess blocking it
      // before the register even tries.
      const inCart = cartLines.find((l) => l.kind === "retail" && l.product_id === item.id && !l.variant_id)?.qty || 0;
      if (inCart + 1 > Number(item.stock_on_hand || 0) + 0.0005) {
        // stock_on_hand here is what the register can sell: the shelf less
        // what online buyers are paying for (audit #59).
        const held = Number(item.stock_held || 0);
        toast.error(held > 0
          ? `Only ${item.stock_on_hand} available for ${item.name} — ${held} held for an online order being paid.`
          : `Only ${item.stock_on_hand} in stock for ${item.name}.`);
        return;
      }
    }
    const idField = CART_ID_FIELD[cartKind];
    setCartLines((lines) => {
      // A personalized line is one specific physical item (its own Name/
      // Phone/etc.) — it never merges into an existing line, even an
      // identical-looking one; each tap is its own line, same "one at a
      // time" rule the backend enforces (_normalize_cart_lines).
      const idx = personalization ? -1
        : lines.findIndex((l) => l.kind === cartKind && l[idField] === item.id && (l.variant_id || null) === (variant?.id || null));
      if (idx >= 0) {
        const copy = [...lines];
        copy[idx] = { ...copy[idx], qty: copy[idx].qty + 1 };
        return copy;
      }
      return [...lines, {
        kind: cartKind, [idField]: item.id, name: variant ? `${item.name} — ${variant.name}` : item.name,
        variant_id: variant?.id, variant_name: variant?.name,
        unit_price: variant ? variant.price : item.effective_price,
        list_price: variant ? variant.price : item.list_price,
        has_price_override: variant ? false : item.has_price_override, qty: 1,
        // Printify POD — needs a pickup-or-ship choice before checkout; see
        // the printifyFulfillment gate around completeSale() below.
        sales_destination: item.kind === "product" ? item.sales_destination : null,
        personalization: personalization || undefined,
      }];
    });
    setVariantPickerItem(null);
    setPersonalizationItem(null);
  };

  // A product needing personalization (e.g. a pet tag's Name/Phone) can't
  // go straight to cart from a tile or the size picker — this form asks
  // for it first. { item, variant } while open, null when closed.
  const [personalizationItem, setPersonalizationItem] = useState(null);
  const [personalizationValues, setPersonalizationValues] = useState({});

  const requestAdd = (item, variant) => {
    if (item.kind === "product" && item.personalization_fields?.length > 0) {
      setVariantPickerItem(null);
      setPersonalizationValues({});
      setPersonalizationItem({ item, variant });
      return;
    }
    addItem(item, variant);
  };

  const submitPersonalization = () => {
    const { item, variant } = personalizationItem;
    const missing = (item.personalization_fields || []).filter((f) => !(personalizationValues[f] || "").trim());
    if (missing.length) { toast.error(`Enter: ${missing.join(", ")}`); return; }
    const values = {};
    for (const f of item.personalization_fields) values[f] = personalizationValues[f].trim();
    addItem(item, variant, values);
  };

  const openItem = (item) => {
    if (item.kind === "product" && item.variants?.length > 0) { setVariantPickerItem(item); return; }
    requestAdd(item);
  };
  const updateQty = (i, delta) => setCartLines((lines) => {
    if (lines[i]?.personalization && delta > 0) {
      toast.error("Scan or tap this item again to add another — each one needs its own details.");
      return lines;
    }
    const copy = [...lines];
    const nextQty = Math.round((copy[i].qty + delta) * 100) / 100;
    if (nextQty <= 0) { copy.splice(i, 1); return copy; }
    copy[i] = { ...copy[i], qty: nextQty };
    return copy;
  });
  const removeLine = (i) => setCartLines((lines) => lines.filter((_, idx) => idx !== i));
  const resetCart = () => { setDropoffNotice(null); setCartLines([]); setDiscount(null); setPriced(null); setPrintifyFulfillment(null); setPrintifyStockChoices({}); setPrintifyStockDecision(null); };

  const [customOpen, setCustomOpen] = useState(false);
  // Step 4C-1 — a custom line must say what it IS: merchandise (taxable
  // retail goods) or a service (never sales-taxable). Structured — the
  // backend decides tax from this, never from the description text.
  // No default: the register only taxes what staff tell it to (audit: nail-trim tax).
  const [customKind, setCustomKind] = useState(null);
  const [customDesc, setCustomDesc] = useState("");
  const [customAmount, setCustomAmount] = useState("");
  const [customReason, setCustomReason] = useState("");
  const customReady = customDesc.trim() && Number(customAmount) > 0 && customReason.trim().length >= 3 && customKind;
  const addCustom = () => {
    if (!customDesc.trim() || !(Number(customAmount) > 0) || customReason.trim().length < 3) {
      toast.error("Custom item needs a description, a positive amount, and a reason (3+ characters).");
      return;
    }
    if (!customKind) {
      toast.error("Say whether this is merchandise (taxable) or a service (no sales tax).");
      return;
    }
    setCartLines((lines) => [...lines, {
      kind: "custom", description: customDesc.trim(),
      custom_amount: Number(customAmount), custom_reason: customReason.trim(),
      custom_kind: customKind,
    }]);
    setCustomOpen(false); setCustomDesc(""); setCustomAmount(""); setCustomReason(""); setCustomKind(null);
  };

  // Selling a gift card. It is a cart line like any other, so it rings on
  // one receipt with whatever else is being bought, and it is never taxed —
  // the tax lands on what the card is eventually spent on.
  const [giftOpen, setGiftOpen] = useState(false);
  const [giftAmount, setGiftAmount] = useState("");
  const [giftRecipient, setGiftRecipient] = useState("");
  // A printed card off the rack. Leave it blank and the sale mints a brand
  // new code instead; fill it in and the sale LOADS the card the customer is
  // already holding, so the code on the plastic is the code with the money.
  const [giftStockCode, setGiftStockCode] = useState("");
  // What the rack card turned out to be. A denomination card fills its own
  // amount in and locks it, so the price on the plastic and the price rung
  // cannot drift apart — the backend refuses a mismatch anyway, but finding
  // out by error message while a customer waits is a poor way to learn it.
  const [giftStockCard, setGiftStockCard] = useState(null);
  // True when the code belongs to a card somebody already owns, so this line
  // adds to it rather than selling a new one.
  const [giftTopup, setGiftTopup] = useState(false);
  // An address turns this into a DIGITAL card: no plastic, the code is
  // emailed, and the email is the card.
  const [giftEmail, setGiftEmail] = useState("");
  const lookupStockCard = async () => {
    const code = giftStockCode.trim();
    if (!code) { setGiftStockCard(null); setGiftTopup(false); return; }
    try {
      const { data } = await api.get(`/gift-cards/lookup/${encodeURIComponent(code)}`);
      if (data?.status === "voided") {
        setGiftStockCard(null);
        toast.error("That card was voided.");
        return;
      }
      if (data?.status !== "stock") {
        // Already somebody's card. Adding to it is a sale like any other:
        // money in, balance up. The operator is shown the balance so a
        // mistyped code looks wrong before they take any money.
        setGiftStockCard(data);
        setGiftTopup(true);
        setGiftAmount("");
        return;
      }
      setGiftStockCard(data);
      setGiftTopup(false);
      if (data.face_value != null) setGiftAmount(String(data.face_value));
    } catch (e) {
      setGiftStockCard(null);
      setGiftTopup(false);
      toast.error(formatErr(e) || "No card with that code.");
    }
  };
  const addGiftCard = () => {
    const amount = Number(giftAmount);
    if (!(amount > 0)) { toast.error("Enter what the gift card is worth."); return; }
    const stock = giftStockCode.trim();
    setCartLines((lines) => [...lines, {
      kind: "gift_card", gift_card_amount: Math.round(amount * 100) / 100,
      recipient_name: giftRecipient.trim(),
      gift_card_code: stock,
      gift_card_topup: giftTopup,
      gift_card_recipient_email: giftEmail.trim(),
      description: !stock ? `Gift card ${money(amount)}`
        : giftTopup ? `Top-up ${money(amount)} · ${stock}`
        : `Gift card ${money(amount)} · ${stock}`,
      qty: 1,
    }]);
    setGiftOpen(false); setGiftAmount(""); setGiftRecipient("");
    setGiftStockCode(""); setGiftStockCard(null); setGiftTopup(false);
    setGiftEmail("");
  };

  // Spending one. The balance is checked before it is offered as a tender,
  // so the desk finds out the card is empty while the customer is still
  // standing there rather than when the sale is submitted.
  const [giftCode, setGiftCode] = useState("");
  const [giftCard, setGiftCard] = useState(null);
  const [giftLookupBusy, setGiftLookupBusy] = useState(false);
  const lookupGiftCard = async () => {
    const code = giftCode.trim();
    if (!code) { toast.error("Enter the code from the card."); return; }
    setGiftLookupBusy(true);
    try {
      const { data } = await api.get(`/gift-cards/lookup/${encodeURIComponent(code)}`);
      setGiftCard(data);
      if (Number(data.balance || 0) <= 0) toast.error("That card has nothing left on it.");
    } catch (e) {
      setGiftCard(null);
      toast.error(e?.response?.data?.detail || "No gift card with that code.");
    }
    setGiftLookupBusy(false);
  };

  const [discountOpen, setDiscountOpen] = useState(false);
  const [discountKind, setDiscountKind] = useState("fixed");
  const [discountValue, setDiscountValue] = useState("");
  const [discountReason, setDiscountReason] = useState("");
  const applyDiscount = () => {
    if (!(Number(discountValue) > 0) || discountReason.trim().length < 3) {
      toast.error("Discount needs a positive value and a reason (3+ characters).");
      return;
    }
    setDiscount({ kind: discountKind, value: Number(discountValue), reason: discountReason.trim() });
    setDiscountOpen(false);
  };

  // One unified checkout — every cart line kind (retail, custom, credit
  // pack, training program) is priced and eventually submitted together in
  // ONE request to POST /pos/checkout, so a mixed cart is always exactly
  // one financial transaction (one sale, one receipt, one register event)
  // instead of several unrelated ones.
  const cartLinesPayload = (stockChoicesOverride) => {
    // A just-resolved decision is passed in directly (see
    // confirmPrintifyStockDecision) rather than read from state — state set
    // immediately before this runs in the same tick wouldn't be visible yet.
    const stockChoices = stockChoicesOverride || printifyStockChoices;
    return cartLines.map((l) => {
      if (l.kind === "custom") return { kind: "custom", description: l.description, custom_amount: l.custom_amount, custom_reason: l.custom_reason, custom_kind: l.custom_kind || "merchandise" };
      if (l.kind === "gift_card") return { kind: "gift_card", gift_card_amount: l.gift_card_amount, recipient_name: l.recipient_name || null, gift_card_code: l.gift_card_code || null, gift_card_topup: !!l.gift_card_topup, gift_card_recipient_email: l.gift_card_recipient_email || null, qty: 1 };
      if (l.kind === "credit_pack") return { kind: "credit_pack", pack_id: l.pack_id, qty: l.qty };
      if (l.kind === "training_program") return { kind: "training_program", program_id: l.program_id, qty: l.qty };
      return {
        kind: "retail", product_id: l.product_id, variant_id: l.variant_id || null, qty: l.qty, personalization: l.personalization || null,
        // Set only once the cashier has resolved a stocked Printify item
        // that came up short — every other line leaves this unset, which
        // the server reads as "no decision yet" and is fine, since it's
        // only ever actually consulted for that one case.
        printify_use_stock: stockChoices[`${l.product_id}:${l.variant_id || ""}`] ?? null,
      };
    });
  };

  // A cart with a Printify-fulfilled line needs the pickup-or-ship choice
  // before payment (see _create_pos_sale_impl) — declared here, above the
  // live cart-preview effect right below, which reads both to price
  // Printify's own real shipping cost the moment a choice is made.
  const hasPrintifyLine = cartLines.some((l) => l.sales_destination === "printify");
  const [printifyFulfillment, setPrintifyFulfillment] = useState(null); // {method, shipping_address} | null

  useEffect(() => {
    if (cartLines.length === 0) { setPriced(null); return; }
    const t = setTimeout(() => {
      api.post("/pos/checkout/preview", {
        lines: cartLinesPayload(), discount, client_id: selectedClient?.id || null,
        // Once a pickup-or-ship choice is made, the live total reflects
        // Printify's own real shipping cost for "ship" immediately —
        // never a surprise only discovered at tender time.
        printify_fulfillment: hasPrintifyLine ? printifyFulfillment : null,
      })
        .then(({ data }) => setPriced(data))
        .catch((e) => { toast.error(e?.response?.data?.detail || "Could not price the cart"); setPriced(null); });
    }, 200);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(cartLines), JSON.stringify(discount), selectedClient?.id, JSON.stringify(printifyFulfillment)]);

  // ── Client panel ─────────────────────────────────────────────────────────
  const [clientQuery, setClientQuery] = useState("");
  const [clientResults, setClientResults] = useState([]);
  // Phase 6 — POS no longer downloads the full decorated client directory
  // just to find one customer. Debounced server search returns at most eight
  // matching rows and still includes the credit/account fields pricing needs.
  useEffect(() => {
    const needle = clientQuery.trim();
    if (needle.length < 2) { setClientResults([]); return undefined; }
    let cancelled = false;
    const timer = setTimeout(() => {
      api.get("/clients/options", { params: { q: needle, limit: 8 } })
        .then(({ data }) => { if (!cancelled) setClientResults(data || []); })
        .catch(() => { if (!cancelled) setClientResults([]); });
    }, 200);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [clientQuery]);
  // Sourced from the SAME roster Today's Visits reads (never a second,
  // independently-fetched definition of "this client's bookings today") —
  // this is also how ongoing boarding stays that began before today stay
  // visible here, since the roster query itself now covers that range.
  // A family's dogs today — and, on a friends & family booking, the friends'
  // dogs it pays for (checked in and out from here like its own).
  const clientBookings = useMemo(
    () => (selectedClient ? roster.filter((r) => r.client_id === selectedClient.id || r.bill_to_client_id === selectedClient.id) : []),
    [roster, selectedClient],
  );
  const dogLabel = (b) => (selectedClient && b.client_id !== selectedClient.id ? `${b.dog_name} · ${b.client_name}'s dog` : b.dog_name);
  const [clientInvoice, setClientInvoice] = useState(null);
  const [clientInvoiceError, setClientInvoiceError] = useState(false);
  const refreshClientInvoice = (clientId) => {
    // Operational lookup gated by take_payments (not finance_reports) — a
    // cashier allowed to collect a payment can always see whether an unpaid
    // invoice exists. A failed request is an ERROR, never "no invoice".
    setClientInvoiceError(false);
    api.get(`/clients/${clientId}/open-invoices`)
      .then(({ data }) => {
        const invoices = Array.isArray(data?.invoices) ? data.invoices : [];
        setClientInvoice(invoices.find((i) => i.balance > 0.005) || null);
      })
      .catch(() => { setClientInvoice(null); setClientInvoiceError(true); });
  };

  const pickClient = (c) => {
    setSelectedClient(c); setClientQuery("");
    // Re-resolve grandfathered/client-specific pricing for this client, and
    // re-price any lines already in the cart to match (see resyncCartPricing).
    loadProducts(c.id).then(resyncCartPricing);
    refreshClientInvoice(c.id);
  };
  const clearClient = () => {
    setSelectedClient(null); setClientInvoice(null);
    // Credit packs/training programs are always tied to a client account —
    // dropping to Walk-in means any such lines can no longer be sold.
    setCartLines((lines) => {
      const dropped = lines.filter((l) => l.kind === "credit_pack" || l.kind === "training_program");
      if (dropped.length > 0) toast.error("Removed credit packs/training programs from the cart — they require a client.");
      return lines.filter((l) => l.kind !== "credit_pack" && l.kind !== "training_program");
    });
    // Revert catalog + any remaining (retail) cart lines to standard walk-in pricing.
    loadProducts().then(resyncCartPricing);
  };

  const [checkoutBooking, setCheckoutBooking] = useState(null);
  const [services, setServices] = useState([]);
  useEffect(() => { api.get("/services").then(({ data }) => setServices(data || [])).catch(() => {}); }, []);
  const [showTakePayment, setShowTakePayment] = useState(false);

  // Shared by both Today's Visits' "Check Out" button and the client
  // panel's — fetches the full booking (credit_value/actual_price/add_ons/
  // etc., none of which the lean roster row carries) before opening the
  // existing CheckoutModal, so pricing/credits/discounts all resolve
  // exactly as they do everywhere else that opens this same modal.
  const openCheckoutFor = async (bookingId) => {
    setCheckoutLoadingId(bookingId);
    try {
      const { data } = await api.get(`/bookings/${bookingId}`);
      setCheckoutBooking(data);
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "Could not open checkout");
    }
    setCheckoutLoadingId(null);
  };

  // ── Take payment at drop-off (owner request) ────────────────────────────
  // For a dog that is here: ask the server which pack covers the visit
  // (backend domains/bookings/dropoff_pay.py), pick the client and put that
  // pack in the cart. The sale itself is the ordinary register sale below —
  // cash with change, or the card reader — and pickup then uses the credits,
  // so there is nothing to collect. Nothing here takes money by itself.
  const [dropoffPayBusyId, setDropoffPayBusyId] = useState(null);
  const [dropoffNotice, setDropoffNotice] = useState(null);   // what the cart's drop-off pack is for, and what it does not cover
  const dropoffPayBusyRef = useRef(false);
  const cartPanelRef = useRef(null);
  // Right after Check In (owner: "I clicked check in and it just checked in the
  // dog and that was it"): if there is something to sell for this visit, ASK
  // — one tap either way. Nothing is asked when credits already cover the
  // visit or it can't be paid with credits, so most check-ins stay one tap.
  // Never blocks or undoes the check-in: any failure here is silent.
  const offerPaymentAfterCheckIn = async (row) => {
    try {
      const { data: offer } = await api.get(`/bookings/${row.booking_id}/dropoff-pay-options`);
      const pack = offer?.offer ? (offer.packs || [])[0] : null;
      if (!pack) return;
      const qty = Math.max(1, Number(pack.quantity || 1));
      const who = (offer.dogs || []).filter(Boolean).join(" & ") || row.dog_name;
      const ok = await confirm({
        title: `Take payment now for ${who}?`,
        body: `${qty > 1 ? `${qty} × ` : ""}${pack.name} — $${Number(pack.total ?? pack.price).toFixed(2)} covers this visit. `
          + `${(offer.notes || []).join(" ")} Choose "Not now" to take payment at pickup as usual.`,
        confirmText: "Take payment",
        cancelText: "Not now",
        tone: "info",   // a question, not a warning
      });
      if (ok) await takeDropoffPayment(row, offer);
    } catch (_e) { /* the dog is checked in; payment can still be taken from the On-Site row */ }
  };

  const takeDropoffPayment = async (row, knownOffer = null) => {
    if (dropoffPayBusyRef.current) return;
    dropoffPayBusyRef.current = true;
    setDropoffPayBusyId(row.booking_id);
    try {
      const offer = knownOffer || (await api.get(`/bookings/${row.booking_id}/dropoff-pay-options`)).data;
      const pack = offer?.offer ? (offer.packs || [])[0] : null;
      if (!pack) {
        // Covered by credits already, a dollars-only service, and so on: say why.
        (offer?.covered ? toast.success : toast.error)(offer?.reason || "There is nothing to take payment for on this visit right now.");
        return;
      }
      if (cartLines.length > 0 && selectedClient?.id !== offer.client_id) {
        toast.error("Finish or clear the sale in the cart first, then take this payment.");
        return;
      }
      const { data: client } = await api.get(`/clients/${offer.client_id}`);
      setSelectedClient(client); setClientQuery("");
      refreshClientInvoice(client.id);
      const items = await loadProducts(client.id);
      resyncCartPricing(items);
      const item = items.find((it) => it.kind === "credit_pack" && it.id === pack.id);
      if (!item) {
        toast.error(`${pack.name} isn't on the register right now. Take payment at pickup.`);
        return;
      }
      const qty = Math.max(1, Number(pack.quantity || 1));
      setCartLines((lines) => {
        const line = {
          kind: "credit_pack", pack_id: item.id, name: item.name, unit_price: item.effective_price,
          list_price: item.list_price, has_price_override: item.has_price_override, qty,
        };
        const idx = lines.findIndex((l) => l.kind === "credit_pack" && l.pack_id === item.id);
        // Pressed twice for the same visit: still the quantity that covers it, never double.
        if (idx >= 0) { const copy = [...lines]; copy[idx] = { ...copy[idx], qty: Math.max(copy[idx].qty, qty) }; return copy; }
        return [...lines, line];
      });
      const who = (offer.dogs || []).filter(Boolean).join(" & ") || row.dog_name;
      // Credits cover the visit itself. What they do not cover (add-ons, a late
      // fee, a short daycare day being cheaper at pickup) comes from the server
      // and stays on screen by the cart until the sale is done — never a
      // blanket "nothing to collect at pickup".
      setDropoffNotice({
        title: `${qty > 1 ? `${qty} × ` : ""}${item.name} for ${who}`,
        body: "Take the payment below. Pickup will then use these credits for the visit.",
        notes: offer.notes || [],
        // Which visits this pack is for, so undoing one of those check-ins takes it back out of the cart.
        booking_ids: offer.booking_ids || [row.booking_id], pack_id: item.id,
      });
      toast.success(`${qty > 1 ? `${qty} × ` : ""}${item.name} is in the cart for ${who}. Take the payment below.`);
      cartPanelRef.current?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "Could not set up the drop-off payment");
    } finally {
      dropoffPayBusyRef.current = false;
      setDropoffPayBusyId(null);
    }
  };

  // ── Undo a check-in made by mistake (owner request) ─────────────────────
  // Puts the dog back to Expected and keeps the booking exactly as it was
  // (backend domains/bookings/undo_check_in.py). Asked first: it is one wrong
  // tap away from Check Out on the same row.
  const [undoCheckInBusyId, setUndoCheckInBusyId] = useState(null);
  const undoCheckInBusyRef = useRef(false);
  const undoCheckIn = async (row) => {
    if (undoCheckInBusyRef.current) return;
    const ok = await confirm({
      title: `Undo ${row.dog_name}'s check-in?`,
      body: `${row.dog_name} goes back to Expected. The booking, its add-ons and anything already paid stay as they are. `
        + `If ${row.dog_name} is going home, use Check Out instead.`,
      confirmText: "Undo check-in",
      cancelText: "Keep checked in",
      tone: "warning",
    });
    if (!ok || undoCheckInBusyRef.current) return;
    undoCheckInBusyRef.current = true;
    setUndoCheckInBusyId(row.booking_id);
    try {
      await api.post(`/bookings/${row.booking_id}/undo-check-in`);
      toast.success(`${row.dog_name}'s check-in was undone — back to Expected.`);
      // A drop-off pack waiting in the cart for this very visit goes with it,
      // or the next tap would sell credits for a dog that is not here.
      if (dropoffNotice && (dropoffNotice.booking_ids || []).includes(row.booking_id)) {
        const packId = dropoffNotice.pack_id;
        setCartLines((lines) => lines.filter((l) => !(l.kind === "credit_pack" && l.pack_id === packId)));
        setDropoffNotice(null);
      }
      loadRoster();
      if (selectedClient?.id === row.client_id) refreshClientInvoice(selectedClient.id);
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "Could not undo the check-in");
    } finally {
      undoCheckInBusyRef.current = false;
      setUndoCheckInBusyId(null);
    }
  };

  const doCheckIn = async (row, vaccineAck = false) => {
    setCheckInBusyId(row.booking_id);
    try {
      const geo = await captureGeo();
      await api.post(`/bookings/${row.booking_id}/check-in`, { ...geo, vaccine_ack: vaccineAck });
      toast.success(`${row.dog_name} checked in`);
      loadRoster();
      if (selectedClient?.id === row.client_id) refreshClientInvoice(selectedClient.id);
      setCheckInBusyId(null);
      offerPaymentAfterCheckIn(row);   // asks only when there is something to sell; never blocks
      return;
    } catch (e) {
      const detail = e.response?.data?.detail;
      const warn = vaccineWarningOf(e);
      if (warn) {
        const ok = await confirm({
          title: `Vaccine warning · ${warn.dog_name || row.dog_name}`,
          body: `${warn.message} Do not check in unless you have a verbal/written OK from the owner. Continue?`,
          confirmText: "Check in anyway",
          destructive: true,
        });
        if (ok) { await doCheckIn(row, true); return; }
        setCheckInBusyId(null);
        return;
      }
      toast.error(formatErr(detail) || "Check-in failed");
    }
    setCheckInBusyId(null);
  };

  // One-time guest dog on a visit already on today's list (owner request
  // 2026-11-26): the family's extra dog is saved on their file (GuestDogModal),
  // joins this visit through the same add-a-dog rule the booking screen uses
  // (same day, service and bill), and is checked in — it is standing right here.
  // Adding a dog to a booking needs the add-a-dog permission; saving a dog
  // needs clients_edit.
  const canGuestDog = canBookingEdit && canClientsEdit && friendsFamilyOn(auth);
  const [guestRow, setGuestRow] = useState(null);
  const addGuestToVisit = async (row, dog) => {
    // A refusal here is thrown back to the modal, which shows it; pressing Add
    // again reuses the dog just saved (the server never makes it twice).
    const { data } = await api.post(`/bookings/${row.booking_id}/group-dogs`, { dog_id: dog.id, addon_service_ids: [] });
    setGuestRow(null);
    try {
      const geo = await captureGeo();
      // The desk already confirmed "no vaccine records" for this guest today.
      await api.post(`/bookings/${data.booking.id}/check-in`, { ...geo, vaccine_ack: true });
      toast.success(`${dog.name} added as a guest and checked in`);
    } catch (e) {
      toast.error(`${dog.name} was added to the visit but is not checked in yet: ${formatErr(e.response?.data?.detail) || "check in from the list"}`);
    }
    loadRoster();
    if (selectedClient?.id === row.client_id) refreshClientInvoice(selectedClient.id);
  };

  // ── Tender / sale completion ─────────────────────────────────────────────
  const [tenderOpen, setTenderOpen] = useState(false);
  const [tenders, setTenders] = useState([]);
  const [tenderMethod, setTenderMethod] = useState("cash");
  const [tenderAmount, setTenderAmount] = useState("");
  const [cashReceived, setCashReceived] = useState("");
  const [tenderNotes, setTenderNotes] = useState("");
  const [saleBusy, setSaleBusy] = useState(false);
  const [saleResult, setSaleResult] = useState(null);
  const [saleIdemKey, setSaleIdemKey] = useState(() => crypto.randomUUID());
  const [hwBusy, setHwBusy] = useState({});
  // After a sale the receipt waits for a Yes or No, so a customer who
  // doesn't want one costs no paper (owner, 2026-11-10). Holds the print
  // token while the question is on screen.
  const [receiptAsk, setReceiptAsk] = useState(null);
  const [receiptPrinted, setReceiptPrinted] = useState(false);
  const answeringPrint = useRef(false);
  const [emailBusy, setEmailBusy] = useState(false);
  const [receiptViewOpen, setReceiptViewOpen] = useState(null); // receipt payload JSON, or null

  // ── Printify POD fulfillment (pickup vs. ship) ───────────────────────────
  // A cart with a Printify-fulfilled line needs this choice before payment —
  // the server refuses the sale without it (see _create_pos_sale_impl).
  // hasPrintifyLine/printifyFulfillment themselves are declared earlier
  // (right above the live cart-preview effect, which reads both).
  const [printifyModalOpen, setPrintifyModalOpen] = useState(false);

  // ── Stripe Terminal tender (Phase 4) ─────────────────────────────────────
  // null, or { paymentIntentId, phase: "waiting" | "error", error? }. The
  // sale itself only ever trusts the backend's own re-verification of the
  // PaymentIntent at commit time (see _create_pos_sale_impl) — this is just
  // the register watching for that same result so the cashier isn't
  // standing at a frozen screen.
  const [terminalCharge, setTerminalCharge] = useState(null);
  const terminalPollRef = useRef(null);
  const terminalStartingRef = useRef(false); // synchronous double-submit guard — React state lags a render behind a fast double-click
  const terminalPollBusyRef = useRef(false); // true while a poll tick's request is in flight, so a slow response can't overlap the next tick
  const stopTerminalPolling = () => {
    if (terminalPollRef.current) { clearInterval(terminalPollRef.current); terminalPollRef.current = null; }
    terminalPollBusyRef.current = false;
  };
  useEffect(() => () => stopTerminalPolling(), []); // stop polling if the screen unmounts mid-charge

  const addTerminalTender = (amount, piId) => {
    const row = { method: "stripe_terminal", amount: Math.round(amount * 100) / 100, provider_ref: piId };
    setTenders((t) => (t.some((x) => x.provider_ref === piId) ? t : [...t, row]));   // one charge is one line, however it was learned of
    const left = Math.max(0, Math.round((remaining - amount) * 100) / 100);
    setTenderAmount(String(left));
    setTerminalCharge(null);
  };

  // Two minutes with no answer: cancel the charge on the reader and ask whether
  // the card went through, rather than assume nothing was taken.
  const settleTimedOutTerminal = async (piId, amount) => {
    const went = () => { toast.success("The card had gone through — added to the sale."); addTerminalTender(amount, piId); };
    try {
      const { data } = await api.post(`/pos/terminal/charges/${piId}/cancel`);
      if (data?.already_succeeded) { went(); return; }
      setTerminalCharge({ paymentIntentId: piId, phase: "error", amount, error: "The reader didn't respond in time. Try again." });
    } catch {
      try {
        const { data: status } = await api.get(`/pos/terminal/charges/${piId}`);
        if (status.status === "succeeded") { went(); return; }
      } catch { /* still can't reach it */ }
      setTerminalCharge({ paymentIntentId: piId, phase: "error", amount,
        error: "Couldn't reach the card reader to check whether the card was charged. Check in Stripe before charging again." });
    }
  };

  const chargeTerminal = async () => {
    if (terminalStartingRef.current) return; // a second click/tap before the "waiting" state has rendered
    const amount = Number(tenderAmount);
    if (!(amount > 0)) { toast.error("Enter a positive amount"); return; }
    if (amount > remaining + 0.005) { toast.error(`Amount can't exceed the remaining ${money(remaining)} due`); return; }
    terminalStartingRef.current = true;
    setTerminalCharge({ paymentIntentId: null, phase: "waiting", amount });
    try {
      const { data } = await api.post("/pos/terminal/charges", {
        amount: Math.round(amount * 100) / 100, idempotency_key: crypto.randomUUID(),
      });
      const piId = data.payment_intent_id;
      setTerminalCharge({ paymentIntentId: piId, phase: "waiting", amount });
      const startedAt = Date.now();
      terminalPollRef.current = setInterval(async () => {
        // (Checked before the busy guard: a poll request that never returns must not hold the timeout off forever.)
        if (Date.now() - startedAt > 120000) { // ~2 minutes — the reader itself times out well before this
          stopTerminalPolling();
          terminalStartingRef.current = false;
          settleTimedOutTerminal(piId, amount);
          return;
        }
        if (terminalPollBusyRef.current) return; // previous tick's request hasn't resolved yet — never run two at once
        terminalPollBusyRef.current = true;
        try {
          const { data: status } = await api.get(`/pos/terminal/charges/${piId}`);
          if (status.status === "succeeded") {
            stopTerminalPolling();
            terminalStartingRef.current = false;
            addTerminalTender(amount, piId);
          } else if (status.status === "canceled" || (status.status === "requires_payment_method" && status.last_payment_error)) {
            // A plain cancellation (reader-side, or a stale cancel call) carries no
            // last_payment_error — only a decline does — but canceled is always terminal.
            stopTerminalPolling();
            terminalStartingRef.current = false;
            setTerminalCharge({ paymentIntentId: piId, phase: "error", amount, error: status.last_payment_error || "The card payment was canceled." });
          }
          // Any other status (requires_confirmation, processing, etc.) — keep polling, the customer is still at the reader.
        } catch {
          // A transient poll failure isn't the charge failing — just try again next tick.
        }
        terminalPollBusyRef.current = false;
      }, 1500);
    } catch (e) {
      terminalStartingRef.current = false;
      setTerminalCharge({ paymentIntentId: null, phase: "error", amount, error: e?.response?.data?.detail || "Could not start the card reader charge." });
    }
  };

  const cancelTerminalCharge = async () => {
    const piId = terminalCharge?.paymentIntentId;
    const amount = terminalCharge?.amount; // snapshot before state clears below — never re-read the (still-editable) amount field
    stopTerminalPolling();
    terminalStartingRef.current = false;
    setTerminalCharge(null);
    if (!piId) return;
    try {
      const { data } = await api.post(`/pos/terminal/charges/${piId}/cancel`);
      // The server doesn't fail a cancel that came too late: it says the card
      // already went through. Keep that payment on the sale, never drop it.
      if (data?.already_succeeded && amount > 0) {
        toast.success("The card was charged right as you canceled — added to the sale.");
        addTerminalTender(amount, piId);
      }
    } catch {
      // The cancel can fail for a reason that matters: the charge already
      // succeeded the instant before Cancel was clicked. One last status
      // check settles which actually happened, rather than silently
      // discarding a card that was genuinely charged.
      try {
        const { data: status } = await api.get(`/pos/terminal/charges/${piId}`);
        if (status.status === "succeeded" && amount > 0) {
          toast.success("The card was charged right as you canceled — added to the sale.");
          addTerminalTender(amount, piId);
        }
      } catch { /* can't reach the backend to settle it — nothing more to do from here */ }
    }
  };

  const total = priced?.total ?? 0;
  const tenderedSoFar = tenders.reduce((s, t) => s + t.amount, 0);
  const remaining = Math.max(0, Math.round((total - tenderedSoFar) * 100) / 100);
  // Change owed to the client: cash physically handed over beyond what was
  // applied. Carried onto the sale-complete screen so the number the cashier
  // needs most doesn't vanish the moment the tender is added.
  const changeDue = Math.round(tenders.reduce(
    (s, t) => s + (t.method === "cash" && t.tendered_amount ? Math.max(0, t.tendered_amount - t.amount) : 0), 0,
  ) * 100) / 100;

  const openTender = () => {
    if (!priced || cartLines.length === 0) { toast.error("Add something to the cart first"); return; }
    if (hasPrintifyLine && !printifyFulfillment) { setPrintifyModalOpen(true); return; }
    // A card already charged on the reader is real money: it stays on the sale
    // (see removeTender for giving it back). Everything else starts fresh.
    const charged = tenders.filter((t) => t.method === "stripe_terminal" && t.provider_ref);
    const chargedTotal = charged.reduce((s, t) => s + t.amount, 0);
    setTenders(charged); setTenderAmount(String(Math.max(0, Math.round((total - chargedTotal) * 100) / 100)));
    setCashReceived(""); setTenderNotes(""); setTenderMethod("cash");
    setTerminalCharge(null); // a declined/errored charge from a prior sale must never carry over
    setTenderOpen(true);
  };

  // Confirmed from the Printify fulfillment modal — saves the choice, then
  // falls straight through to the tender panel so the cashier isn't making
  // two separate taps to get to payment. Re-prices right here (awaited,
  // not left to the debounced background preview) so a "Ship" choice's
  // real Printify shipping cost is already in `total` before the tender
  // screen opens — never a stale, pre-shipping amount pre-filled in.
  const confirmPrintifyFulfillment = async (choice) => {
    setPrintifyFulfillment(choice);
    setPrintifyModalOpen(false);
    const charged = tenders.filter((t) => t.method === "stripe_terminal" && t.provider_ref);   // a charged card stays (see openTender)
    const chargedTotal = charged.reduce((s, t) => s + t.amount, 0);
    const lessCharged = (n) => String(Math.max(0, Math.round((Number(n || 0) - chargedTotal) * 100) / 100));
    setTenders(charged); setCashReceived(""); setTenderNotes(""); setTenderMethod("cash");
    setTerminalCharge(null);
    try {
      const { data } = await api.post("/pos/checkout/preview", {
        lines: cartLinesPayload(), discount, client_id: selectedClient?.id || null,
        printify_fulfillment: choice,
      });
      setPriced(data);
      setTenderAmount(lessCharged(data.total));
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not price the cart with that shipping choice");
      setTenderAmount(lessCharged(total));
    }
    setTenderOpen(true);
  };

  const addTender = () => {
    const amount = Number(tenderAmount);
    if (!(amount > 0)) { toast.error("Enter a positive amount"); return; }
    if (amount > remaining + 0.005) { toast.error(`Amount can't exceed the remaining ${money(remaining)} due`); return; }
    if (tenderMethod === "other" && !tenderNotes.trim()) { toast.error("A note is required for Other"); return; }
    if (tenderMethod === "gift_card") {
      if (!giftCard) { toast.error("Look the gift card up first."); return; }
      if (amount > Number(giftCard.balance || 0) + 0.005) {
        toast.error(`That card only has ${money(giftCard.balance)} left.`); return;
      }
    }
    const row = { method: tenderMethod, amount: Math.round(amount * 100) / 100, notes: tenderNotes.trim() || undefined };
    if (tenderMethod === "gift_card") row.gift_card_code = giftCard.code_display;
    if (tenderMethod === "cash") {
      const received = Number(cashReceived || amount);
      if (received < amount - 0.005) { toast.error("Cash received cannot be less than the amount applied"); return; }
      row.tendered_amount = Math.round(received * 100) / 100;
    }
    setTenders((t) => [...t, row]);
    const left = Math.max(0, Math.round((remaining - amount) * 100) / 100);
    setTenderAmount(String(left));
    setCashReceived(""); setTenderNotes("");
  };
  // Taking a line off. A card already charged on the reader is real money, so
  // it only comes off by being refunded to that card first (asked, never silent).
  const [refundingTender, setRefundingTender] = useState(false);
  const removeTender = async (i) => {
    const row = tenders[i];
    if (row?.method === "stripe_terminal" && row.provider_ref) {
      if (refundingTender) return;
      const ok = await confirm({
        title: `Refund ${money(row.amount)} to the card?`,
        body: "This card was already charged on the reader. Taking it off the sale sends the money back to the customer's card.",
        confirmText: "Refund the card",
        cancelText: "Keep it on the sale",
      });
      if (!ok) return;
      setRefundingTender(true);
      try {
        await api.post(`/pos/terminal/charges/${row.provider_ref}/refund-unused`);
        toast.success(`${money(row.amount)} refunded to the card.`);
      } catch (e) {
        toast.error(e?.response?.data?.detail || "Could not refund the card. It is still on the sale.");
        setRefundingTender(false);
        return;
      }
      setRefundingTender(false);
      setTenders((t) => t.filter((x) => x.provider_ref !== row.provider_ref));
      return;
    }
    setTenders((t) => t.filter((_, idx) => idx !== i));
  };
  const chargedCardOnSale = tenders.filter((t) => t.method === "stripe_terminal" && t.provider_ref).reduce((s, t) => s + t.amount, 0);

  const completeSale = async (stockChoicesOverride) => {
    if (remaining > 0.005) { toast.error("Tenders must add up to the full total before completing the sale"); return; }
    setSaleBusy(true);
    try {
      // One request, one financial transaction — POST /pos/checkout prices,
      // validates tenders, creates the sale record, mints every credit-pack/
      // training-program entitlement, adjusts inventory, and returns one
      // receipt result, all as a single atomic, idempotent commit. See
      // create_pos_sale's docstring (backend/server.py) for the full
      // rollback discipline — a failure partway through can never leave a
      // half-completed sale, a double charge, or orphaned credits.
      const { data } = await api.post("/pos/checkout", {
        client_id: selectedClient?.id || null,
        lines: cartLinesPayload(stockChoicesOverride),
        discount,
        tenders,
        idempotency_key: saleIdemKey,
        printify_fulfillment: hasPrintifyLine ? printifyFulfillment : null,
      });
      setSaleResult(data);
      setTenderOpen(false);
      setTenders([]); // this sale's payments are used up: none may ride onto the next sale (openTender keeps charged cards)
      emitRegisterChanged(); // sale committed — refresh register displays
      // Post-commit, best-effort hardware — never affects the sale that already succeeded.
      // The receipt is not printed here: the Sale Complete screen asks first.
      setReceiptPrinted(false);
      setReceiptAsk(data.pos_print_receipt_token || null);
      if (data.pos_open_drawer_token) {
        const r = await posOpenDrawer(data.pos_open_drawer_token);
        if (!r.ok) toast.error(r.error || "Cash drawer failed to open");
      }
    } catch (e) {
      const structured = e?.response?.data?.detail_object;
      if (structured?.code === "printify_stock_decision_needed") {
        setPrintifyStockDecision(structured.lines || []);
      } else {
        toast.error(e?.response?.data?.detail || "Could not complete the sale");
      }
    }
    setSaleBusy(false);
  };

  // From PrintifyStockDecisionModal — records the cashier's per-line choice
  // and retries the exact same sale, which now includes it (cartLinesPayload
  // reads printifyStockChoices). Same tenders, same idempotency key: this
  // is a retry of the one sale attempt, not a new one.
  const confirmPrintifyStockDecision = (choices) => {
    const merged = { ...printifyStockChoices, ...choices };
    setPrintifyStockChoices(merged);
    setPrintifyStockDecision(null);
    completeSale(merged);
  };

  // The answer to "Print a receipt?". No prints nothing — the Print row
  // stays on the screen in case the customer changes their mind.
  const answerPrint = async (yes) => {
    const token = receiptAsk;
    if (!token || answeringPrint.current) return;
    if (!yes) { setReceiptAsk(null); return; }
    answeringPrint.current = true;
    setHwBusy((b) => ({ ...b, print_receipt: true }));
    const r = await posPrintReceipt(token);
    if (r?.ok) setReceiptPrinted(true);
    else toast.error(r?.error || "Receipt printing failed");
    setReceiptAsk(null);
    setHwBusy((b) => ({ ...b, print_receipt: false }));
    answeringPrint.current = false;
  };

  const retryHardware = async (action) => {
    if (!saleResult?.pos_sale_id) return;
    const payload = { actions: [action] };
    if (action === "open_drawer") {
      // Opening the drawer from a reprint needs the employee's register PIN (audit #48).
      const pin = await askRegisterPin(promptDialog);
      if (!pin) return;
      payload.pin = pin;
    }
    setHwBusy((b) => ({ ...b, [action]: true }));
    try {
      const { data } = await api.post(`/pos/sales/${saleResult.pos_sale_id}/pos-tokens`, payload);
      const token = action === "print_receipt" ? data.print_receipt_token : data.open_drawer_token;
      const result = action === "print_receipt" ? await posPrintReceipt(token) : await posOpenDrawer(token);
      if (result.ok) {
        toast.success(action === "print_receipt" ? "Receipt sent" : "Drawer opened");
        if (action === "print_receipt") setReceiptPrinted(true);
      } else toast.error(result.error || "Hardware action failed");
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not retry");
    }
    setHwBusy((b) => ({ ...b, [action]: false }));
  };

  const emailReceipt = async (posSaleId) => {
    setEmailBusy(true);
    try {
      const { data } = await api.post(`/receipts/pos_sale/${posSaleId}/email`, {});
      if (data.ok) toast.success("Receipt emailed");
      else toast.error(data.detail || "Could not email the receipt");
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not email the receipt");
    }
    setEmailBusy(false);
  };

  const viewReceipt = async (posSaleId) => {
    try {
      const { data } = await api.get(`/receipts/pos_sale/${posSaleId}`);
      setReceiptViewOpen(data);
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not load the receipt");
    }
  };

  const newSale = () => {
    setSaleResult(null);
    setReceiptAsk(null);
    setReceiptPrinted(false);
    resetCart();
    clearClient();
    setSaleIdemKey(crypto.randomUUID());
    loadProducts(); // refresh stock counts — the just-completed sale may have changed them
  };

  // ── Register tools — the canonical till-adjustment/owner-draw/bank-deposit/
  // cash-expense/close-day/refund/sell-credits/record-payment/reports UI,
  // reused unmodified (see RegisterTab in Staff.jsx). Money Hub embeds this
  // directly instead of reimplementing any of it, per the consolidation
  // pass — "New Sale" is hidden here since this screen's own cart replaces it.

  // ── Recent sales ─────────────────────────────────────────────────────────
  const [recentSales, setRecentSales] = useState([]);
  const loadRecent = () => api.get("/pos/sales").then(({ data }) => setRecentSales(data || [])).catch(() => {});
  useEffect(() => { if (recentOpen) loadRecent(); }, [recentOpen]);
  useEffect(() => { if (saleResult) loadRecent(); }, [saleResult]);

  // ── Online payments (Stripe) — deliberately separate from Recent Sales.
  // Recent Sales is backed by pos_sales (the POS Register's own retail
  // history); stripe_online booking payments live in a different collection
  // (payments/invoices) entirely, so they get their own panel here rather
  // than being forced into that list. ──
  const [onlinePayments, setOnlinePayments] = useState([]);
  // The search reaches every online payment, not just the newest 50 shown (audit #32).
  const [onlineQuery, setOnlineQuery] = useState("");
  const loadOnlinePayments = () => {
    const q = onlineQuery.trim();
    return api.get("/admin/stripe-online-payments", { params: { limit: 50, ...(q ? { q } : {}) } })
      .then(({ data }) => setOnlinePayments(data.payments || [])).catch(() => {});
  };
  useEffect(() => {
    if (!onlinePaymentsOpen) return undefined;
    const t = setTimeout(loadOnlinePayments, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlinePaymentsOpen, onlineQuery]);
  const [refundingPayment, setRefundingPayment] = useState(null);
  const [refundingShopPayment, setRefundingShopPayment] = useState(null);

  // ── Online Orders (Client Shop Phase 2) — paid shop_orders awaiting
  // pickup/fulfillment follow-up. Separate from both Recent Sales (pos_sales)
  // and Online Payments (the raw Stripe payment ledger) — this is the
  // operational "what do I hand the client" view. ──
  const [onlineOrders, setOnlineOrders] = useState([]);
  const [orderActionBusyId, setOrderActionBusyId] = useState(null);
  const [onlineOrdersUnseenCount, setOnlineOrdersUnseenCount] = useState(0);

  const refreshUnseenCount = useCallback(() => api.get("/admin/shop-orders/unseen-count", { sharedCache: "refresh" })
    .then(({ data }) => setOnlineOrdersUnseenCount(data.unseen || 0)).catch(() => {}), []);
  useEffect(() => { refreshUnseenCount(); }, [refreshUnseenCount]);

  // Never clear the badge before the order list has actually loaded — the
  // mark-seen call only fires inside this .then(), after a successful fetch,
  // for exactly the paid orders that came back with admin_unseen === true.
  const loadOnlineOrders = useCallback(() => api.get("/admin/shop-orders")
    .then(({ data }) => {
      const orders = data.orders || [];
      setOnlineOrders(orders);
      const newlyUnseenIds = orders.filter((o) => o.admin_unseen === true).map((o) => o.id);
      if (newlyUnseenIds.length > 0) {
        api.post("/admin/shop-orders/mark-seen", { order_ids: newlyUnseenIds })
          .then(() => {
            setOnlineOrders((prev) => prev.map((o) => (newlyUnseenIds.includes(o.id) ? { ...o, admin_unseen: false } : o)));
            refreshUnseenCount();
            window.dispatchEvent(new CustomEvent("sh:shop-orders-seen"));
          })
          .catch(() => {});
      }
    }).catch(() => {}), [refreshUnseenCount]);
  useEffect(() => { if (onlineOrdersOpen) loadOnlineOrders(); }, [onlineOrdersOpen, loadOnlineOrders]);

  const runOrderAction = async (orderId, action) => {
    setOrderActionBusyId(orderId);
    try {
      const { data } = await api.post(`/admin/shop-orders/${orderId}/fulfillment`, { action });
      await loadOnlineOrders();
      const note = pickupActionToast(action, data);   // what happened to the customer's "ready" email
      if (note.level === "success") toast.success(note.message); else toast(note.message);
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not update this order");
    }
    setOrderActionBusyId(null);
  };

  const reprintSale = async (sale) => {
    try {
      const { data } = await api.post(`/pos/sales/${sale.id}/pos-tokens`, { actions: ["print_receipt"] });
      const result = await posPrintReceipt(data.print_receipt_token);
      if (result.ok) toast.success("Receipt sent to printer");
      else toast.error(result.error || "Reprint failed");
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not reissue print token");
    }
  };

  // Void — admin-only (matches backend require_admin), reason required.
  // The reversal lands on today's register; the backend rejects while today
  // is closed out and directs to the financial-correction workflow instead.
  const [voidingSaleId, setVoidingSaleId] = useState(null);
  const [voidReason, setVoidReason] = useState("");
  const [voidBusy, setVoidBusy] = useState(false);
  // A voided sale whose card refund didn't go through stays marked on the sale
  // (it used to be a toast that vanished): try it again from the list.
  const [retryingRefund, setRetryingRefund] = useState(null);
  const retryCardRefund = async (saleId) => {
    if (retryingRefund) return;
    setRetryingRefund(saleId);
    try {
      const { data } = await api.post(`/pos/sales/${saleId}/retry-card-refund`);
      if (data.stripe_refund_failed?.length) toast.error("The card refund failed again. Refund it in Stripe, or try later.");
      else toast.success("Refunded to the card.");
      loadRecent();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not refund the card");
    }
    setRetryingRefund(null);
  };
  const submitVoid = async (saleId) => {
    if (voidReason.trim().length < 3) { toast.error("Enter a reason (3+ characters)"); return; }
    setVoidBusy(true);
    try {
      const { data } = await api.post(`/pos/sales/${saleId}/void`, {
        reason: voidReason.trim(), idempotency_key: crypto.randomUUID(),
      });
      toast.success("Sale voided");
      emitRegisterChanged(); // void committed — refresh register displays
      if (data.pos_open_drawer_token) {
        const r = await posOpenDrawer(data.pos_open_drawer_token);
        if (!r.ok) toast.error(r.error || "Cash drawer failed to open for the void");
      }
      // The void itself always commits — but a stripe_terminal tender is a
      // real card charge, and the backend's own refund-back-to-the-card call
      // can fail independently of that. Surfaced so staff know to refund it
      // by hand in Stripe rather than assuming the customer was credited.
      if (data.stripe_refund_failed?.length) {
        toast.error("Sale voided, but the card was NOT refunded. It is marked on the sale below: try the refund again there.");
      }
      setVoidingSaleId(null); setVoidReason("");
      loadRecent();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not void this sale");
    }
    setVoidBusy(false);
  };

  // Returns — a void cancels a whole sale on the day it happened; this gives
  // back one item from a sale that could be weeks old. Open to anyone who can
  // take payments, because giving the money back is the same job as taking it,
  // and the return records who did it.
  const [returnSale, setReturnSale] = useState(null);     // the loaded preview
  const [returnQty, setReturnQty] = useState({});          // line_index -> qty
  const [returnRestock, setReturnRestock] = useState({});  // line_index -> bool
  const [returnReason, setReturnReason] = useState("");
  const [returnBusy, setReturnBusy] = useState(false);
  const [receiptSearch, setReceiptSearch] = useState("");
  // One key per opened return: a retry after a lost response replays the
  // same return instead of refunding a second time.
  const returnKeyRef = useRef("");

  const openReturn = async (saleId) => {
    try {
      const { data } = await api.get(`/pos/sales/${saleId}/return-preview`);
      returnKeyRef.current = crypto.randomUUID();
      setReturnSale(data);
      setReturnQty({});
      setReturnRestock(Object.fromEntries((data.lines || []).map((l) => [l.line_index, true])));
      setReturnReason("");
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not open that sale");
    }
  };

  const findByReceipt = async () => {
    const term = receiptSearch.trim();
    if (!term) { loadRecent(); return; }
    try {
      const { data } = await api.get("/pos/sales", { params: { receipt: term } });
      setRecentSales(data || []);
      if (!(data || []).length) toast.error(`No sale found for #${term} in the last 30 days`);
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Lookup failed");
    }
  };

  // What the customer gets back, shown before anything is committed. The
  // server prices it again for real — this is a preview, never the number
  // that gets refunded.
  const returnLines = (returnSale?.lines || []).filter((l) => Number(returnQty[l.line_index] || 0) > 0);
  const returnTotal = returnLines.reduce((n, l) => {
    const qty = Number(returnQty[l.line_index] || 0);
    return n + qty * Number(l.unit_price || 0);
  }, 0);

  const submitReturn = async () => {
    if (returnReason.trim().length < 3) { toast.error("Enter a reason (3+ characters)"); return; }
    if (!returnLines.length) { toast.error("Choose what is coming back"); return; }
    setReturnBusy(true);
    try {
      const { data } = await api.post(`/pos/sales/${returnSale.sale_id}/return`, {
        lines: returnLines.map((l) => ({
          line_index: l.line_index,
          qty: Number(returnQty[l.line_index]),
          restock: returnRestock[l.line_index] !== false,
        })),
        reason: returnReason.trim(),
        idempotency_key: returnKeyRef.current || crypto.randomUUID(),
      });
      const back = data?.returned?.total;
      const how = (data?.returned?.tenders || []).map((t) => (t.method === "gift_card"
        ? `${money(t.amount)} already back on gift card${t.gift_card_last4 ? ` ••${t.gift_card_last4}` : ""}`
        : `${money(t.amount)} ${t.method}`)).join(" + ");
      toast.success(`Returned ${money(back)}${how ? ` — give back ${how}` : ""}`);
      emitRegisterChanged(); // refund committed — refresh register displays
      setReturnSale(null);
      loadRecent();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not complete the return");
    }
    setReturnBusy(false);
  };

  // ── Sale-complete screen ─────────────────────────────────────────────────
  if (saleResult) {
    const s = saleResult.sale;
    return (
      <div className="max-w-xl mx-auto space-y-4 animate-slide-in" data-testid="pos-sale-complete">
        <div className="bg-[var(--sh-card-base)] border border-shPrimary/40 rounded-2xl p-6 text-center">
          <i className="fas fa-circle-check text-shPrimary text-4xl mb-3" />
          <p className="text-shText text-xl font-black uppercase tracking-widest">Sale Complete</p>
          <p className="text-shTextMuted mt-1">Receipt #{s.receipt_number} · {money(s.total)}</p>
          {changeDue > 0.005 && (
            <div className="mt-3 bg-shPrimary/15 border border-shPrimary/50 rounded-xl py-3" data-testid="pos-complete-change-due">
              <p className="text-shTextMuted text-[12px] uppercase tracking-widest font-black">Give Change</p>
              <p className="text-shPrimary text-3xl font-black">{money(changeDue)}</p>
            </div>
          )}
        </div>
        {saleResult.gift_card_problem && (
          /* The money was taken but the card may not have been loaded. This
             must never look like an ordinary sale (it used to). */
          <div className="bg-shDanger/10 border-2 border-shDanger rounded-2xl p-4 space-y-1" role="alert" data-testid="pos-gift-card-problem">
            <p className="text-shText font-black">The sale went through, but the gift card may NOT have been loaded.</p>
            <p className="text-shTextMuted text-sm">
              Don't hand the card over yet. Look it up to check its balance. If the money isn't on it, void this sale and ring it up again.
            </p>
          </div>
        )}
        {(saleResult.gift_cards || []).length > 0 && (
          /* A gift card is the thing the customer walks out with, so it is
             offered before the receipt — and the code is on screen in case
             the printer is down and it has to be written by hand. */
          <div className="bg-shPrimary/10 border-2 border-shPrimary rounded-2xl p-4 space-y-2"
               data-testid="pos-sold-gift-cards">
            <p className="text-shTextMuted text-[12px] uppercase tracking-widest font-black text-center">
              {saleResult.gift_cards.length === 1 ? "Gift card sold" : `${saleResult.gift_cards.length} gift cards sold`}
            </p>
            {saleResult.gift_cards.map((c) => (
              <div key={c.id} className="flex flex-wrap items-center justify-between gap-2"
                   data-testid={`pos-gift-sold-${c.id}`}>
                <div>
                  <p className="text-shPrimary text-[22px] font-black tracking-[0.14em]">{c.code_display}</p>
                  <p className="text-shTextMuted text-[12px]">{money(c.balance)}</p>
                </div>
                <button onClick={() => { if (!printGiftCard(c)) toast.error("Allow pop-ups to print the gift card."); }}
                        data-testid={`pos-gift-print-${c.id}`}
                        className="min-h-[44px] px-4 rounded-xl bg-shPrimary text-bgHeader text-[12px] font-black uppercase tracking-widest">
                  <i className="fas fa-print mr-1.5"/>Print card
                </button>
              </div>
            ))}
          </div>
        )}
        {receiptAsk && (
          <div className="bg-[var(--sh-card-base)] border-2 border-shPrimary/60 rounded-2xl p-4" data-testid="pos-print-ask">
            <p className="text-shText text-base font-black text-center mb-3"><i className="fas fa-print mr-2"/>Print a receipt?</p>
            <div className="grid grid-cols-2 gap-2">
              <button onClick={() => answerPrint(true)} disabled={hwBusy.print_receipt} data-testid="pos-print-yes"
                      className="min-h-[48px] rounded-xl bg-shPrimary text-bgHeader text-sm font-black uppercase tracking-widest disabled:opacity-50">
                {hwBusy.print_receipt ? "Printing…" : "Yes, print"}
              </button>
              <button onClick={() => answerPrint(false)} disabled={hwBusy.print_receipt} data-testid="pos-print-no"
                      className="min-h-[48px] rounded-xl border border-shBorder text-shText text-sm font-black uppercase tracking-widest disabled:opacity-50">
                No receipt
              </button>
            </div>
          </div>
        )}
        <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-4 space-y-2">
          {!receiptAsk && (
            <div className="flex items-center justify-between">
              <span className="text-shTextMuted text-sm">Print receipt</span>
              <button onClick={() => retryHardware("print_receipt")} disabled={hwBusy.print_receipt} data-testid="pos-print-receipt"
                      className="text-shPrimary text-sm font-black uppercase tracking-widest disabled:opacity-50">
                {hwBusy.print_receipt ? "Sending…" : receiptPrinted ? "Reprint" : "Print"}
              </button>
            </div>
          )}
          <div className="flex items-center justify-between">
            <span className="text-shTextMuted text-sm">View receipt</span>
            <button onClick={() => viewReceipt(saleResult.pos_sale_id)} data-testid="pos-view-receipt"
                    className="text-shSecondary text-sm font-black uppercase tracking-widest">
              View
            </button>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-shTextMuted text-sm">Email receipt</span>
            <button onClick={() => emailReceipt(saleResult.pos_sale_id)} disabled={emailBusy} data-testid="pos-email-receipt"
                    className="text-shSecondary text-sm font-black uppercase tracking-widest disabled:opacity-50">
              {emailBusy ? "Sending…" : "Email"}
            </button>
          </div>
          {s.cash_component > 0 && (
            <div className="flex items-center justify-between">
              <span className="text-shTextMuted text-sm">Cash drawer</span>
              <button onClick={() => retryHardware("open_drawer")} disabled={hwBusy.open_drawer}
                      className="text-shPrimary text-sm font-black uppercase tracking-widest disabled:opacity-50">
                {hwBusy.open_drawer ? "Opening…" : "Retry Open"}
              </button>
            </div>
          )}
        </div>
        <button onClick={newSale} data-testid="pos-new-sale"
                className="w-full bg-shPrimary text-bgHeader rounded-2xl py-4 font-black uppercase tracking-widest text-lg">
          New Sale
        </button>
        {receiptViewOpen && (
          <div className="fixed inset-0 bg-black/70 z-50 grid place-items-center p-4" onClick={() => setReceiptViewOpen(null)}>
            <div className="bg-white text-black rounded-lg p-5 max-w-sm w-full text-[13px]" onClick={(e) => e.stopPropagation()} data-testid="pos-receipt-view-modal">
              {receiptViewOpen.test_receipt && (
                <div className="bg-amber-200 text-amber-900 text-center font-black text-[10px] uppercase tracking-widest py-1 mb-2 rounded">{receiptViewOpen.test_label}</div>
              )}
              <ReceiptLogo imageId={receiptViewOpen.business_logo_image_id} />
              <p className="font-black text-base">{receiptViewOpen.business_name}</p>
              <p className="text-gray-500 mt-1">Receipt #{receiptViewOpen.receipt_number}</p>
              {receiptViewOpen.client_name && <p className="text-gray-500">Client: {receiptViewOpen.client_name}</p>}
              <div className="border-t border-gray-200 my-2" />
              {(receiptViewOpen.line_items || []).map((li, i) => (
                <div key={i} className="flex justify-between gap-2"><span>{li.description}{li.qty > 1 ? ` × ${li.qty}` : ""}</span><span className="font-bold">{money(li.amount)}</span></div>
              ))}
              <div className="border-t border-gray-200 my-2" />
              {receiptViewOpen.subtotal != null && (
                <div className="flex justify-between text-gray-600"><span>Subtotal</span><span>{money(receiptViewOpen.subtotal)}</span></div>
              )}
              {Number(receiptViewOpen.discount_amount || 0) > 0.005 && (
                <div className="flex justify-between text-gray-600"><span>Discount</span><span>-{money(receiptViewOpen.discount_amount)}</span></div>
              )}
              {receiptViewOpen.tax_amount != null && (
                <div className="flex justify-between text-gray-600"><span>Tax{receiptViewOpen.tax_rate_pct > 0 ? ` (${receiptViewOpen.tax_rate_pct}%)` : ""}</span><span>{money(receiptViewOpen.tax_amount)}</span></div>
              )}
              <div className="border-t border-gray-200 my-2" />
              <div className="flex justify-between font-black text-base"><span>Total</span><span>{money(receiptViewOpen.total || receiptViewOpen.invoice_total || receiptViewOpen.payment_amount)}</span></div>
              <button onClick={() => setReceiptViewOpen(null)} className="mt-4 w-full bg-gray-100 text-gray-700 rounded py-2 font-black uppercase text-[12px] tracking-widest">Close</button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ── Tender screen ────────────────────────────────────────────────────────
  if (tenderOpen) {
    return (
      <>
      <div className="max-w-xl mx-auto space-y-4 animate-slide-in" data-testid="pos-tender-screen">
        <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-6 text-center">
          <p className="text-shTextMuted text-[13px] uppercase tracking-widest font-black">Total Due</p>
          <p className="text-shText text-4xl font-black" data-testid="pos-tender-total">{money(total)}</p>
          {tenders.length > 0 && (
            <p className="text-shPrimary text-sm mt-1" data-testid="pos-tender-remaining">Remaining: {money(remaining)}</p>
          )}
        </div>

        {tenders.length > 0 && (
          <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-4 space-y-1">
            {tenders.map((t, i) => (
              <div key={i} className="flex items-center justify-between text-sm" data-testid="pos-tender-row">
                <span className="text-shTextMuted">
                  {TENDER_LABELS[t.method]}{t.notes ? ` — ${t.notes}` : ""}
                  {t.method === "cash" && t.tendered_amount > t.amount && (
                    <span className="text-shPrimary ml-1">(received {money(t.tendered_amount)})</span>
                  )}
                </span>
                <div className="flex items-center gap-2">
                  <span className="text-shText font-bold">{money(t.amount)}</span>
                  <button onClick={() => removeTender(i)} data-testid={`pos-tender-remove-${i}`} className="text-shTextMuted hover:text-shDanger"><i className="fas fa-times" /></button>
                </div>
              </div>
            ))}
          </div>
        )}

        {remaining <= 0.005 && changeDue > 0.005 && (
          <div className="bg-shPrimary/15 border border-shPrimary/50 rounded-2xl p-4 text-center" data-testid="pos-change-due">
            <p className="text-shTextMuted text-[12px] uppercase tracking-widest font-black">Give Change</p>
            <p className="text-shPrimary text-3xl font-black">{money(changeDue)}</p>
          </div>
        )}

        {remaining > 0.005 && (
          <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-4 space-y-3">
            <div className="grid grid-cols-4 gap-2">
              {Object.entries(TENDER_LABELS).map(([k, label]) => (
                <button key={k} onClick={() => { setTenderMethod(k); if (terminalCharge?.phase === "error") setTerminalCharge(null); }}
                        disabled={terminalCharge?.phase === "waiting"} data-testid={`pos-tender-method-${k}`}
                        className={`py-2 rounded text-[11px] font-black uppercase tracking-wide disabled:opacity-40 ${tenderMethod === k ? "bg-shPrimary text-bgHeader" : "bg-[var(--sh-card-base)] text-shTextMuted"}`}>
                  {label}
                </button>
              ))}
            </div>

            <div>
              <label className="text-[11px] text-shTextMuted uppercase tracking-widest">Amount to apply</label>
              <input type="number" value={tenderAmount} onChange={(e) => setTenderAmount(e.target.value)} data-testid="pos-tender-amount"
                     className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-3 text-shText text-xl font-black" />
            </div>

            {tenderMethod === "cash" && (
              <div>
                <label className="text-[11px] text-shTextMuted uppercase tracking-widest">Cash received</label>
                <input type="number" value={cashReceived} onChange={(e) => setCashReceived(e.target.value)} data-testid="pos-tender-cash-received"
                       placeholder={tenderAmount} className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-3 text-shText text-xl font-black" />
                <div className="flex gap-2 mt-2">
                  {[Number(tenderAmount) || 0, 50, 60, 100].filter((v, i, arr) => arr.indexOf(v) === i && v > 0).map((v) => (
                    <button key={v} onClick={() => setCashReceived(String(v))}
                            className="flex-1 bg-[var(--sh-card-base)] border border-shBorder rounded py-2 text-shText text-sm font-bold">
                      {v === Number(tenderAmount) ? "Exact" : `$${v}`}
                    </button>
                  ))}
                </div>
                {cashReceived && Number(cashReceived) >= Number(tenderAmount || 0) && (
                  <p className="text-shPrimary text-sm mt-1">Change due: {money(Number(cashReceived) - Number(tenderAmount || 0))}</p>
                )}
              </div>
            )}

            {tenderMethod === "gift_card" && (
              <div data-testid="pos-gift-tender">
                <label className="text-[11px] text-shTextMuted uppercase tracking-widest">Gift card code</label>
                <div className="flex gap-2">
                  <input value={giftCode} onChange={(e) => setGiftCode(e.target.value)}
                         onKeyDown={(e) => { if (e.key === "Enter") lookupGiftCard(); }}
                         placeholder="XXXX-XXXX-XXXX" data-testid="pos-gift-code"
                         className="flex-1 min-w-0 bg-[var(--sh-card-base)] border border-shBorder rounded p-3 text-shText font-black" />
                  <button onClick={lookupGiftCard} disabled={giftLookupBusy} data-testid="pos-gift-lookup"
                          className="bg-[var(--sh-card-base)] border border-shPrimary/50 text-shPrimary rounded px-4 text-[11px] font-black uppercase tracking-widest disabled:opacity-50">
                    {giftLookupBusy ? "…" : "Check"}
                  </button>
                </div>
                {giftCard && (
                  <p className={`text-sm mt-1 font-black ${Number(giftCard.balance) > 0 ? "text-shPrimary" : "text-shAccent"}`}
                     data-testid="pos-gift-balance">
                    {giftCard.code_display} · {money(giftCard.balance)} left
                    {giftCard.status !== "active" ? ` · ${giftCard.status}` : ""}
                  </p>
                )}
              </div>
            )}

            {tenderMethod === "other" && (
              <input value={tenderNotes} onChange={(e) => setTenderNotes(e.target.value)} placeholder="Note (required, e.g. Zelle)"
                     className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-3 text-shText" />
            )}

            {tenderMethod === "stripe_terminal" && terminalCharge && (
              <div className="rounded-xl border p-4 text-center space-y-2" data-testid="pos-terminal-status"
                   style={terminalCharge.phase === "error"
                     ? { borderColor: "var(--sh-danger, #ef4444)", background: "rgba(239,68,68,0.08)" }
                     : { borderColor: "var(--sh-primary)", background: "rgba(140,198,63,0.08)" }}>
                {terminalCharge.phase === "waiting" ? (
                  <>
                    <p className="text-shText font-black uppercase tracking-widest text-sm">
                      <i className="fas fa-circle-notch fa-spin mr-2" />Follow the prompt on the reader
                    </p>
                    <p className="text-shTextMuted text-sm">Waiting for the card…</p>
                    <button onClick={cancelTerminalCharge} data-testid="pos-terminal-cancel"
                            className="text-shTextMuted hover:text-shDanger text-[12px] font-black uppercase tracking-widest mt-1">
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <p className="text-shDanger font-black uppercase tracking-widest text-sm">Card payment failed</p>
                    <p className="text-shTextMuted text-sm">{terminalCharge.error}</p>
                    <button onClick={() => setTerminalCharge(null)} data-testid="pos-terminal-retry"
                            className="text-shPrimary text-[12px] font-black uppercase tracking-widest mt-1">
                      Try Again
                    </button>
                  </>
                )}
              </div>
            )}

            {!(tenderMethod === "stripe_terminal" && terminalCharge) && (
              <button onClick={tenderMethod === "stripe_terminal" ? chargeTerminal : addTender} data-testid="pos-tender-add"
                      className="w-full bg-[var(--sh-card-base)] border border-shPrimary/50 text-shPrimary rounded-xl py-3 font-black uppercase tracking-widest">
                {tenderMethod === "stripe_terminal" ? "Charge Card" : "Add Tender"}
              </button>
            )}
          </div>
        )}

        <div className="flex gap-3">
          <button onClick={() => {
                    // Never walk away from a card that was really charged.
                    if (chargedCardOnSale > 0.005) {
                      toast.error(`A card was already charged ${money(chargedCardOnSale)}. Complete the sale, or take that card line off to refund it first.`);
                      return;
                    }
                    if (terminalCharge) cancelTerminalCharge();
                    setTenderOpen(false);
                  }}
                  data-testid="pos-tender-cancel"
                  className="flex-1 text-shTextMuted font-black uppercase text-sm tracking-widest py-3">
            Cancel
          </button>
          <button onClick={completeSale} disabled={remaining > 0.005 || saleBusy} data-testid="pos-complete-sale"
                  className="flex-1 bg-shPrimary text-bgHeader rounded-xl py-3 font-black uppercase tracking-widest disabled:opacity-40">
            {saleBusy ? "Completing…" : "Complete Sale"}
          </button>
        </div>
      </div>
      {/* completeSale() (above) can refuse with a 409 asking the cashier to
          resolve a partially-stocked Printify line — this view is an early
          `return` separate from the catalog view's own tree below, so this
          needs its own copy of the modal, not just the one down there
          (which never renders once the cashier has reached the tender
          screen at all). */}
      {printifyStockDecision && (
        <PrintifyStockDecisionModal
          lines={printifyStockDecision}
          onClose={() => setPrintifyStockDecision(null)}
          onConfirm={confirmPrintifyStockDecision}
        />
      )}
      </>
    );
  }

  // ── Main register screen ─────────────────────────────────────────────────
  return (
    <div className="space-y-4 animate-slide-in" data-testid="pos-screen">
      <PageHero
        eyebrow={{ icon: "fa-cash-register", text: "Front desk", color: "text-shPrimary" }}
        title="Front Desk."
        highlight="Where all the money stuff happens."
        subtitle="Checkout, retail, invoice payments, register, and till tools — one screen."
        testid="pos-hero"
      />

      {/* Today at a Glance — real roster/orders/register data only, each
          card jumps to the section it summarizes. */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-2.5" data-testid="pos-glance-row">
        <FrontDeskStatCard icon="fa-paw" tone="lime" value={rosterCounts.expected} label="Expected Visits"
                           action="View list" onClick={() => jumpToVisits("expected")} testid="pos-glance-expected"/>
        <FrontDeskStatCard icon="fa-house" tone="blue" value={rosterCounts.on_site} label="On-Site Dogs"
                           action="View now" onClick={() => jumpToVisits("on_site")} testid="pos-glance-onsite"/>
        <FrontDeskStatCard icon="fa-clock" tone="orange" value={overduePickups} label="Overdue Pickups"
                           action="View list" onClick={() => jumpToVisits("on_site")} testid="pos-glance-pickups"/>
        <FrontDeskStatCard icon="fa-bag-shopping" tone="purple" value={onlineOrdersUnseenCount} label="New Online Orders"
                           action="View orders" onClick={() => toggleRegisterPanel("orders")} testid="pos-glance-orders"/>
        <FrontDeskStatCard icon="fa-cash-register" tone={registerOpen ? "lime" : "orange"}
                           value={registerOpen ? "OPEN" : "CLOSED"} label="Register" testid="pos-glance-register"/>
      </div>

      {/* Step 3 — the register hub is THE status/expected-cash/closeout
          surface. Pos keeps only the tools row + printer chip here. */}
      <RegisterHub onStatusChange={setRegisterStatus} onOpenCloseout={openCloseoutWorkflow} />

      {/* Quick Actions — the daily moves as large obvious cards, with the
          less-common register utilities in a compact secondary row. Same
          permissions, same panel toggles, same testids as before. */}
      <div data-testid="pos-quick-actions">
        <FrontDeskSectionHeader icon="fa-bolt" tone="lime" title="Quick Actions"/>
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2.5">
          {canBookingEdit && (
            <FrontDeskQuickAction icon="fa-user-plus" tone="lime" title="Quick Check-In / Walk-In"
                                  sub="Start a check-in for any dog" onClick={() => setQuickCheckinOpen(true)}
                                  testid="pos-quick-checkin-button"/>
          )}
          {canBookingEdit && (
            <FrontDeskQuickAction icon="fa-calendar-plus" tone="blue" title="Book a Service"
                                  sub="Make a reservation" onClick={() => setBookServiceOpen(true)}
                                  testid="pos-quick-book-service"/>
          )}
          {canClientsEdit && (
            <FrontDeskQuickAction icon="fa-paw" tone="orange" title="New Walk-In"
                                  sub="Not a client yet — nail trim, bath" onClick={() => setWalkInOpen(true)}
                                  testid="pos-quick-walk-in"/>
          )}
          {canSellPhotos && (
            <FrontDeskQuickAction icon="fa-camera-retro" tone="teal" title="Sell Photos"
                                  sub={photosToday.length === 1 ? `${photosToday[0].name} · today`
                                    : photosToday.length > 1 ? `${photosToday.length} photo events today` : "Photo Specials & events"}
                                  onClick={() => { loadPhotoPlaces(); setSellPhotosOpen(true); }} testid="pos-quick-sell-photos"/>
          )}
          <FrontDeskQuickAction icon="fa-bag-shopping" tone="purple" title="Online Orders"
                                sub="Manage pickups & fulfillment" onClick={() => toggleRegisterPanel("orders")}
                                active={onlineOrdersOpen} badge={onlineOrdersUnseenCount}
                                testid="pos-online-orders-toggle"/>
          {canDrawerAndRefunds && (
            <FrontDeskQuickAction icon="fa-inbox" tone="orange" title="Open Cash Drawer"
                                  sub={registerOpen ? "Drawer tools" : "Register not opened"}
                                  onClick={() => toggleRegisterPanel("drawer")} active={drawerFormOpen}
                                  testid="pos-open-drawer-toggle"/>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 mt-2.5">
          <FrontDeskToolButton icon="fa-receipt" label="Recent Sales" onClick={() => toggleRegisterPanel("recent")}
                               active={recentOpen} testid="pos-recent-sales-toggle"/>
          <FrontDeskToolButton icon="fa-sliders" label="Register Tools" onClick={() => toggleRegisterPanel("tools")}
                               active={registerToolsOpen} testid="pos-register-tools-toggle"/>
          {canDrawerAndRefunds && (
            <FrontDeskToolButton icon="fa-credit-card" label="Online Payments" onClick={() => toggleRegisterPanel("payments")}
                                 active={onlinePaymentsOpen} testid="pos-online-payments-toggle"/>
          )}
          {canPricingActions && (
            <FrontDeskToolButton icon="fa-store" label="Shop Manager" onClick={() => onOpenShopManager?.()}
                                 testid="pos-manage-products-toggle"/>
          )}
          <span className={`ml-auto inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[10px] font-black uppercase tracking-widest ${printerReady ? "border-shPrimary/45 bg-shPrimary/10 text-shPrimary" : "border-shBorder/60 bg-black/15 text-shTextMuted"}`}>
            <i className="fas fa-print text-[9px]"/>Printer: {printerReady === null ? "Checking…" : printerReady ? "Ready" : "Unavailable"}
          </span>
        </div>
      </div>

      {/* Active register panel — exactly one of the register-area
          panels renders HERE, directly beneath the register controls, so
          opening one never depends on the length of Action Required or
          Today's Visits below. */}
      {drawerFormOpen && (
        <div data-register-panel="" className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-4 space-y-2">
          <select value={drawerReason} onChange={(e) => setDrawerReason(e.target.value)}
                  className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
            {["Make change", "Count drawer", "Register open/close", "Other"].map((r) => <option key={r}>{r}</option>)}
          </select>
          {drawerReason === "Other" && (
            <input value={drawerCustomReason} onChange={(e) => setDrawerCustomReason(e.target.value)} placeholder="Reason"
                   className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
          )}
          <button onClick={submitManualDrawer} disabled={drawerBusy}
                  className="w-full bg-shPrimary text-bgHeader rounded py-2 font-black uppercase text-[12px] tracking-widest disabled:opacity-50">
            {drawerBusy ? "Opening…" : "Confirm Open Drawer"}
          </button>
        </div>
      )}

      {recentOpen && (
        <div data-register-panel="" data-testid="pos-recent-sales-panel" className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-4">
          <p className="text-shTextMuted text-[13px] uppercase tracking-widest font-black mb-2">Recent Sales</p>
          {/* Someone returning a bag of food has the receipt in their hand,
              not the date the till calls that day. */}
          <div className="flex gap-2 mb-3">
            <input value={receiptSearch} onChange={(e) => setReceiptSearch(e.target.value)}
                   onKeyDown={(e) => { if (e.key === "Enter") findByReceipt(); }}
                   placeholder="Returning something? Receipt #"
                   data-testid="pos-receipt-search"
                   className="flex-1 min-w-0 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm"/>
            <button onClick={findByReceipt} data-testid="pos-receipt-find"
                    className="bg-[var(--sh-card-base)] border border-shPrimary/50 text-shPrimary rounded px-3 text-[11px] font-black uppercase tracking-widest">
              Find
            </button>
            {receiptSearch && (
              <button onClick={() => { setReceiptSearch(""); loadRecent(); }} data-testid="pos-receipt-clear"
                      className="text-shTextMuted text-[11px] font-black uppercase tracking-widest px-1">Today</button>
            )}
          </div>
          <div className="space-y-1 max-h-64 overflow-y-auto">
            {recentSales.length === 0 && <p className="text-shTextMuted text-sm">No sales yet today.</p>}
            {recentSales.map((s) => (
              <div key={s.id} className="border-b border-shBorder py-1.5">
                <div className="flex items-center justify-between text-sm">
                  <div>
                    <span className="text-shText font-bold">#{s.receipt_number}</span>{" "}
                    <span className="text-shTextMuted">{s.client_name || "Walk-in"} · {s.status === "voided" ? "VOIDED" : new Date(s.created_at).toLocaleTimeString()}</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className={s.status === "voided" ? "text-shTextMuted line-through" : "text-shText font-bold"}>{money(s.total)}</span>
                    <button onClick={() => reprintSale(s)} className="text-shPrimary text-[11px] font-black uppercase tracking-widest">Reprint</button>
                    {s.status !== "voided" && (
                      <button onClick={() => openReturn(s.id)} data-testid={`pos-return-${s.id}`}
                              className="text-shPrimary text-[11px] font-black uppercase tracking-widest">Return</button>
                    )}
                    {canVoid && s.status !== "voided" && (
                      <button onClick={() => { setVoidingSaleId(s.id); setVoidReason(""); }}
                              className="text-shAccent text-[11px] font-black uppercase tracking-widest">Void</button>
                    )}
                  </div>
                </div>
                {s.status === "voided" && s.card_refund_failed?.length > 0 && (
                  <div className="mt-2 rounded border border-shDanger/50 bg-shDanger/10 p-2 text-[12.5px] text-shText" data-testid={`pos-card-refund-failed-${s.id}`}>
                    <p className="font-black">This sale is voided, but the card was NOT refunded.</p>
                    <p className="text-shTextMuted">The customer still needs their money back on the card.</p>
                    {canVoid && (
                      <button onClick={() => retryCardRefund(s.id)} disabled={retryingRefund === s.id} data-testid={`pos-card-refund-retry-${s.id}`}
                              className="mt-1 text-shPrimary text-[11px] font-black uppercase tracking-widest disabled:opacity-50">
                        {retryingRefund === s.id ? "Refunding…" : "Try the card refund again"}
                      </button>
                    )}
                  </div>
                )}
                {voidingSaleId === s.id && (
                  <div className="mt-2 flex items-center gap-2">
                    <input value={voidReason} onChange={(e) => setVoidReason(e.target.value)} placeholder="Reason for void (required)"
                           className="flex-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                    <button onClick={() => submitVoid(s.id)} disabled={voidBusy}
                            className="bg-shAccent text-bgHeader rounded px-3 py-2 text-[11px] font-black uppercase tracking-widest disabled:opacity-50">
                      {voidBusy ? "Voiding…" : "Confirm"}
                    </button>
                    <button onClick={() => { setVoidingSaleId(null); setVoidReason(""); }} className="text-shTextMuted text-[11px] font-black uppercase tracking-widest">
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {returnSale && (
        <div className="fixed inset-0 bg-black/70 flex items-start justify-center p-4 z-[120] overflow-y-auto"
             onClick={() => setReturnSale(null)} data-testid="pos-return-panel">
          <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-5 w-full max-w-lg my-8"
               onClick={(e) => e.stopPropagation()}>
            <h4 className="text-lg font-black text-shText uppercase italic">
              Return · #{returnSale.receipt_number}
            </h4>
            <p className="text-[12.5px] text-shTextMuted mb-3">
              Sold {returnSale.business_date}
              {returnSale.days_old != null && ` · ${returnSale.days_old} day${returnSale.days_old === 1 ? "" : "s"} ago`}
              {" · money goes back the way it was paid"}
            </p>

            {returnSale.blocked_reason ? (
              <p className="text-shAccent text-[14px] font-black" data-testid="pos-return-blocked">
                {returnSale.blocked_reason}
              </p>
            ) : (
              <>
                <div className="space-y-2.5">
                  {returnSale.lines.map((l) => (
                    <div key={l.line_index} className="border border-shBorder rounded-xl p-3"
                         data-testid={`pos-return-line-${l.line_index}`}>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="text-shText font-black text-[14px] truncate">{l.description}</p>
                          <p className="text-[12px] text-shTextMuted">
                            {money(l.unit_price)} each · {l.remaining_qty} of {l.qty} left to return
                          </p>
                        </div>
                        {l.returnable && l.remaining_qty > 0 ? (
                          <input type="number" min={0} max={l.remaining_qty} step="1"
                                 value={returnQty[l.line_index] ?? ""}
                                 onChange={(e) => setReturnQty((p) => ({ ...p, [l.line_index]: e.target.value }))}
                                 placeholder="0"
                                 data-testid={`pos-return-qty-${l.line_index}`}
                                 className="w-[72px] shrink-0 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-center font-black"/>
                        ) : (
                          <span className="text-[11px] text-shTextMuted text-right max-w-[150px]">
                            {l.not_returnable_reason || "All returned"}
                          </span>
                        )}
                      </div>
                      {Number(returnQty[l.line_index] || 0) > 0 && (
                        /* Restock is a real decision, not a formality — an
                           unopened bag goes back, a chewed toy does not. */
                        <label className="flex items-center gap-2 mt-2 text-[12.5px] text-shTextMuted cursor-pointer">
                          <input type="checkbox" checked={returnRestock[l.line_index] !== false}
                                 onChange={(e) => setReturnRestock((p) => ({ ...p, [l.line_index]: e.target.checked }))}
                                 data-testid={`pos-return-restock-${l.line_index}`}/>
                          Back on the shelf (uncheck if it can&apos;t be resold)
                        </label>
                      )}
                    </div>
                  ))}
                </div>

                {returnTotal > 0 && (
                  <p className="text-shTextMuted text-[12.5px] mt-3" data-testid="pos-return-estimate">
                    About {money(returnTotal)} before tax — the register works out the exact refund,
                    including the tax that was charged.
                  </p>
                )}

                <input value={returnReason} onChange={(e) => setReturnReason(e.target.value)}
                       placeholder="Reason for the return (required)"
                       data-testid="pos-return-reason"
                       className="w-full mt-3 bg-[var(--sh-card-base)] border border-shBorder rounded p-2.5 text-shText text-sm"/>

                <div className="flex gap-3 mt-4">
                  <button onClick={() => setReturnSale(null)}
                          className="flex-1 text-shTextMuted font-black uppercase text-sm tracking-widest py-3">
                    Cancel
                  </button>
                  <button onClick={submitReturn} disabled={returnBusy || !returnLines.length}
                          data-testid="pos-return-confirm"
                          className="flex-1 bg-shPrimary text-bgHeader rounded-xl py-3 font-black uppercase tracking-widest disabled:opacity-40">
                    {returnBusy ? "Refunding…" : "Refund"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {onlinePaymentsOpen && (
        <div data-register-panel="" className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-4" data-testid="pos-online-payments-panel">
          <div className="flex items-center justify-between mb-2">
            <p className="text-shTextMuted text-[13px] uppercase tracking-widest font-black">Online Payments (Stripe)</p>
            <button onClick={loadOnlinePayments} className="text-[11px] uppercase tracking-widest font-black text-shTextMuted hover:text-shSecondary">
              <i className="fas fa-rotate-right mr-1" />Refresh
            </button>
          </div>
          <input value={onlineQuery} onChange={(e) => setOnlineQuery(e.target.value)} data-testid="pos-online-search"
                 placeholder="Search by name or order" aria-label="Search online payments"
                 className="w-full mb-2 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
          <StuckOnlinePayments onChanged={loadOnlinePayments} />
          <div className="space-y-2 max-h-96 overflow-y-auto">
            {onlinePayments.length === 0 && <p className="text-shTextMuted text-sm">No Stripe Online payments yet.</p>}
            {onlinePayments.map((p) => {
              const fullyRefunded = p.remaining_refundable <= 0.005;
              const card = p.card_brand ? `${p.card_brand[0].toUpperCase()}${p.card_brand.slice(1)}${p.card_last4 ? ` •••• ${p.card_last4}` : ""}` : null;
              return (
                <div key={p.payment_id} className="border border-shBorder rounded-lg p-3" data-testid={`online-payment-${p.payment_id}`}>
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div>
                      <p className="text-shText font-bold text-sm">{p.client_name || "Unknown client"}</p>
                      <p className="text-shTextMuted text-[12px]">
                        {p.shop_order_id ? `Order #${p.shop_order_id.slice(0, 8)}` : `Invoice #${(p.invoice_id || "").slice(0, 8)}`}
                        {" · "}{p.created_at ? new Date(p.created_at).toLocaleString() : "—"}
                        {card ? ` · ${card}` : ""}
                      </p>
                    </div>
                    <div className="text-right text-[12px] text-shTextMuted">
                      <p>Paid: <span className="text-shText font-bold">{money(p.amount)}</span></p>
                      <p>Refunded: <span className="text-shText font-bold">{money(p.refunded_amount)}</span></p>
                      <p>Refundable: <span className="text-shPrimary font-bold">{money(p.remaining_refundable)}</span></p>
                      {p.dispute_status && <p className="text-red-300 font-black uppercase tracking-wider">Dispute: {String(p.dispute_status).replaceAll("_", " ")} · {money(p.disputed_amount)}</p>}
                      {p.shop_refund_reconciliation_required && <p className="text-amber-300 font-black uppercase tracking-wider">Refund needs entitlement review</p>}
                    </div>
                    <div>
                      {p.shop_order_id ? (
                        fullyRefunded ? (
                          <span className="text-shTextMuted text-[11px] font-black uppercase tracking-widest">Fully Refunded</span>
                        ) : p.refund_in_progress ? (
                          <span className="text-shAccent text-[11px] font-black uppercase tracking-widest">Refund Processing</span>
                        ) : (
                          <button onClick={() => setRefundingShopPayment(p)} data-testid={`refund-shop-order-${p.payment_id}`}
                                  className="bg-shSecondary/15 border border-shSecondary/40 text-shSecondary px-3 py-1.5 rounded text-[11px] font-black uppercase tracking-widest hover:bg-shSecondary/25 transition">
                            Refund Order
                          </button>
                        )
                      ) : fullyRefunded ? (
                        <span className="text-shTextMuted text-[11px] font-black uppercase tracking-widest">Fully Refunded</span>
                      ) : p.refund_in_progress ? (
                        <button disabled className="bg-[var(--sh-card-base)] border border-shBorder text-shAccent px-3 py-1.5 rounded text-[11px] font-black uppercase tracking-widest opacity-70 cursor-not-allowed">
                          <i className="fas fa-circle-notch fa-spin mr-1" />Refund Processing
                        </button>
                      ) : (
                        <button onClick={() => setRefundingPayment(p)} data-testid={`refund-via-stripe-${p.payment_id}`}
                                className="bg-shSecondary/15 border border-shSecondary/40 text-shSecondary px-3 py-1.5 rounded text-[11px] font-black uppercase tracking-widest hover:bg-shSecondary/25 transition">
                          Refund via Stripe
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {onlineOrdersOpen && (
        <div data-register-panel="" className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-4" data-testid="pos-online-orders-panel">
          <div className="flex items-center justify-between mb-2">
            <p className="text-shTextMuted text-[13px] uppercase tracking-widest font-black">Online Orders (Shop)</p>
            <button onClick={loadOnlineOrders} className="text-[11px] uppercase tracking-widest font-black text-shTextMuted hover:text-shPrimary">
              <i className="fas fa-rotate-right mr-1" />Refresh
            </button>
          </div>
          <div className="space-y-2 max-h-96 overflow-y-auto">
            {onlineOrders.length === 0 && <p className="text-shTextMuted text-sm">No paid Shop orders yet.</p>}
            {onlineOrders.map((o) => {
              const busy = orderActionBusyId === o.id;
              const hasPhysical = (o.lines || []).some((l) => l.kind === "product");
              return (
                <div key={o.id} className="border border-shBorder rounded-lg p-3" data-testid={`online-order-${o.id}`}>
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div>
                      <p className="text-shText font-bold text-sm">
                        Order #{o.id.slice(0, 8).toUpperCase()} · {o.client_name || (o.is_guest_order ? "Guest" : "Unknown client")}
                        {/* Say so plainly. A guest order has no account
                            behind it by design, and without this the name
                            on it looks like a client record somebody is
                            about to go looking for and never find. */}
                        {o.is_guest_order && (
                          <span className="ml-2 inline-block border border-shSecondary/40 text-shSecondary text-[10px] font-black px-1.5 py-0.5 rounded-full align-middle"
                                data-testid={`online-order-guest-${o.id}`}>GUEST</span>
                        )}
                        {o.admin_unseen === true && (
                          <span className="ml-2 inline-block bg-shAccent text-bgHeader text-[10px] font-black px-1.5 py-0.5 rounded-full align-middle"
                                data-testid={`online-order-new-${o.id}`}>NEW</span>
                        )}
                      </p>
                      <p className="text-shTextMuted text-[12px]">
                        {o.created_at ? new Date(o.created_at).toLocaleString() : "—"} · {money(o.total)}
                        {o.is_guest_order && o.client_email ? ` · ${o.client_email}` : ""}
                        {o.client_phone ? <> · <a href={`tel:${o.client_phone}`} className="underline" data-testid={`shop-order-phone-${o.id}`}>{o.client_phone}</a></> : null}
                      </p>
                      <p className="text-[11px] text-shTextMuted mt-1">
                        {(o.lines || []).map((l) => `${l.quantity}× ${l.name}`).join(", ")}
                      </p>
                    </div>
                    <div className="text-right">
                      {/* For physical/mixed orders, pickup_status IS the customer-facing
                          status — fulfillment_status is an internal detail, never the
                          prominent label here. Non-physical orders have no pickup concept,
                          so fulfillment_status stays primary for those. */}
                      {o.fulfillment_status === "needs_attention" ? (
                        <span className="text-shAccent text-[11px] font-black uppercase tracking-widest">Needs Attention</span>
                      ) : hasPhysical ? (
                        o.pickup_status === "picked_up" ? (
                          <span className="text-shPrimary text-[11px] font-black uppercase tracking-widest">Completed</span>
                        ) : o.pickup_status === "ready_for_pickup" ? (
                          <span className="text-shPrimary text-[11px] font-black uppercase tracking-widest">Ready for Pickup</span>
                        ) : o.pickup_status === "preparing" ? (
                          <span className="text-shTextMuted text-[11px] font-black uppercase tracking-widest">Preparing</span>
                        ) : (
                          <span className="text-shTextMuted text-[11px] font-black uppercase tracking-widest">Processing</span>
                        )
                      ) : o.fulfillment_status === "fulfilled" ? (
                        <span className="text-shPrimary text-[11px] font-black uppercase tracking-widest">Fulfilled</span>
                      ) : (
                        <span className="text-shTextMuted text-[11px] font-black uppercase tracking-widest">Processing</span>
                      )}
                      {hasPhysical && (
                        <p className="text-[10px] text-shTextMuted mt-1">
                          Payment: Paid · Fulfillment: {o.fulfillment_status === "fulfilled" ? "Complete" : o.fulfillment_status === "needs_attention" ? "Attention" : "Processing"}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 mt-2 flex-wrap">
                    {o.fulfillment_status === "needs_attention" && (
                      <button onClick={() => runOrderAction(o.id, "retry_fulfillment")} disabled={busy}
                              data-testid={`online-order-retry-${o.id}`}
                              className="bg-shAccent/15 border border-shAccent/40 text-shAccent px-3 py-1.5 rounded text-[11px] font-black uppercase tracking-widest hover:bg-shAccent/25 transition disabled:opacity-50">
                        {busy ? "Retrying…" : "Retry Fulfillment"}
                      </button>
                    )}
                    {o.pickup_status === "preparing" && (
                      <button onClick={() => runOrderAction(o.id, "mark_ready")} disabled={busy}
                              data-testid={`online-order-mark-ready-${o.id}`}
                              className="bg-[var(--sh-card-base)] border border-shBorder hover:border-shPrimary/50 text-shText px-3 py-1.5 rounded text-[11px] font-black uppercase tracking-widest disabled:opacity-50">
                        Mark Ready
                      </button>
                    )}
                    {o.pickup_status === "ready_for_pickup" && (
                      <button onClick={() => runOrderAction(o.id, "mark_picked_up")} disabled={busy}
                              data-testid={`online-order-mark-picked-up-${o.id}`}
                              className="bg-[var(--sh-card-base)] border border-shBorder hover:border-shPrimary/50 text-shText px-3 py-1.5 rounded text-[11px] font-black uppercase tracking-widest disabled:opacity-50">
                        Mark Picked Up
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {registerToolsOpen && (
        <div ref={registerToolsRef} data-register-panel="" className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-4">
          {/* Remount on key change so a Close Register click re-reads the
              sh_register_default_tab deep-link even if tools were open. */}
          <RegisterTab key={registerToolsKey} excludeTabs={["sale"]} />
        </div>
      )}

      {/* Action Required — same shared panel as the Dashboard. It renders
          nothing for staff without booking permissions (the API 403s and the
          panel hides itself), so Front Desk never shows misleading actions. */}
      <PendingActionsPanel testid="frontdesk-pending-actions" compactWhenEmpty={false} />

      {/* Today's Visits — arrival/pickup roster. A focused list, not a
          second dashboard: three status tabs with counts, search, and just
          enough per-row detail to act (check in / check out) without
          leaving Front Desk. */}
      <div ref={visitsRef} className="sh-front-desk-panel p-4" data-testid="pos-todays-visits">
        <FrontDeskSectionHeader icon="fa-paw" tone="lime" title="Today's Visits"
          right={
            <button onClick={loadRoster} className="min-h-[36px] px-2 text-[11px] uppercase tracking-widest font-black text-shTextMuted hover:text-shPrimary">
              <i className="fas fa-rotate-right mr-1" />Refresh
            </button>
          }/>

        <div className="flex flex-wrap gap-2 mb-3">
          {[
            ["expected", `Expected (${rosterCounts.expected})`],
            ["on_site", `On-Site (${rosterCounts.on_site})`],
            ["checked_out", `Checked Out (${rosterCounts.checked_out})`],
            ["all", `All (${roster.length})`],
          ].map(([k, label]) => (
            <button key={k} onClick={() => { setVisitsTab(k); setVisitsExpanded(false); }} data-testid={`pos-visits-tab-${k}`}
                    className={`min-h-[36px] px-3 py-1.5 rounded-lg text-[11px] font-black uppercase tracking-widest transition ${visitsTab === k ? "bg-shPrimary text-bgHeader shadow-[0_0_14px_rgba(140,198,63,0.35)]" : "bg-[var(--sh-card-base)] border border-shBorder text-shTextMuted hover:border-shSecondary/45"}`}>
              {label}
            </button>
          ))}
        </div>
        <input value={visitsSearch} onChange={(e) => setVisitsSearch(e.target.value)} placeholder="Search by dog or client name"
               data-testid="pos-visits-search"
               className="w-full bg-black/20 border border-shBorder/60 rounded-xl px-3 py-2.5 text-shText text-sm mb-3 focus:outline-none focus:border-shSecondary/50" />

        {rosterLoading ? (
          <p className="text-shTextMuted text-sm py-4 text-center">Loading…</p>
        ) : visitsFiltered.length === 0 ? (
          <div className="rounded-xl border border-dashed border-shBorder/60 py-6 text-center" data-testid="pos-visits-empty">
            <p className="text-shTextMuted text-sm">No visits match this filter.</p>
            {canBookingEdit && visitsTab === "expected" && !visitsSearch && (
              <p className="text-[12px] text-shTextMuted mt-1">Walk-in arriving? Use <span className="text-shPrimary font-black">Quick Check-In / Walk-In</span> above.</p>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            {visitsVisible.map((row) => {
              const bucket = classifyVisit(row);
              const label = visitStatusLabel(row);
              const missed = isMissedCheckout(row);
              const arrivedAt = row.checked_in_at ? new Date(row.checked_in_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "—";
              const timeLabel = bucket === "expected" ? (row.dropoff_time || row.time || "—") : arrivedAt;
              return (
                <div key={row.booking_id}
                     className={`rounded-xl border p-2.5 sm:p-3 flex flex-wrap items-center gap-x-3 gap-y-2 transition hover:bg-white/[0.03] ${
                       missed ? "border-shAccent/60 bg-gradient-to-r from-shAccent/[0.12] to-black/15"
                       : bucket === "on_site" ? "border-shSecondary/45 bg-gradient-to-r from-shSecondary/[0.10] to-black/15"
                       : bucket === "checked_out" ? "border-shBorder/60 bg-black/10 opacity-80"
                       : "border-shPrimary/40 bg-gradient-to-r from-shPrimary/[0.09] to-black/15"}`}
                     data-testid={`pos-visit-row-${row.booking_id}`}>
                  {/* Time block + colored state bar, like a run sheet. */}
                  <span className={`self-stretch w-1 rounded-full shrink-0 ${missed ? "bg-shAccent" : bucket === "on_site" ? "bg-shSecondary" : bucket === "checked_out" ? "bg-shBorder" : "bg-shPrimary"}`} aria-hidden="true"/>
                  <span className="w-[52px] shrink-0 text-center">
                    <span className="block text-[13px] font-black text-shText leading-tight">{timeLabel}</span>
                    <span className="block text-[8.5px] font-black uppercase tracking-widest text-shTextMuted mt-0.5">{bucket === "expected" ? "Drop-off" : bucket === "checked_out" ? "Arrived" : "Arrived"}</span>
                  </span>
                  <FrontDeskDogAvatar name={row.dog_name} bucket={bucket} photo={dogPhotos[row.dog_id]}/>
                  <div className="min-w-[9rem] flex-1">{/* never squeezed out by the buttons: they wrap to the next line instead */}
                    <p className="text-shText font-black text-[14px] leading-tight truncate">{row.dog_name}</p>
                    <p className="text-shTextMuted text-[11.5px] truncate">
                      {[row.breed, row.client_name].filter(Boolean).join(" · ")}
                      {row.bill_to_client_id && row.bill_to_client_id !== row.client_id && (
                        <span className="text-shSecondary font-bold" data-testid={`pos-visit-paid-by-${row.booking_id}`}> · Paid by {row.bill_to_client_name}</span>
                      )}
                    </p>
                    <p className="text-shTextMuted text-[11px] truncate">
                      <span className="text-shSecondary font-bold capitalize">{String(row.service_type || "").replace(/_/g, " ")}</span>
                      {bucket === "expected" && row.pickup_time && <> · Pickup {row.pickup_time}</>}
                      {bucket === "on_site" && row.pickup_time && <> · Pickup {row.pickup_time}</>}
                      {bucket === "checked_out" && row.checked_out_at && <> · Out {new Date(row.checked_out_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</>}
                      {(row.kennel || row.room || row.crate || row.yard_group || row.training_group) && (
                        <> · {[row.kennel, row.room, row.crate, row.yard_group, row.training_group].filter(Boolean).join(" / ")}</>
                      )}
                    </p>
                  </div>
                  {/* Two buttons on an on-site row now: let them wrap under the chip on a phone, never push the name out. */}
                  <div className="flex flex-wrap items-center justify-end gap-2 ml-auto">
                    <FrontDeskStatusChip bucket={bucket} missed={missed} label={label}/>
                    {canGuestDog && !missed && (bucket === "expected" || bucket === "on_site") && ["daycare", "boarding"].includes(row.service_type) && (
                      <button onClick={() => setGuestRow(row)} data-testid={`pos-visit-guest-dog-${row.booking_id}`}
                              title="Add an extra dog that isn't on file, just for this visit" aria-label={`Add a guest dog to ${row.dog_name}'s visit`}
                              className="bg-[var(--sh-card-base)] border border-shBorder text-shTextMuted rounded-lg px-3 min-h-[42px] inline-flex items-center gap-1.5 text-[11px] font-black uppercase tracking-widest hover:text-shText hover:border-shSecondary/60 transition">
                        <i className="fas fa-plus"/>
                        <span>Guest dog</span>
                      </button>
                    )}
                    {bucket === "expected" && (
                      <button onClick={() => doCheckIn(row)} disabled={checkInBusyId === row.booking_id} data-testid={`pos-visit-checkin-${row.booking_id}`}
                              className="bg-shPrimary text-bgHeader rounded-lg px-4 py-2.5 min-h-[42px] text-[12px] font-black uppercase tracking-widest shadow-[0_8px_22px_-10px_rgba(140,198,63,0.8)] hover:brightness-110 transition disabled:opacity-50">
                        {checkInBusyId === row.booking_id ? "Checking In…" : "Check In"}
                      </button>
                    )}
                    {/* Not on a missed checkout from an earlier day: that dog needs checking out, not un-checking-in. */}
                    {bucket === "on_site" && !missed && (
                      <button onClick={() => undoCheckIn(row)} disabled={undoCheckInBusyId === row.booking_id}
                              data-testid={`pos-visit-undo-checkin-${row.booking_id}`}
                              title="Undo check-in (checked in by mistake)" aria-label={`Undo ${row.dog_name}'s check-in`}
                              className="bg-[var(--sh-card-base)] border border-shBorder text-shTextMuted rounded-lg px-3 min-h-[42px] inline-flex items-center gap-1.5 text-[11px] font-black uppercase tracking-widest hover:text-shText hover:border-shAccent/60 transition disabled:opacity-50">
                        <i className={`fas ${undoCheckInBusyId === row.booking_id ? "fa-spinner fa-spin" : "fa-rotate-left"}`}/>
                        <span className="hidden sm:inline">Undo</span>
                      </button>
                    )}
                    {bucket === "on_site" && (
                      <button onClick={() => takeDropoffPayment(row)} disabled={dropoffPayBusyId === row.booking_id}
                              data-testid={`pos-visit-pay-${row.booking_id}`} title="Take payment now, at drop-off"
                              className="bg-[var(--sh-card-base)] border border-shPrimary/60 text-shPrimary rounded-lg px-3 py-2.5 min-h-[42px] text-[12px] font-black uppercase tracking-widest hover:bg-shPrimary/10 transition disabled:opacity-50">
                        {dropoffPayBusyId === row.booking_id ? "Loading…" : "Take Payment"}
                      </button>
                    )}
                    {bucket === "on_site" && (
                      <button onClick={() => openCheckoutFor(row.booking_id)} disabled={checkoutLoadingId === row.booking_id} data-testid={`pos-visit-checkout-${row.booking_id}`}
                              className="bg-[var(--sh-card-base)] border border-shSecondary/60 text-shSecondary rounded-lg px-4 py-2.5 min-h-[42px] text-[12px] font-black uppercase tracking-widest hover:bg-shSecondary/10 transition disabled:opacity-50">
                        {checkoutLoadingId === row.booking_id ? "Loading…" : "Check Out"}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {!rosterLoading && visitsFiltered.length > VISITS_COLLAPSED_LIMIT && (
          <button onClick={() => setVisitsExpanded((v) => !v)} data-testid="pos-visits-expand"
                  className="mt-3 text-[11px] font-black uppercase tracking-widest text-shPrimary">
            {visitsExpanded ? "Show fewer" : `Show all ${visitsFiltered.length}`}
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-4">
        {/* Left: client + products */}
        <div className="lg:col-span-3 space-y-4">
          {/* Client panel */}
          <div className="sh-front-desk-panel p-4">
            {!selectedClient ? (
              <>
                <p className="text-shTextMuted text-[13px] uppercase tracking-widest font-black mb-2">Client</p>
                <input value={clientQuery} onChange={(e) => setClientQuery(e.target.value)}
                       placeholder="Search client (or leave blank for Walk-in)"
                       data-testid="pos-client-search"
                       className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-3 text-shText" />
                {clientResults.length > 0 && (
                  <div className="mt-2 space-y-1 max-h-48 overflow-y-auto">
                    {clientResults.map((c) => (
                      <button key={c.id} onClick={() => pickClient(c)}
                              className="w-full flex items-center gap-2 text-left bg-[var(--sh-card-base)] hover:border-shPrimary/50 border border-shBorder rounded p-2 text-shText text-sm">
                        <span data-testid={`pos-client-result-avatar-${c.id}`}
                              className="w-7 h-7 text-[12px] rounded-full bg-shPrimary/20 text-shPrimary font-black grid place-items-center border border-shBorder shrink-0">
                          {(c.name || "?").trim().charAt(0).toUpperCase() || "?"}
                        </span>
                        <span>{c.name} <span className="text-shTextMuted">{c.email}</span></span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <div>
                <div className="flex items-center justify-between">
                  <p className="text-shText font-black text-lg">{selectedClient.name}</p>
                  <button onClick={clearClient} className="text-shTextMuted hover:text-shText text-sm">
                    <i className="fas fa-times mr-1" />Walk-in
                  </button>
                </div>
                {selectedClient.dogs?.length > 0 && (
                  <p className="text-shTextMuted text-sm mt-1">Dogs: {selectedClient.dogs.map((d) => d.name).join(", ")}</p>
                )}
                <div className="flex flex-wrap gap-3 mt-2 text-sm">
                  {Number(selectedClient.credits || 0) > 0 && <span className="text-shPrimary">{selectedClient.credits} daycare credits</span>}
                  {Number(selectedClient.boarding_credits || 0) > 0 && <span className="text-shPrimary">{selectedClient.boarding_credits} boarding credits</span>}
                  {Number(selectedClient.training_credits || 0) > 0 && <span className="text-shPrimary">{selectedClient.training_credits} training credits</span>}
                  {Number(selectedClient.account_balance || 0) !== 0 && (
                    <span className={selectedClient.account_balance > 0 ? "text-shAccent" : "text-shPrimary"}>
                      Tab: {money(selectedClient.account_balance)}
                    </span>
                  )}
                </div>

                <div className="mt-3 space-y-2">
                  {clientInvoice && (
                    <button onClick={() => setShowTakePayment(true)} data-testid="pos-pay-invoice"
                            className="w-full bg-[var(--sh-card-base)] border border-shPrimary/50 text-shPrimary rounded-xl py-3 font-black uppercase tracking-widest text-sm">
                      Pay Invoice — {money(clientInvoice.balance)}
                    </button>
                  )}
                  {!clientInvoice && clientInvoiceError && (
                    <div className="w-full border border-shAccent/40 text-shAccent rounded-xl py-3 px-3 text-[12px] font-black uppercase tracking-widest text-center"
                         data-testid="pos-invoice-lookup-error">
                      Couldn't check for open invoices — retry before taking payment
                    </div>
                  )}
                  {!clientInvoice && !clientInvoiceError && (
                    <button onClick={() => setShowTakePayment(true)}
                            className="w-full bg-[var(--sh-card-base)] border border-shBorder text-shTextMuted rounded-xl py-3 font-black uppercase tracking-widest text-sm">
                      Pay Account / Tab
                    </button>
                  )}
                  {/* Status-aware — never a blanket "Check Out {dog}" label
                      regardless of whether the dog has even arrived yet.
                      Reads the same roster rows as Today's Visits, so this
                      panel can never disagree with it about who's expected/
                      on-site (also naturally covers ongoing boarding stays
                      that began before today). */}
                  {clientBookings.map((b) => {
                    const bucket = classifyVisit(b);
                    if (bucket === "checked_out") {
                      return (
                        <div key={b.booking_id}
                             className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded-xl py-3 font-black uppercase tracking-widest text-sm text-shTextMuted text-center">
                          Checked Out · {dogLabel(b)} ({b.service_type}) · {new Date(b.checked_out_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                        </div>
                      );
                    }
                    if (bucket === "on_site") {
                      return (
                        <button key={b.booking_id} onClick={() => openCheckoutFor(b.booking_id)} disabled={checkoutLoadingId === b.booking_id}
                                data-testid={`pos-client-checkout-${b.booking_id}`}
                                className="w-full bg-[var(--sh-card-base)] border border-shBorder hover:border-shPrimary/50 rounded-xl py-3 font-black uppercase tracking-widest text-sm text-shText disabled:opacity-50">
                          {checkoutLoadingId === b.booking_id ? "Loading…" : `Check Out ${dogLabel(b)} (${b.service_type})`}
                          {isMissedCheckout(b) && <span className="ml-2 text-shAccent">· Missed Checkout</span>}
                        </button>
                      );
                    }
                    return (
                      <button key={b.booking_id} onClick={() => doCheckIn(b)} disabled={checkInBusyId === b.booking_id}
                              data-testid={`pos-client-checkin-${b.booking_id}`}
                              className="w-full bg-shPrimary/10 border border-shPrimary/40 hover:border-shPrimary rounded-xl py-3 font-black uppercase tracking-widest text-sm text-shPrimary disabled:opacity-50">
                        {checkInBusyId === b.booking_id ? "Checking In…" : `Check In ${dogLabel(b)} (${b.service_type})`}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Product panel */}
          <div className="sh-front-desk-panel p-4">
            <div className="sh-front-desk-panel__head"><div><p className="sh-front-desk-panel__eyebrow">Register catalog</p><h3 className="sh-front-desk-panel__title">Products & Services</h3></div></div>
            <input ref={productSearchRef} value={productSearch} onChange={(e) => setProductSearch(e.target.value)} onKeyDown={scanProductBySku}
                   placeholder="Search by name, SKU, category… or scan a barcode"
                   data-testid="pos-product-search"
                   className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText mb-2" />
            {categoryPills.length > 0 && (
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2 mb-3" data-testid="pos-category-pills">
                <button onClick={() => setActiveCategory("")} data-testid="pos-category-all" aria-pressed={!activeCategory || undefined}
                        className={`rounded-2xl border p-3 text-left min-h-[76px] flex flex-col justify-between transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-shPrimary ${!activeCategory ? "border-shPrimary/70 bg-shPrimary/[0.10] ring-2 ring-shPrimary ring-inset" : "border-shBorder/60 bg-black/15 hover:border-shSecondary/45"}`}>
                  <i className="fas fa-border-all text-[16px] text-shText" aria-hidden="true"/>
                  <span className="mt-1.5">
                    <span className="block text-[12px] font-black uppercase tracking-[0.08em] text-shText leading-tight">All</span>
                    <span className="block text-[10px] font-bold text-shTextMuted mt-0.5">{products.length} item{products.length === 1 ? "" : "s"}</span>
                  </span>
                </button>
                {categoryPills.map((c, i) => (
                  <CatalogCategoryTile key={c.id} label={c.label} count={c.count} index={i}
                                       active={activeCategory === c.id}
                                       onClick={() => setActiveCategory(activeCategory === c.id ? "" : c.id)}
                                       testid={`pos-category-${c.id}`}/>
                ))}
              </div>
            )}
            <div className="grid grid-cols-2 sm:grid-cols-2 md:grid-cols-3 gap-2">
              {filteredProducts.map((item) => {
                const hasVariants = item.kind === "product" && item.variants?.length > 0;
                const outOfStock = item.kind === "product" && !hasVariants && item.track_inventory && Number(item.stock_on_hand || 0) <= 0.0005;
                const lowStock = item.kind === "product" && !hasVariants && item.track_inventory && !outOfStock && item.low_stock_threshold != null &&
                  Number(item.stock_on_hand || 0) <= Number(item.low_stock_threshold) + 0.0005;
                return (
                  <button key={`${item.kind}-${item.id}`} onClick={() => openItem(item)} disabled={outOfStock}
                          data-testid={`pos-product-${item.id}`}
                          className="bg-[var(--sh-card-base)] border border-shBorder hover:border-shPrimary/50 rounded-xl p-3 text-left disabled:opacity-40 disabled:hover:border-shBorder">
                    <ItemThumbnail imageId={item.image_id} alt={item.name} variant="banner" size={80} fit="contain" className="mb-1.5" />
                    <p className="text-shText font-bold text-sm truncate">{item.name}</p>
                    {item.category_name && (
                      <p className="text-shTextMuted text-[10px] font-black uppercase tracking-widest truncate">{item.category_name}</p>
                    )}
                    {hasVariants ? (
                      <p className="text-shPrimary font-black">
                        {(() => { const prices = item.variants.map((v) => v.price); const lo = Math.min(...prices), hi = Math.max(...prices);
                          return lo === hi ? money(lo) : `From ${money(lo)}`; })()}
                      </p>
                    ) : item.has_price_override ? (
                      <div>
                        <p className="text-shPrimary font-black">{money(item.effective_price)} <span className="text-shTextMuted text-[10px] font-black uppercase tracking-widest">Your Price</span></p>
                        <p className="text-shTextMuted text-[11px] line-through">{money(item.list_price)}</p>
                      </div>
                    ) : (
                      <p className="text-shPrimary font-black">{money(item.effective_price)}</p>
                    )}
                    {hasVariants && (
                      <p className="text-shTextMuted text-[11px] font-black uppercase tracking-widest mt-0.5">
                        {item.variants.length} option{item.variants.length === 1 ? "" : "s"}
                        {item.variants.every((v) => !v.in_stock) && <span className="text-shDanger"> • All Out of Stock</span>}
                      </p>
                    )}
                    {item.personalization_fields?.length > 0 && (
                      <p className="text-shSecondary text-[10px] font-black uppercase tracking-widest mt-0.5">
                        <i className="fas fa-pen mr-1" />Personalized
                      </p>
                    )}
                    {item.kind === "product" && !hasVariants && item.track_inventory && (
                      <p className={`text-[11px] font-black uppercase tracking-widest mt-0.5 ${outOfStock ? "text-shDanger" : lowStock ? "text-shAccent" : "text-shTextMuted"}`}>
                        {outOfStock ? (Number(item.stock_held || 0) > 0 ? "Held for online order" : "Out of Stock") : lowStock ? `${item.stock_on_hand} left • Low Stock` : `${item.stock_on_hand} in stock`}
                        {!outOfStock && Number(item.stock_held || 0) > 0 && ` • ${item.stock_held} held online`}
                      </p>
                    )}
                    {item.kind === "credit_pack" && (
                      <p className="text-shTextMuted text-[11px] font-black uppercase tracking-widest mt-0.5">
                        {creditPackStaffLine(item)}
                      </p>
                    )}
                    {item.kind === "training_program" && (
                      <p className="text-shTextMuted text-[11px] font-black uppercase tracking-widest mt-0.5">
                        {item.format_count ? `${item.format_count} ${item.format_unit || "sessions"}` : "Training program"}
                      </p>
                    )}
                    <span className="mt-1.5 inline-block text-shSecondary text-[11px] font-black uppercase tracking-widest">
                      <i className="fas fa-cart-plus mr-1" />Add to Cart
                    </span>
                  </button>
                );
              })}
              {filteredProducts.length === 0 && (
                <p className="text-shTextMuted text-sm col-span-full" data-testid="pos-no-products">No products found.</p>
              )}
            </div>
            {canPricingActions && (
              <button onClick={() => setCustomOpen((o) => !o)}
                      className="mt-3 w-full bg-[var(--sh-card-base)] border border-shBorder text-shTextMuted rounded-xl py-2 text-sm font-black uppercase tracking-widest">
                + Custom Item
              </button>
            )}
            {customOpen && (
              <div className="mt-2 space-y-2 bg-[var(--sh-card-base)] border border-shBorder rounded-xl p-3">
                <input value={customDesc} onChange={(e) => setCustomDesc(e.target.value)} placeholder="Description"
                       className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                <input type="number" value={customAmount} onChange={(e) => setCustomAmount(e.target.value)} placeholder="Amount"
                       className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                <input value={customReason} onChange={(e) => setCustomReason(e.target.value)} placeholder="Reason (required)"
                       className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                <div className="grid grid-cols-2 gap-2" data-testid="pos-custom-kind">
                  {[["merchandise", "Merchandise — taxable"], ["service", "Service — no sales tax"]].map(([k, label]) => (
                    <label key={k} className={`cursor-pointer rounded px-2 py-2 border text-[11px] font-black uppercase tracking-widest text-center ${
                        customKind === k ? "bg-shPrimary/15 border-shPrimary/40 text-shPrimary" : "bg-[var(--sh-card-base)] border-shBorder text-shTextMuted"}`}>
                      <input type="radio" name="pos-custom-kind" value={k} checked={customKind === k}
                             onChange={() => setCustomKind(k)} data-testid={`pos-custom-kind-${k}`}
                             className="mr-1 accent-shPrimary" />{label}
                    </label>
                  ))}
                </div>
                {!customKind && (customDesc.trim() || customAmount || customReason.trim()) && (
                  <p className="text-shTextMuted text-[11px]" data-testid="pos-custom-kind-required">
                    Pick merchandise or service before adding it.
                  </p>
                )}
                <button onClick={addCustom} disabled={!customReady}
                        className="w-full bg-shPrimary text-bgHeader rounded py-2 font-black uppercase text-[12px] tracking-widest disabled:opacity-40 disabled:cursor-not-allowed">
                  Add to Cart
                </button>
              </div>
            )}

            {/* Gift cards. A line like any other, so it rings on one receipt
                with whatever else is being bought. */}
            <button onClick={() => setGiftOpen((v) => !v)} data-testid="pos-gift-card-toggle"
                    className="mt-2 w-full bg-[var(--sh-card-base)] border border-shBorder rounded-xl py-2.5 text-[12px] font-black uppercase tracking-widest text-shTextMuted hover:border-shPrimary/50">
              <i className="fas fa-gift mr-1.5"/>Sell a gift card
            </button>
            {giftOpen && (
              <div className="mt-2 space-y-2" data-testid="pos-gift-card-form">
                <input type="number" value={giftAmount} onChange={(e) => setGiftAmount(e.target.value)}
                       placeholder="Amount on the card" data-testid="pos-gift-amount"
                       disabled={!giftTopup && giftStockCard?.face_value != null}
                       className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm disabled:opacity-60" />
                <input value={giftRecipient} onChange={(e) => setGiftRecipient(e.target.value)}
                       placeholder="Who is it for? (optional)" data-testid="pos-gift-recipient"
                       className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                {!giftTopup && (
                  <>
                    <input value={giftEmail} onChange={(e) => setGiftEmail(e.target.value)}
                           type="email" placeholder="Email it instead of printing (optional)"
                           data-testid="pos-gift-email"
                           className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                    {giftEmail.trim() && (
                      <p className="text-[11px] text-shPrimary font-black uppercase tracking-widest"
                         data-testid="pos-gift-digital-note">
                        Digital card — the code is emailed, nothing to print.
                      </p>
                    )}
                  </>
                )}
                <input value={giftStockCode}
                       onChange={(e) => { setGiftStockCode(e.target.value); setGiftStockCard(null); }}
                       onBlur={lookupStockCard}
                       placeholder="Code off a printed card (optional)" data-testid="pos-gift-stock-code"
                       className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                {giftTopup && giftStockCard && (
                  <p className="text-[11px] text-shPrimary font-black uppercase tracking-widest"
                     data-testid="pos-gift-topup-note">
                    Adding to this card · {money(giftStockCard.balance)} on it now
                  </p>
                )}
                {!giftTopup && giftStockCard?.face_value != null && (
                  <p className="text-[11px] text-shPrimary font-black uppercase tracking-widest"
                     data-testid="pos-gift-fixed-note">
                    {money(giftStockCard.face_value)} card — that is what it sells for.
                  </p>
                )}
                <p className="text-[11px] text-shTextMuted">
                  Selling a card off the rack? Type its code and this sale loads
                  <b className="text-shText"> that</b> card. Leave it empty and a new
                  code is made, printed on the receipt.
                </p>
                <p className="text-[11px] text-shTextMuted">
                  No sales tax on the card itself — tax is charged on whatever it buys.
                </p>
                <button onClick={addGiftCard} data-testid="pos-gift-add"
                        className="w-full bg-shPrimary text-bgHeader rounded py-2 font-black uppercase text-[12px] tracking-widest">
                  Add to Cart
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Right: cart — persistently visible on desktop while staff browse. */}
        <div className="lg:col-span-2">
          <div className="sh-front-desk-cart sh-hue-card sh-hue-card--lime p-4 lg:sticky lg:top-4 rounded-2xl">
            <div className="flex items-center justify-between mb-2">
              <p className="text-shText text-[14px] uppercase tracking-[0.12em] font-black"><i className="fas fa-cart-shopping mr-2 text-shPrimary"/>Your Cart
                {cartLines.length > 0 && <span className="ml-2 text-[11px] text-shTextMuted normal-case tracking-normal font-bold">{cartLines.length} item{cartLines.length === 1 ? "" : "s"}</span>}
              </p>
              {cartLines.length > 0 && (
                <button onClick={resetCart} data-testid="pos-clear-cart"
                        className="text-shTextMuted hover:text-shDanger text-[11px] font-black uppercase tracking-widest">
                  Clear Cart
                </button>
              )}
            </div>
            {/* Who this sale belongs to — mirrors the client panel state. */}
            {dropoffNotice && cartLines.length > 0 && (
              <div className="rounded-xl border border-shPrimary/50 bg-shPrimary/[0.08] px-3 py-2.5 mb-3 text-[13px]" data-testid="pos-dropoff-notice">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-shText font-black"><i className="fas fa-hand-holding-dollar text-shPrimary mr-1.5"/>Drop-off payment · {dropoffNotice.title}</p>
                  <button type="button" onClick={() => setDropoffNotice(null)} aria-label="Hide this note" className="text-shTextMuted hover:text-shText"><i className="fas fa-times"/></button>
                </div>
                <p className="text-shTextMuted mt-1">{dropoffNotice.body}</p>
                {(dropoffNotice.notes || []).map((n, i) => (
                  <p key={i} className="text-shText mt-1" data-testid="pos-dropoff-note"><i className="fas fa-circle-info text-shPrimary mr-1.5"/>{n}</p>
                ))}
              </div>
            )}
            <div ref={cartPanelRef} className={`rounded-xl border px-3 py-2 mb-3 flex items-center gap-2.5 ${selectedClient ? "border-shSecondary/45 bg-shSecondary/[0.07]" : "border-shBorder/60 bg-black/15"}`} data-testid="pos-cart-client">
              <span className={`w-8 h-8 rounded-lg grid place-items-center border shrink-0 ${selectedClient ? "border-shSecondary/50 bg-shSecondary/15 text-shSecondary" : "border-shBorder/60 bg-black/20 text-shTextMuted"}`}>
                <i className={`fas ${selectedClient ? "fa-user" : "fa-person-walking"} text-[13px]`}/>
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-black text-shText truncate">{selectedClient ? selectedClient.name : "Walk-in sale"}</span>
                <span className="block text-[10.5px] text-shTextMuted">{selectedClient ? "Client pricing applied" : "Select a client for packs, programs & client pricing"}</span>
              </span>
            </div>
            <div className="space-y-2 max-h-80 overflow-y-auto">
              {cartLines.length === 0 && <p className="text-shTextMuted text-sm">Cart is empty.</p>}
              {cartLines.map((l, i) => (
                <div key={i} className="flex items-center justify-between text-sm border-b border-shBorder pb-2" data-testid="pos-cart-line">
                  <div className="flex-1 min-w-0">
                    {/* Gift card lines carry a description and no name, so
                        falling straight through to l.name rendered an empty
                        row — and now the rack code has to be readable here
                        before the sale is taken. */}
                    <p className="text-shText truncate">{l.name || l.description}</p>
                    {l.personalization && (
                      <p className="text-shSecondary text-[11px]" data-testid={`pos-cart-personalization-${i}`}>
                        <i className="fas fa-pen mr-1" />
                        {Object.entries(l.personalization).map(([k, v]) => `${k}: ${v}`).join(" · ")}
                      </p>
                    )}
                    {l.kind === "credit_pack" && <p className="text-shTextMuted text-[10px] uppercase tracking-widest">Credit Pack</p>}
                    {l.kind === "training_program" && <p className="text-shTextMuted text-[10px] uppercase tracking-widest">Training Program</p>}
                    {l.has_price_override && <p className="text-shPrimary text-[10px] font-black uppercase tracking-widest">Client price applied</p>}
                    {l.kind !== "custom" && (
                      <div className="flex items-center gap-2 mt-1">
                        <button onClick={() => updateQty(i, -1)} className="w-6 h-6 bg-[var(--sh-card-base)] rounded text-shText">-</button>
                        <span className="text-shTextMuted w-6 text-center">{l.qty}</span>
                        <button onClick={() => updateQty(i, 1)} className="w-6 h-6 bg-[var(--sh-card-base)] rounded text-shText">+</button>
                      </div>
                    )}
                  </div>
                  <div className="text-right">
                    {/* Gift card lines carry gift_card_amount and no unit_price,
                        so this read NaN and rendered $0.00 next to a card the
                        customer is paying real money for. */}
                    <p className="text-shText font-bold">{money(
                      l.kind === "custom" ? l.custom_amount
                      : l.kind === "gift_card" ? l.gift_card_amount * l.qty
                      : l.unit_price * l.qty)}</p>
                    <button onClick={() => removeLine(i)} className="text-shTextMuted hover:text-shDanger text-xs">Remove</button>
                  </div>
                </div>
              ))}
            </div>

            {canPricingActions && cartLines.length > 0 && !discount && (
              <button onClick={() => setDiscountOpen((o) => !o)}
                      className="mt-2 text-shPrimary text-[12px] font-black uppercase tracking-widest">
                + Discount
              </button>
            )}
            {discountOpen && (
              <div className="mt-2 space-y-2 bg-[var(--sh-card-base)] border border-shBorder rounded-xl p-3">
                <div className="flex gap-2">
                  <button onClick={() => setDiscountKind("fixed")} className={`flex-1 py-1 rounded text-[11px] font-black uppercase ${discountKind === "fixed" ? "bg-shPrimary text-bgHeader" : "bg-[var(--sh-card-base)] text-shTextMuted"}`}>$ Fixed</button>
                  <button onClick={() => setDiscountKind("percent")} className={`flex-1 py-1 rounded text-[11px] font-black uppercase ${discountKind === "percent" ? "bg-shPrimary text-bgHeader" : "bg-[var(--sh-card-base)] text-shTextMuted"}`}>% Percent</button>
                </div>
                <input type="number" value={discountValue} onChange={(e) => setDiscountValue(e.target.value)} placeholder="Value"
                       className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                <input value={discountReason} onChange={(e) => setDiscountReason(e.target.value)} placeholder="Reason (required)"
                       className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
                <button onClick={applyDiscount} className="w-full bg-shPrimary text-bgHeader rounded py-2 font-black uppercase text-[12px] tracking-widest">Apply</button>
              </div>
            )}
            {discount && (
              <div className="mt-2 flex items-center justify-between text-sm">
                <span className="text-shTextMuted">Discount ({discount.reason})</span>
                <button onClick={() => setDiscount(null)} className="text-shTextMuted hover:text-shDanger text-xs">Remove</button>
              </div>
            )}

            <div className="mt-3 pt-3 border-t border-shBorder space-y-1 text-sm">
              <div className="flex justify-between text-shTextMuted" data-testid="pos-cart-subtotal"><span>Subtotal</span><span>{money(priced?.subtotal)}</span></div>
              {priced?.discount_amount > 0 && <div className="flex justify-between text-shTextMuted"><span>Discount</span><span>-{money(priced.discount_amount)}</span></div>}
              {priced?.tax_amount > 0 && <div className="flex justify-between text-shTextMuted" data-testid="pos-cart-tax"><span>Tax{priced.tax_rate_pct > 0 ? ` (${priced.tax_rate_pct}%)` : ""}</span><span>{money(priced.tax_amount)}</span></div>}
              {priced?.taxable_subtotal > 0 && !(priced?.tax_amount > 0) && (
                /* There is merchandise in this cart and no tax on it. Silence
                   here is how untaxed sales go out unnoticed, so say it. */
                <div className="text-[12px] text-shOrange font-black" data-testid="pos-no-tax-notice">
                  No sales tax is being charged on merchandise — switch it on in Settings → Sales Tax.
                </div>
              )}
              {priced?.printify_shipping_amount > 0 && (
                /* Printify's own real shipping rate (owner request) — a
                   SEPARATE charge from sales tax, only present once "Ship
                   to Them" is actually chosen (see the fulfillment summary
                   right below). Never shown for pickup. */
                <div className="flex justify-between text-shTextMuted" data-testid="pos-cart-printify-shipping">
                  <span>Shipping (Printify)</span><span>{money(priced.printify_shipping_amount)}</span>
                </div>
              )}
              <div className="flex justify-between items-baseline text-shText font-black"><span className="text-[15px]">Total</span><span className="text-[24px]">{money(total)}</span></div>
            </div>

            {hasPrintifyLine && printifyFulfillment && (
              <div className="mt-2 flex items-center justify-between text-[12px]" data-testid="pos-printify-fulfillment-summary">
                <span className="text-shTextMuted">
                  <i className={`fas ${printifyFulfillment.method === "pickup" ? "fa-store" : "fa-truck"} mr-1.5`}/>
                  {printifyFulfillment.method === "pickup" ? "Pick up here" : `Ship to ${printifyFulfillment.shipping_address?.first_name || "customer"}`}
                </span>
                <button onClick={() => setPrintifyModalOpen(true)} className="text-shSecondary font-black uppercase tracking-widest">Change</button>
              </div>
            )}

            <button onClick={openTender} disabled={cartLines.length === 0 || !priced} data-testid="pos-checkout-button"
                    className="sh-front-desk-checkout mt-4 w-full min-h-[54px] bg-gradient-to-r from-shPrimary to-[#b7e35c] text-bgHeader font-black uppercase tracking-widest text-[15px] rounded-xl shadow-[0_0_24px_rgba(140,198,63,0.45)] hover:brightness-110 transition disabled:opacity-40 disabled:shadow-none">
              Checkout{cartLines.length > 0 && priced ? ` · ${money(total)}` : ""}
            </button>
          </div>

          {/* Contextual first-use guidance — plain help, not a workflow engine. */}
          {!guideDismissed && (
            <div className="mt-3 rounded-2xl border border-shSecondary/40 bg-shSecondary/[0.06] p-3.5 flex items-start gap-3" data-testid="pos-staff-guide">
              <span className="w-9 h-9 rounded-full grid place-items-center bg-shSecondary/15 border border-shSecondary/45 text-shSecondary shrink-0"><i className="fas fa-circle-question text-[14px]"/></span>
              <div className="min-w-0 flex-1">
                <p className="text-[12px] font-black uppercase tracking-[0.1em] text-shSecondary">What do I do next?</p>
                <p className="text-[12px] text-shTextMuted mt-1 leading-relaxed">
                  Check dogs in from <b className="text-shText">Today&apos;s Visits</b>, add anything they&apos;re buying from <b className="text-shText">Products &amp; Services</b>, then hit the green <b className="text-shText">Checkout</b>. The register must be open before taking cash.
                </p>
              </div>
              <button onClick={() => setGuideDismissed(true)} aria-label="Dismiss guide" className="text-shTextMuted hover:text-shText px-1"><i className="fas fa-times"/></button>
            </div>
          )}
        </div>
      </div>

      {/* Mobile sticky checkout bar — the cart lives at the bottom of the
          single-column flow, so surface the total + the SAME openTender
          action the cart button uses. Desktop keeps the persistent cart. */}
      {cartLines.length > 0 && priced && (
        <div className="lg:hidden fixed bottom-0 inset-x-0 z-40 px-3 pb-[max(0.6rem,env(safe-area-inset-bottom))]" data-testid="pos-mobile-checkout-bar">
          <button onClick={openTender}
                  className="w-full min-h-[54px] rounded-2xl bg-gradient-to-r from-shPrimary to-[#b7e35c] text-bgHeader font-black uppercase tracking-widest text-[14px] shadow-[0_-6px_30px_rgba(0,0,0,0.5),0_0_24px_rgba(140,198,63,0.5)] flex items-center justify-center gap-3">
            <span>{cartLines.length} item{cartLines.length === 1 ? "" : "s"}</span>
            <span aria-hidden="true">·</span>
            <span>Checkout {money(total)}</span>
          </button>
        </div>
      )}

      {checkoutBooking && (
        <CheckoutModal
          booking={checkoutBooking}
          services={services}
          // Refreshes Today's Visits + the selected client's invoice either
          // way (cancel or confirm) — closing without confirming never
          // stamps anything, so a refresh after a cancel just shows the
          // dog exactly where it already was (still On-Site). No longer
          // force-clears the selected client: "Refresh the selected
          // client"/"invoice information" implies staying on them, e.g. to
          // take payment on their tab right after.
          onClose={() => {
            setCheckoutBooking(null);
            loadRoster();
            if (selectedClient) refreshClientInvoice(selectedClient.id);
          }}
        />
      )}
      {variantPickerItem && (() => {
        const pickerGroups = groupVariantsByColor(variantPickerItem.variants);
        const pickerColorGrouped = pickerGroups.length > 1;
        const pickerSizeList = pickerColorGrouped
          ? (pickerGroups.find((g) => g.color === variantPickerColor)?.variants || [])
          : variantPickerItem.variants;
        return (
          <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 p-4" data-testid="pos-variant-picker"
               onClick={() => setVariantPickerItem(null)}>
            <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-4 w-full max-w-sm" onClick={(e) => e.stopPropagation()}>
              <p className="text-shText font-black text-sm mb-3">
                {variantPickerItem.name} — choose {pickerColorGrouped && !variantPickerColor ? "a color" : "an option"}
              </p>
              {pickerColorGrouped && (
                <div className="flex flex-wrap gap-2 mb-3" data-testid="pos-variant-color-picker">
                  {pickerGroups.map((g) => {
                    const colorOutOfStock = g.variants.every((v) => !v.in_stock);
                    const selectedColorBtn = g.color === variantPickerColor;
                    return (
                      <button key={g.color} type="button" disabled={colorOutOfStock}
                              onClick={() => setVariantPickerColor(selectedColorBtn ? null : g.color)}
                              data-testid={`pos-variant-color-${g.color}`}
                              className={`px-3 py-2 rounded-lg text-[12px] font-bold border transition
                                         ${selectedColorBtn ? "bg-shPrimary text-bgHeader border-shPrimary"
                                           : colorOutOfStock ? "border-shBorder text-shTextMuted/50 cursor-not-allowed line-through"
                                           : "border-shBorder text-shText hover:border-shPrimary/60"}`}>
                        {g.color}
                      </button>
                    );
                  })}
                </div>
              )}
              {(!pickerColorGrouped || variantPickerColor) && (
                <div className="space-y-2">
                  {pickerSizeList.map((v) => (
                    <button key={v.id} onClick={() => requestAdd(variantPickerItem, v)} disabled={!v.in_stock}
                            data-testid={`pos-variant-${v.id}`}
                            className="w-full flex items-center justify-between bg-black/10 border border-shBorder hover:border-shPrimary/50 rounded-xl p-3 text-left disabled:opacity-40">
                      <span className="text-shText font-bold text-sm">{pickerColorGrouped ? v.size : v.name}</span>
                      <span className="text-right">
                        <span className="block text-shPrimary font-black text-sm">{money(v.price)}</span>
                        <span className={`block text-[10px] font-black uppercase tracking-widest ${v.in_stock ? "text-shTextMuted" : "text-shDanger"}`}>
                          {v.in_stock ? `${v.stock_on_hand} in stock` : "Out of Stock"}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
              <button onClick={() => setVariantPickerItem(null)} data-testid="pos-variant-picker-cancel"
                      className="w-full text-shTextMuted text-[12px] font-black uppercase tracking-widest mt-3 py-2">
                Cancel
              </button>
            </div>
          </div>
        );
      })()}
      {personalizationItem && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 p-4" data-testid="pos-personalization-form"
             onClick={() => setPersonalizationItem(null)}>
          <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-4 w-full max-w-sm" onClick={(e) => e.stopPropagation()}>
            <p className="text-shText font-black text-sm mb-1">{personalizationItem.item.name}{personalizationItem.variant ? ` — ${personalizationItem.variant.name}` : ""}</p>
            <p className="text-shTextMuted text-[12px] mb-3">This item is personalized — enter exactly what should be printed.</p>
            <div className="space-y-2.5">
              {personalizationItem.item.personalization_fields.map((field) => (
                <div key={field}>
                  <label className="text-[10px] text-shTextMuted uppercase tracking-widest font-black">{field}</label>
                  <input value={personalizationValues[field] || ""}
                         onChange={(e) => setPersonalizationValues((v) => ({ ...v, [field]: e.target.value }))}
                         data-testid={`pos-personalization-${field}`}
                         className="w-full bg-black/10 border border-shBorder rounded p-2 text-shText text-sm" />
                </div>
              ))}
            </div>
            <div className="flex gap-2 mt-4">
              <button onClick={() => setPersonalizationItem(null)} data-testid="pos-personalization-cancel"
                      className="flex-1 text-shTextMuted text-[12px] font-black uppercase tracking-widest py-2.5 border border-shBorder rounded-xl">
                Cancel
              </button>
              <button onClick={submitPersonalization} data-testid="pos-personalization-add"
                      className="flex-1 bg-shPrimary text-bgHeader rounded-xl py-2.5 text-[12px] font-black uppercase tracking-widest">
                Add to Cart
              </button>
            </div>
          </div>
        </div>
      )}
      {printifyModalOpen && (
        <PrintifyFulfillmentModal
          onClose={() => setPrintifyModalOpen(false)}
          onConfirm={confirmPrintifyFulfillment}
          initial={printifyFulfillment}
        />
      )}
      {printifyStockDecision && (
        <PrintifyStockDecisionModal
          lines={printifyStockDecision}
          onClose={() => setPrintifyStockDecision(null)}
          onConfirm={confirmPrintifyStockDecision}
        />
      )}
      {sellPhotosOpen && (
        <SellPhotosModal places={photoPlaces} can={can} onRetry={loadPhotoPlaces} onClose={() => setSellPhotosOpen(false)} />
      )}
      {walkInOpen && (
        <WalkInModal
          onClose={() => setWalkInOpen(false)}
          onCreated={({ client, dog }) => {
            setWalkInOpen(false);
            setWalkInBooking({ clientId: client.id, dogId: dog.id });
          }}
        />
      )}
      {guestRow && (
        <GuestDogModal
          clientId={guestRow.client_id}
          clientName={guestRow.client_name}
          onClose={() => setGuestRow(null)}
          onCreated={(dog) => addGuestToVisit(guestRow, dog)}
        />
      )}
      {walkInBooking && (
        <AdminBookingModal
          defaultCheckIn={true}
          presetClientId={walkInBooking.clientId}
          presetDogId={walkInBooking.dogId}
          presetServiceType="grooming"
          onClose={() => setWalkInBooking(null)}
          onCreated={() => { setWalkInBooking(null); loadRoster(); }}
        />
      )}
      {quickCheckinOpen && (
        <AdminBookingModal
          defaultCheckIn={true}
          onClose={() => setQuickCheckinOpen(false)}
          onCreated={() => { setQuickCheckinOpen(false); loadRoster(); }}
        />
      )}
      {bookServiceOpen && (
        <AdminBookingModal
          defaultCheckIn={false}
          onClose={() => setBookServiceOpen(false)}
          onCreated={() => { setBookServiceOpen(false); loadRoster(); }}
        />
      )}
      {showTakePayment && selectedClient && (
        <TakePaymentModal
          presetClientId={selectedClient.id}
          onClose={() => setShowTakePayment(false)}
          onSuccess={() => { setShowTakePayment(false); clearClient(); }}
        />
      )}
      {refundingPayment && (
        <StripeRefundModal
          payment={refundingPayment}
          onClose={() => setRefundingPayment(null)}
          onDone={loadOnlinePayments}
        />
      )}

      {refundingShopPayment && (
        <ShopRefundModal
          payment={refundingShopPayment}
          onClose={() => setRefundingShopPayment(null)}
          onDone={() => { loadOnlinePayments(); loadOnlineOrders(); }}
        />
      )}
    </div>
  );
}
