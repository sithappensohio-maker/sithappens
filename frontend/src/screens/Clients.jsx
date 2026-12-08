import { useCallback, useEffect, useState, useMemo, useRef } from "react";
import { useOnceKeys } from "../lib/onceKey";
import { createPortal } from "react-dom";
import { api, formatErr } from "../lib/api";
import { useFeature } from "../lib/theme";
import { emitRegisterChanged } from "../lib/registerBus";
import { useConfirm } from "../lib/useConfirm";
import { useAuth } from "../lib/auth";
import { toast } from "sonner";
import { compressImage } from "../lib/imageCompress";
import { dogAgeMonths } from "../lib/dogAge";
import { scrollToCardAndFlash } from "../lib/scrollToCard";
import ClientPortalPreview from "../components/ClientPortalPreview";
import TrophyWall, { ManualAwardPicker } from "../components/TrophyWall";
import Avatar from "../components/Avatar";
import { startImpersonation } from "../lib/impersonation";
import ClientFilesModal from "../components/ClientFilesModal";
import LegacyPricingModal from "../components/LegacyPricingModal";
import PackLotsModal from "../components/PackLotsModal";
import AdminClientPaymentPlans from "../components/AdminClientPaymentPlans";
// Stable reference (never a fresh [] each render) — clients with zero plans
// must still pass a DEFINED value here so AdminClientPaymentPlans treats
// them as "parent bulk-loaded, nothing to fetch" rather than "no plans prop
// given, fetch it yourself" (see AdminClientPaymentPlans's own !== undefined
// guard). Passing `plansByClient[c.id] || []` here would recreate a new
// array identity every render (the exact re-render loop Sprint 110di-52
// fixed); this constant keeps one stable identity instead.
const EMPTY_PLANS = [];
import PageHero from "../components/PageHero";
import IntakeFormsSection from "../components/IntakeFormsSection";
import CommunicationLog from "../components/CommunicationLog";
import TakePaymentModal from "../components/TakePaymentModal";
import ReviewRequestButton from "../components/ReviewRequestButton";
import LazyMount from "../components/LazyMount";
import SendClientEmailModal from "../components/SendClientEmailModal";
import { addRecent } from "../lib/recentlyOpened";
import ClientHub from "../components/ClientHub";
import { ArchivedClientsList, useArchiveAction } from "../components/ArchivedFamilies";

const empty = { name:"", address:"", phone:"", email:"", emerg:"", credits:0, photo:"", photo_gallery_url:"", photo_gallery_pin:"", photo_gallery_has_new:false };
const fmtCredits = (n) => {
  const val = Math.round((Number(n) || 0) * 10) / 10;
  return Number.isInteger(val) ? String(val) : val.toFixed(1);
};
const emptyDog = { name:"", breed:"", age_y:0, age_m:0, birthday:"", sex:"Male", fixed:"No", rabies:"", bordetella:"", dhpp:"", notes:"", rabies_photo:"", bordetella_photo:"", dhpp_photo:"" };

export default function Clients({ focusId = null, focusMode = "scroll", onConsumed = () => {}, onJumpToDog = () => {}, openCreateOnMount = false, onCreateConsumed = () => {}, userId = null, hubTarget = null, can = () => false, onAddDog = () => {}, onBookForClient = () => {}, canEditClients = undefined }) {
  const confirm = useConfirm();
  // Adding, editing and archiving a family needs clients_edit (audit #94). A screen that knows its rights passes canEditClients.
  const canEdit = canEditClients !== undefined ? canEditClients : can("clients_edit");
  // Staff can finish a new client, but certificate photos they attach wait
  // for the owner's approval and a typed portal password stays the owner's
  // (audit #49). No auth provider (tests, previews) = not the owner.
  const owner = !!useAuth()?.isOwner?.();
  const [clients, setClients] = useState([]);
  const [clientSearch, setClientSearch] = useState("");
  const [clientQuery, setClientQuery] = useState("");
  const [clientPage, setClientPage] = useState(1);
  const [clientMeta, setClientMeta] = useState({ total: 0, total_clients: 0, page: 1, pages: 1, page_size: 48 });
  const [clientsLoading, setClientsLoading] = useState(true);
  const [showArchived, setShowArchived] = useState(false);   // audit #36
  const [expandedIds, setExpandedIds] = useState(() => new Set()); // cards start collapsed to name + credits (owner request)
  const toggleExpanded = (id) => setExpandedIds(prev => {
    const next = new Set(prev);
    next.has(id) ? next.delete(id) : next.add(id);
    return next;
  });
  const archiveAction = useArchiveAction();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [emailClient, setEmailClient] = useState(null);  // Sprint 110dh-2 — single-client email modal
  const [form, setForm] = useState(empty);
  // Quick-add dog inside the "New Client" modal so the admin doesn't have to
  // bounce over to the Dogs screen for every new sign-up. Only relevant when
  // creating a brand-new client.
  const [addDog, setAddDog] = useState(true);
  const [dog, setDog] = useState(emptyDog);
  const [portalOpen, setPortalOpen] = useState(null); // client id
  const [portalForm, setPortalForm] = useState({ email:"", password:"" });
  const [sellOpen, setSellOpen] = useState(null); // client object
  const [sellProgramOpen, setSellProgramOpen] = useState(null); // client object — Sprint 110bw
  const [takePaymentOpen, setTakePaymentOpen] = useState(null); // client object — Sprint 110di-61
  const [adjustOpen, setAdjustOpen] = useState(null); // client object
  const [receiptsOpen, setReceiptsOpen] = useState(null); // client object — shows list of past receipts
  const [filesOpen, setFilesOpen] = useState(null); // client object — shows files/homework manager
  const [legacyOpen, setLegacyOpen] = useState(null); // client object — shows the grandfathered-price overrides
  const [lotsOpen, setLotsOpen] = useState(null); // Sprint 110da — credit-lot viewer w/ legacy vs paid-at-sale badges
  const [packs, setPacks] = useState([]);
  const [err, setErr] = useState("");
  const [receipt, setReceipt] = useState(null); // populated after a sale to show the printable receipt
  const [previewId, setPreviewId] = useState(null); // client id whose portal we're previewing
  const [trophyMap, setTrophyMap] = useState({});  // client_id -> awarded[]
  const [visitMap, setVisitMap] = useState({});    // client_id -> {visits, held, next} (award engine's own count)
  const [awardPicker, setAwardPicker] = useState(null);  // client object
  const [plansByClient, setPlansByClient] = useState({});  // client_id -> plans[]
  const [revenueMap, setRevenueMap] = useState({});  // client_id -> {bookings, retail, total} lifetime (finance_reports only)

  // Phase 6 — debounce server-side client directory search. The old Clients
  // screen downloaded and decorated up to 1,000 families before rendering
  // the first card; this workspace now asks for only the visible page.
  useEffect(() => {
    const timer = setTimeout(() => {
      setClientQuery(clientSearch.trim());
      setClientPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [clientSearch]);

  const loadVisits = useCallback(async (clientList) => {
    try {
      const ids = clientList.map((c) => c.id).filter(Boolean);
      if (!ids.length) { setVisitMap({}); return; }
      const { data } = await api.get("/admin/client-visit-counts", { params: { client_ids: ids.join(",") } });
      setVisitMap(data || {});
    } catch (e) { console.warn("Clients visit count load failed:", e); }
  }, []);

  const loadTrophies = useCallback(async (clientList) => {
    try {
      const ids = clientList.map((c) => c.id).filter(Boolean);
      if (!ids.length) { setTrophyMap({}); return; }
      const { data } = await api.get("/admin/client-trophies-summary", { params: { client_ids: ids.join(",") } });
      const map = {};
      clientList.forEach(c => { map[c.id] = data?.[c.id] || []; });
      setTrophyMap(map);
    } catch (e) { console.warn("Clients trophy load failed:", e); }
  }, []);

  // Lifetime revenue per client, for the collapsed card view. Staff without
  // finance_reports get a 403 here (same as the Money tab) — caught quietly
  // so the stat just doesn't render for them, not an error toast.
  const loadRevenue = useCallback(async (clientList) => {
    try {
      const ids = clientList.map((c) => c.id).filter(Boolean);
      if (!ids.length) { setRevenueMap({}); return; }
      const { data } = await api.get("/admin/client-revenue-totals", { params: { client_ids: ids.join(",") } });
      setRevenueMap(data || {});
    } catch (e) { setRevenueMap({}); }
  }, []);

  // Credit-pack definitions are reference data; paging through the directory
  // must not reload them on every page/search change.
  useEffect(() => {
    api.get("/credit-packs", { params: { register_only: true } })
      .then(({ data }) => setPacks(data || []))
      .catch(() => setPacks([]));
  }, []);

  const load = useCallback(async () => {
    setClientsLoading(true);
    try {
      const c = await api.get("/clients/page", { params: { q: clientQuery, page: clientPage, page_size: 48 } });
      const rows = c.data?.items || [];
      const ids = rows.map((client) => client.id).filter(Boolean);
      const pp = ids.length
        ? await api.get("/admin/payment-plans", { params: { client_ids: ids.join(",") } }).catch(()=>({data:[]}))
        : { data: [] };
      setClients(rows);
      setClientMeta({
        total: Number(c.data?.total) || 0,
        page: Number(c.data?.page) || 1,
        pages: Number(c.data?.pages) || 1,
        page_size: Number(c.data?.page_size) || 48,
      });
      const byClient = {};
      (pp.data || []).forEach(plan => {
        const cid = plan.client_id;
        if (!cid) return;
        (byClient[cid] = byClient[cid] || []).push(plan);
      });
      setPlansByClient(byClient);
      await loadTrophies(rows);
      loadVisits(rows);
      loadRevenue(rows);
    } finally {
      setClientsLoading(false);
    }
  }, [clientQuery, clientPage, loadTrophies, loadVisits, loadRevenue]);
  useEffect(() => { load(); }, [load]);

  const openNewClient = () => {
    setEditing(null); setForm(empty); setDog(emptyDog); setAddDog(true); setOpen(true); setErr("");
  };
  // Phase 4 — global "+ New" menu. Reuses this exact same modal (no second
  // form) — the menu just navigates here and asks it to open once.
  useEffect(() => {
    if (openCreateOnMount) { openNewClient(); onCreateConsumed(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The record exactly as the edit form opened with it. Sent with the save so
  // the server writes only what the operator changed: a form opened from an
  // older list can't undo credits a checkout used, a tab, or a note added
  // meanwhile (audit #3).
  const editBaseRef = useRef(null);
  // One id per opened form, so a double-click or a retried save can't apply
  // the same credit change twice.
  const editIdRef = useRef("");
  const savingRef = useRef(false);
  const openEditClient = useCallback((c) => {
    const initial = {...empty, ...c};
    editBaseRef.current = initial;
    editIdRef.current = `${c.id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    setEditing(c); setForm(initial); setAddDog(false); setOpen(true); setErr("");
    addRecent(userId, { kind: "client", id: c.id, title: c.name, subtitle: c.email || c.phone || "" });
  }, [userId]);

  // Section 3 — Client Record Hub. A tabbed reorganization of this exact
  // card's data, opened via the client's name or a search/recent-item hit.
  const [hubOpen, setHubOpen] = useState(null); // client object
  const [hubInitialTab, setHubInitialTab] = useState("overview");
  const [hubFocusId, setHubFocusId] = useState(null);
  // Phase 2 routes keep the record id in the URL after it is opened. Track
  // what this mounted screen already handled so data refreshes do not reopen
  // the same hub/modal repeatedly just because the URL remains durable.
  const handledHubRouteRef = useRef("");
  const handledClientFocusRef = useRef("");
  const routeOpenedHubRef = useRef(false);
  const routeOpenedFocusHubRef = useRef(false);
  const routeOpenedEditRef = useRef(false);
  const openHub = (c, initialTab = "overview", focusRecordId = null) => {
    setHubOpen(c); setHubInitialTab(initialTab); setHubFocusId(focusRecordId);
    addRecent(userId, { kind: "client", id: c.id, title: c.name, subtitle: c.email || c.phone || "" });
  };

  const resolveClientForRoute = useCallback(async (clientId) => {
    const visible = clients.find((c) => c.id === clientId);
    if (visible) return visible;
    try {
      const [clientRes, dogRes] = await Promise.all([
        api.get(`/clients/${clientId}`),
        api.get("/dogs", { params: { owner_id: clientId, limit: 100 } }).catch(() => ({ data: [] })),
      ]);
      const row = clientRes.data;
      if (!row?.id) return null;
      return {
        ...row,
        dogs: (dogRes.data || []).map((dog) => ({ id: dog.id, name: dog.name, breed: dog.breed || "" })),
      };
    } catch { return null; }
  }, [clients]);

  // Search/deep-link targets may point to a family that is not on the current
  // 48-row page. Resolve that one record directly instead of forcing the full
  // directory back into memory merely to support durable Phase 2 URLs.
  useEffect(() => {
    if (!hubTarget?.clientId) return undefined;
    const routeKey = `${hubTarget.kind || ""}:${hubTarget.clientId || ""}:${hubTarget.id || ""}`;
    if (handledHubRouteRef.current === routeKey) return undefined;
    let cancelled = false;
    (async () => {
      const c = await resolveClientForRoute(hubTarget.clientId);
      if (!c || cancelled) return;
      const tabForKind = hubTarget.kind === "invoice" ? "money" : hubTarget.kind === "messages" ? "messages" : "bookings";
      handledHubRouteRef.current = routeKey;
      routeOpenedHubRef.current = true;
      openHub(c, tabForKind, hubTarget.id);
      onConsumed();
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hubTarget, clients]);

  useEffect(() => {
    if (!focusId) return undefined;
    const routeKey = `${focusId}:${focusMode}`;
    if (handledClientFocusRef.current === routeKey) return undefined;
    let cancelled = false;
    (async () => {
      const c = await resolveClientForRoute(focusId);
      if (!c || cancelled) return;
      handledClientFocusRef.current = routeKey;
      if (focusMode === "open") {
        routeOpenedEditRef.current = true;
        openEditClient(c);
        onConsumed();
        return;
      }
      if (!showArchived && clients.some(x => x.id === focusId)) {
        scrollToCardAndFlash(`client-card-${focusId}`).then(onConsumed);
      } else {
        // A paginated directory cannot scroll to a card that is not mounted
        // (nor to the live grid hidden behind Show archived); opening the
        // routed record is the least surprising equivalent.
        routeOpenedFocusHubRef.current = true;
        openHub(c);
        onConsumed();
      }
    })();
    return () => { cancelled = true; };
  }, [focusId, focusMode, clients, onConsumed, openEditClient, showArchived]);


  // Browser Back from a record URL to /admin/clients should also return the
  // screen to list state. Only close UI that was opened by routing; manually
  // opened client dialogs/hubs are left alone.
  useEffect(() => {
    if (!hubTarget) {
      handledHubRouteRef.current = "";
      if (routeOpenedHubRef.current) {
        routeOpenedHubRef.current = false;
        setHubOpen(null);
        setHubFocusId(null);
      }
    }
  }, [hubTarget]);

  useEffect(() => {
    if (!focusId) {
      handledClientFocusRef.current = "";
      if (routeOpenedEditRef.current) {
        routeOpenedEditRef.current = false;
        setOpen(false);
        setEditing(null);
      }
      if (routeOpenedFocusHubRef.current) {
        routeOpenedFocusHubRef.current = false;
        setHubOpen(null);
        setHubFocusId(null);
      }
    }
  }, [focusId]);

  const submitClient = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setErr("");
    try {
      if (editing) {
        await api.put(`/clients/${editing.id}`, { ...form, base: editBaseRef.current || editing, edit_id: editIdRef.current });
        setOpen(false); load();
      } else {
        const { data } = await api.post("/clients", form);

        // Quick-add dog: if the admin filled in a dog name, create the dog
        // record using the new client's id. We swallow this error inline so the
        // client still gets saved even if (say) a vaccine date is malformed —
        // the dog can always be added from the Dogs screen.
        let dogWarning = "";
        let certNote = "";
        if (addDog && dog.name?.trim()) {
          try {
            // Birthday wins — derive age_y/age_m from it for consistency.
            let ageY = parseInt(dog.age_y) || 0;
            let ageM = parseInt(dog.age_m) || 0;
            if (dog.birthday) {
              const months = dogAgeMonths({ birthday: dog.birthday });
              ageY = Math.floor(months / 12);
              ageM = months % 12;
            }
            const dogResp = await api.post("/dogs", {
              owner_id: data.id,
              name: dog.name.trim(),
              breed: dog.breed || "",
              age_y: ageY,
              age_m: ageM,
              birthday: dog.birthday || "",
              sex: dog.sex || "Male",
              fixed: dog.fixed || "No",
              // A date that comes with a certificate photo counts once the
              // photo is approved — staff photos wait for the owner (audit #49).
              vaccines: Object.fromEntries(["rabies", "bordetella", "dhpp"].map((v) => [
                v, !owner && dog[`${v}_photo`] && dog[v] ? "" : (dog[v] || ""),
              ])),
              notes: dog.notes || "",
            });
            // Attach any cert photos the admin pasted/uploaded in the modal.
            // Each cert is its own POST so a single failure doesn't break the
            // whole new-client flow — but a failure still needs to reach the
            // admin, otherwise the dog saves as if the photo attached fine.
            const dogId = dogResp.data?.id;
            const failedCerts = [];
            const pendingCerts = [];
            if (dogId) {
              for (const v of ["rabies", "bordetella", "dhpp"]) {
                const photo = dog[`${v}_photo`];
                const expires_on = dog[v];
                if (photo && expires_on) {
                  try {
                    const { data: certRes } = await api.post(`/dogs/${dogId}/vaccine-cert`, { vaccine: v, expires_on, photo });
                    if (certRes?.status === "pending_review") pendingCerts.push(v);
                  } catch (e) {
                    failedCerts.push(`${v} (${formatErr(e.response?.data?.detail) || "upload failed"})`);
                  }
                }
              }
            }
            if (failedCerts.length) {
              dogWarning = `${dog.name.trim()} added, but the cert photo didn't attach for: ${failedCerts.join(", ")}.`
                + (owner ? " Attach it again from the client's card." : " That date wasn't saved either — the client can upload the certificate from their portal.");
            }
            if (pendingCerts.length) certNote = ` · ${pendingCerts.join(", ")} certificate sent to the owner for approval`;
          } catch (e) {
            dogWarning = formatErr(e.response?.data?.detail) || "Dog couldn't be added — add it from the Dogs screen.";
          }
        }

        setOpen(false);
        // If the new client has an email, auto-send a claim-your-account email.
        if (form.email) {
          try {
            await api.post(`/clients/${data.id}/send-claim-email`);
            const msg = dogWarning
              ? `Client + claim email sent. ${dogWarning}${certNote}`
              : `Claim email sent to ${form.email}` + (addDog && dog.name?.trim() ? ` · ${dog.name.trim()} added` : "") + certNote;
            setClaimToast({ clientId: data.id, msg, tone: dogWarning ? "warn" : "ok" });
            setTimeout(() => setClaimToast(t => t && t.clientId === data.id ? null : t), 5000);
          } catch (e) {
            // Don't block client creation if email fails — surface a warning instead.
            setClaimToast({ clientId: data.id, msg: "Client saved, but the claim email couldn't be sent. Use the button to retry.", tone: "warn" });
          }
        } else if (dogWarning) {
          setClaimToast({ clientId: data.id, msg: dogWarning + certNote, tone: "warn" });
          setTimeout(() => setClaimToast(t => t && t.clientId === data.id ? null : t), 5000);
        } else if (addDog && dog.name?.trim()) {
          setClaimToast({ clientId: data.id, msg: `${dog.name.trim()} added${certNote}`, tone: "ok" });
          setTimeout(() => setClaimToast(t => t && t.clientId === data.id ? null : t), 4000);
        }
        load();
      }
    } catch (e) { setErr(formatErr(e.response?.data?.detail)); }
    finally { savingRef.current = false; }
  };

  const remove = async (id) => {
    const name = clients.find((c) => c.id === id)?.name || "This family";
    if (!(await confirm({ title: "Archive this client?", body: "This hides the client and their dogs from normal screens, turns off their portal login and pauses their weekly schedules. Credits, bookings, notes, and history stay safe for records/taxes, and you can restore the family any time from Show archived.\n\nA family with a dog checked in or visits still booked can't be archived until those are checked out or cancelled.", confirmText: "Archive client", tone: "danger" }))) return;
    await archiveAction.attempt({
      title: `${name} isn't archived yet`,
      run: () => api.delete(`/clients/${id}`),
      done: () => { toast.success(`${name} archived`); load(); },
    });
  };

  const openPortal = (c) => {
    setPortalOpen(c.id);
    setPortalForm({ email: c.portal_email || c.email || "", password: "" });
    setErr("");
  };

  const savePortal = async () => {
    setErr("");
    try {
      await api.post(`/clients/${portalOpen}/portal-account`, portalForm);
      setPortalOpen(null); load();
    } catch (e) { setErr(formatErr(e.response?.data?.detail)); }
  };

  const [claimToast, setClaimToast] = useState(null); // { clientId, msg, tone }
  const sendClaimEmail = async (c) => {
    const isReset = !!c.portal_email;
    const verb = isReset ? "reset" : "claim";
    if (!c.email) {
      setClaimToast({ clientId: c.id, msg: "Add an email to this client first.", tone: "warn" });
      return;
    }
    if (!(await confirm({
      title: isReset ? "Send password reset email?" : "Send claim account email?",
      body: `We'll email ${c.email} a one-time ${verb} link (valid for 7 days). They'll set their own password and be signed in automatically.`,
      confirmText: isReset ? "Send reset email" : "Send claim email",
      tone: "info",
    }))) return;
    try {
      await api.post(`/clients/${c.id}/send-claim-email`);
      setClaimToast({ clientId: c.id, msg: `Email sent to ${c.email}`, tone: "ok" });
      setTimeout(() => setClaimToast(t => t && t.clientId === c.id ? null : t), 4000);
    } catch (e) {
      setClaimToast({ clientId: c.id, msg: formatErr(e.response?.data?.detail) || "Failed to send email.", tone: "warn" });
    }
  };

  return (
    <div className="space-y-6 animate-slide-in" data-testid="clients-screen">
      <PageHero
        eyebrow={{ icon: "fa-users", text: `${clientMeta.total_clients ?? clientMeta.total} families on file`, color: "text-shSecondary" }}
        title="Client Hub."
        highlight="Where humans live."
        subtitle="Profiles, dogs, credits, and waivers — all in one place."
        right={(
          canEdit && <button onClick={openNewClient} data-testid="add-client-button"
                  className="bg-shPrimary text-bgHeader px-5 py-2.5 rounded-lg text-[13px] font-black shadow-lg hover:brightness-105 transition">
            <i className="fas fa-plus mr-2"/>Add Client
          </button>
        )}
        testid="clients-hero"
      />

      <div className="sh-card p-4 sm:p-5 flex flex-col sm:flex-row gap-3 sm:items-center sm:justify-between" data-testid="client-directory-controls">
        <label className="relative block flex-1 max-w-2xl">
          <i className="fas fa-search absolute left-3 top-1/2 -translate-y-1/2 text-shTextMuted" />
          <input
            value={clientSearch}
            onChange={(e)=>setClientSearch(e.target.value)}
            placeholder="Search clients by name, email, or phone…"
            data-testid="client-directory-search"
            className="w-full bg-bgHeader border border-shBorder rounded-lg pl-10 pr-10 py-3 text-[15px] text-shText placeholder:text-shTextMuted focus:outline-none focus:border-shSecondary"
          />
          {clientSearch && (
            <button type="button" onClick={()=>setClientSearch("")} title="Clear search"
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-shTextMuted hover:text-shText">
              <i className="fas fa-times" />
            </button>
          )}
        </label>
        <div className="flex items-center gap-3">
          <button type="button" onClick={() => setShowArchived((v) => !v)} data-testid="client-show-archived" aria-pressed={showArchived}
                  className={`min-h-[40px] px-3 rounded-lg border text-[12px] font-black uppercase tracking-widest whitespace-nowrap ${showArchived ? "border-shSecondary text-shSecondary bg-shSecondary/10" : "border-shBorder text-shTextMuted hover:text-shText"}`}>
            <i className="fas fa-box-archive mr-2" />{showArchived ? "Showing archived" : "Show archived"}
          </button>
          {!showArchived && (
            <div className="text-[12px] font-black uppercase tracking-widest text-shTextMuted whitespace-nowrap">
              {clientsLoading ? "Loading…" : clientQuery ? `${clientMeta.total} match${clientMeta.total === 1 ? "" : "es"}` : `Page ${clientMeta.page} of ${clientMeta.pages}`}
            </div>
          )}
        </div>
      </div>

      {showArchived && <ArchivedClientsList query={clientQuery} onRestored={() => load()} />}
      {archiveAction.view}

      <div className={`grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6 ${showArchived ? "hidden" : ""}`} data-testid="client-grid">
        {!clientsLoading && clients.length === 0 && <div className="col-span-full text-center text-shTextMuted text-xs font-black uppercase py-16">{clientQuery ? "No clients match that search." : "No clients yet — add your first."}</div>}
        {clients.map(c => { const isOpen = expandedIds.has(c.id); return (
          <div key={c.id} className="sh-entity-card p-5 sm:p-6 group relative" data-testid={`client-card-${c.id}`}>
            <div className="absolute top-3 right-3 flex gap-1 opacity-100 md:opacity-0 md:group-hover:opacity-100 transition">
              {c.email && (
                <button onClick={()=>setEmailClient(c)} className="text-shTextMuted hover:text-shPrimary p-2 -m-1"
                        title="Email this client"
                        data-testid={`email-client-${c.id}`}><i className="fas fa-paper-plane" /></button>
              )}
              {canEdit && <button onClick={()=>openEditClient(c)} className="text-shTextMuted hover:text-shText p-2 -m-1" data-testid={`edit-client-${c.id}`}><i className="fas fa-edit" /></button>}
              {canEdit && <button onClick={()=>remove(c.id)} className="text-shTextMuted hover:text-red-400 p-2 -m-1" title="Archive this client" data-testid={`archive-client-${c.id}`}><i className="fas fa-trash" /></button>}
            </div>
            <div className="flex items-center gap-3 pr-16">
              <Avatar src={c.photo} icon="fa-user" size="md" ring="border-shSecondary/40" alt={c.name} testid={`client-avatar-${c.id}`}/>
              <div className="min-w-0 flex-1">
                <button onClick={()=>openHub(c)} data-testid={`open-client-hub-${c.id}`}
                        className="text-left hover:text-shPrimary transition">
                  <h4 className="sh-entity-name min-w-0 truncate">{c.name}</h4>
                </button>
                <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                  {c.client_status && c.client_status !== "active" && (
                    <ClientStatusPill status={c.client_status} clientId={c.id} onChange={load} owner={owner}/>
                  )}
                  {c.setup_badge && c.setup_overall !== "complete" && (
                    <span
                      data-testid={`client-setup-badge-${c.id}`}
                      className={`text-[10px] font-black uppercase tracking-widest px-1.5 py-0.5 rounded border ${
                        c.setup_overall === "pending_review"
                          ? "bg-shSecondary/15 text-shSecondary border-shSecondary/40"
                          : "bg-shAccent/15 text-shAccent border-shAccent/40"
                      }`}
                      title="First-time client setup completion"
                    >
                      <i className={`fas ${c.setup_overall === "pending_review" ? "fa-hourglass-half" : "fa-clipboard-list"} mr-1`}/>{c.setup_badge}
                    </span>
                  )}
                  {c.setup_badge && c.setup_overall === "complete" && (
                    <span data-testid={`client-setup-badge-${c.id}`}
                          className="text-[10px] font-black uppercase tracking-widest px-1.5 py-0.5 rounded border bg-shPrimary/15 text-shPrimary border-shPrimary/40"
                          title="First-time client setup completion">
                      <i className="fas fa-circle-check mr-1"/>Ready to Book
                    </span>
                  )}
                  {/* Sprint 110di-56 — Outstanding-balance flag. Big and
                      bright so the operator notices BEFORE booking another
                      visit. Positive = owes, negative = pre-paid credit. */}
                  {Math.abs(Number(c.account_balance || 0)) > 0.005 && (
                    <span
                      data-testid={`client-balance-flag-${c.id}`}
                      title={Number(c.account_balance) > 0
                        ? `This client owes $${Number(c.account_balance).toFixed(2)}`
                        : `Pre-paid credit on file: $${Math.abs(Number(c.account_balance)).toFixed(2)}`}
                      className={`text-[11px] font-black uppercase tracking-widest px-2 py-0.5 rounded border ${
                        Number(c.account_balance) > 0
                          ? "bg-shAccent/20 text-shAccent border-shAccent/60 animate-pulse"
                          : "bg-shPrimary/15 text-shPrimary border-shPrimary/40"
                      }`}
                    >
                      <i className={`fas ${Number(c.account_balance) > 0 ? "fa-file-invoice-dollar" : "fa-piggy-bank"} mr-1`}/>
                      {Number(c.account_balance) > 0 ? "Owes" : "Credit"} ${Math.abs(Number(c.account_balance)).toFixed(2)}
                    </span>
                  )}
                </div>
              </div>
            </div>
            <button onClick={()=>toggleExpanded(c.id)} data-testid={`toggle-client-${c.id}`}
                    className="mt-3 w-full flex items-center gap-4 border-t border-shBorder pt-3 text-left">
              <div>
                <p className="text-[11px] uppercase font-black text-shTextMuted tracking-widest">Daycare</p>
                <p className="text-lg font-black text-shPrimary" data-testid={`daycare-credits-${c.id}`}>{fmtCredits(c.credits || 0)}</p>
              </div>
              <div>
                <p className="text-[11px] uppercase font-black text-shTextMuted tracking-widest">Training</p>
                <p className="text-lg font-black text-purple-400" data-testid={`training-credits-${c.id}`}>{fmtCredits(c.training_credits || 0)}</p>
              </div>
              <div>
                <p className="text-[11px] uppercase font-black text-shTextMuted tracking-widest">Boarding</p>
                <p className="text-lg font-black text-shAccent" data-testid={`boarding-credits-${c.id}`}>{fmtCredits(c.boarding_credits || 0)}</p>
              </div>
              {Number(c.photography_credits || 0) > 0 && (
                <div>
                  <p className="text-[11px] uppercase font-black text-shTextMuted tracking-widest">Photo sessions</p>
                  <p className="text-lg font-black text-amber-400" data-testid={`photography-credits-${c.id}`}>{fmtCredits(c.photography_credits || 0)}</p>
                </div>
              )}
              {revenueMap[c.id] && (
                <div>
                  <p className="text-[11px] uppercase font-black text-shTextMuted tracking-widest">Spent</p>
                  <p className="text-lg font-black text-white" data-testid={`lifetime-revenue-${c.id}`}>${Number(revenueMap[c.id].total || 0).toFixed(2)}</p>
                </div>
              )}
              <span className="ml-auto text-[12px] font-black uppercase tracking-widest text-shTextMuted flex items-center gap-1.5 shrink-0">
                {isOpen ? "Less" : "More"}<i className={`fas fa-chevron-${isOpen ? "up" : "down"}`} />
              </span>
            </button>
            {isOpen && <>
            <div className="mt-2 space-y-1 text-xs text-shTextMuted">
              {c.phone && <p><i className="fas fa-phone w-4 text-shSecondary" /> {c.phone}</p>}
              {c.email && <p><i className="fas fa-envelope w-4 text-shSecondary" /> {c.email}</p>}
              {c.address && <p><i className="fas fa-map-marker-alt w-4 text-shSecondary" /> {c.address}</p>}
            </div>
            <div className="mt-3 border-t border-shBorder pt-3" data-testid={`client-dogs-${c.id}`}>
              <p className="text-[13px] uppercase font-black text-shTextMuted tracking-widest flex items-center gap-2">
                <i className="fas fa-paw text-shPrimary" /> Dogs · {(c.dogs || []).length}
              </p>
              {(c.dogs || []).length === 0 ? (
                <p className="text-[14px] text-gray-600 italic mt-1">No dogs on file</p>
              ) : (
                <ul className="mt-1 text-[15px] text-shText space-y-0.5">
                  {c.dogs.map(d => (
                    <li key={d.id} data-testid={`client-dog-${d.id}`}>
                      <button onClick={()=>onJumpToDog(d.id)} data-testid={`jump-to-dog-${d.id}`}
                              className="flex items-baseline gap-2 text-left hover:text-shSecondary transition group">
                        <span className="font-black uppercase tracking-tight group-hover:underline">{d.name}</span>
                        {d.breed && <span className="text-shTextMuted text-[14px]">· {d.breed}</span>}
                        <i className="fas fa-arrow-right text-[12px] text-shSecondary opacity-0 group-hover:opacity-100 transition" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="mt-4 flex flex-wrap gap-x-4 gap-y-3 border-t border-shBorder pt-3">
              <div>
                <p className="text-[13px] uppercase font-black text-shTextMuted tracking-widest">Visits</p>
                <p className="text-xl font-black text-white" data-testid={`visit-count-${c.id}`}>{visitMap[c.id] ? visitMap[c.id].visits : "—"}</p>
                {visitMap[c.id] && (
                  <p className="text-[10px] font-black uppercase tracking-wide text-shTextMuted whitespace-nowrap" data-testid={`visit-tier-${c.id}`}
                     title={visitMap[c.id].next ? `${visitMap[c.id].next.remaining} more to ${visitMap[c.id].next.name}` : "Top visit award"}>
                    {visitMap[c.id].held
                      ? <><i className="fas fa-trophy text-shPrimary mr-1"/>{visitMap[c.id].held.name}</>
                      : visitMap[c.id].next ? `${visitMap[c.id].next.remaining} to ${visitMap[c.id].next.name}` : ""}
                  </p>
                )}
              </div>
              {/* Sprint 110di-51 — Running tab. Positive = client owes,
                  negative = pre-paid credit on file. Hidden when balance is
                  exactly zero (the common case for paid-in-full clients). */}
              {Math.abs(Number(c.account_balance || 0)) > 0.001 ? (
                <div>
                  <p className="text-[13px] uppercase font-black text-shTextMuted tracking-widest">Tab</p>
                  <p className={`text-xl font-black ${Number(c.account_balance) > 0 ? "text-shAccent" : "text-shPrimary"}`}
                     data-testid={`tab-balance-${c.id}`}>
                    {Number(c.account_balance) > 0 ? "" : "+"}
                    ${Math.abs(Number(c.account_balance || 0)).toFixed(2)}
                  </p>
                  <p className="text-[10px] uppercase tracking-widest font-black text-shTextMuted">
                    {Number(c.account_balance) > 0 ? "Owes you" : "Pre-paid"}
                  </p>
                </div>
              ) : null}
              <div className="text-right ml-auto">
                <p className="text-[13px] uppercase font-black text-shTextMuted tracking-widest">Portal</p>
                <p className="text-[14px] text-shSecondary font-black">{c.portal_email ? "Active" : "Not set"}</p>
                {c.portal_email && (
                  <p className={`text-[13px] font-black uppercase tracking-widest mt-1 ${lastLoginColor(c.last_login_at)}`}
                     title={c.last_login_at ? `Logged in ${c.login_count} time${c.login_count===1?"":"s"} · last ${c.last_login_at}` : "Hasn't logged in yet"}
                     data-testid={`last-login-${c.id}`}>
                    <i className="fas fa-clock mr-1"/>{lastLoginLabel(c.last_login_at)}
                  </p>
                )}
              </div>
            </div>
            <button onClick={async ()=>{
                      try { await startImpersonation(c.id); }
                      catch (e) {
                        const msg = formatErr(e.response?.data?.detail) || "Couldn't open portal as this client";
                        setClaimToast({ clientId: c.id, tone: "warn", msg });
                      }
                    }}
                    data-testid={`view-as-client-${c.id}`}
                    className="mt-4 w-full bg-yellow-500 text-bgHeader py-2 rounded text-[15px] font-black uppercase tracking-widest hover:bg-yellow-400 flex items-center justify-center gap-2 shadow-lg">
              <i className="fas fa-user-shield"/>View Portal as {c.name?.split(" ")[0] || "Client"}
            </button>
            <button onClick={()=>setPreviewId(c.id)} data-testid={`preview-portal-${c.id}`}
                    className="mt-2 w-full bg-shSecondary/10 text-shSecondary py-2 rounded text-[15px] font-black uppercase tracking-widest hover:bg-shSecondary/20 flex items-center justify-center gap-2">
              <i className="fas fa-eye"/>Quick portal snapshot
            </button>
            {claimToast && claimToast.clientId === c.id && (
              <div data-testid={`claim-toast-${c.id}`}
                   className={`mt-2 text-[14px] font-black uppercase tracking-widest rounded px-3 py-2 ${claimToast.tone === "ok" ? "bg-shPrimary/15 text-shPrimary" : "bg-yellow-500/15 text-yellow-300"}`}>
                <i className={`fas ${claimToast.tone === "ok" ? "fa-check" : "fa-exclamation-triangle"} mr-1`} />{claimToast.msg}
              </div>
            )}
            <ClientActionsMenu
              clientId={c.id}
              hasPortal={!!c.portal_email}
              onSendClaim={()=>sendClaimEmail(c)}
              onSetPassword={owner ? ()=>openPortal(c) : null}
              onSellPack={()=>setSellOpen(c)}
              onSellProgram={()=>setSellProgramOpen(c)}
              onTakePayment={()=>setTakePaymentOpen(c)}
              onAdjustCredits={()=>setAdjustOpen(c)}
              onReceipts={()=>setReceiptsOpen(c)}
              onFiles={()=>setFilesOpen(c)}
              onLegacy={()=>setLegacyOpen(c)}
              onPackLots={()=>setLotsOpen(c)}
            />
            {/* Sprint 110ch — Payment plans for big-ticket items */}
            <div className="mt-3 pt-3 border-t border-shBorder">
              <AdminClientPaymentPlans clientId={c.id} plans={plansByClient[c.id] || EMPTY_PLANS} />
            </div>
            <div className="mt-3 pt-3 border-t border-shBorder" data-testid={`client-trophy-section-${c.id}`}>
              <div className="flex items-center justify-between mb-2">
                <div className="text-[13px] font-black uppercase tracking-widest text-shTextMuted"><i className="fas fa-trophy mr-1"/>Trophies · {(trophyMap[c.id]||[]).length}</div>
                <button onClick={()=>setAwardPicker(c)} data-testid={`award-trophy-${c.id}`}
                        className="text-[13px] font-black uppercase tracking-widest text-shAccent hover:text-shAccent/80">+ Award</button>
              </div>
              {(trophyMap[c.id]||[]).length > 0 ? (
                <TrophyWall awards={trophyMap[c.id]} testIdPrefix={`client-trophies-${c.id}`}/>
              ) : (
                <p className="text-[13px] text-shTextMuted italic">No trophies yet.</p>
              )}
            </div>
            {/* Sprint 110di-25 — Viewport-gated to prevent N+1 fetch storm
                on the Clients screen with large client lists. */}
            <LazyMount testid={`client-extra-${c.id}`} minHeight="160px">
              <IntakeFormsSection clientId={c.id} />
              <CommunicationLog clientId={c.id} />
              <div className="mt-3 pt-3 border-t border-shBorder flex items-center justify-between">
                <span className="text-[13px] font-black uppercase tracking-widest text-shTextMuted">
                  <i className="fas fa-star mr-1"/>Reviews
                </span>
                <ReviewRequestButton clientId={c.id} clientName={c.name} compact={true}/>
              </div>
            </LazyMount>
            </>}
          </div>
        ); })}
      </div>

      {clientMeta.pages > 1 && !showArchived && (
        <div className="flex items-center justify-between gap-3 sh-card p-3" data-testid="client-pagination">
          <button type="button" disabled={clientMeta.page <= 1 || clientsLoading}
                  onClick={()=>setClientPage((p)=>Math.max(1, p - 1))}
                  className="px-4 py-2 rounded-lg border border-shBorder text-[12px] font-black uppercase tracking-widest disabled:opacity-30 hover:border-shSecondary">
            <i className="fas fa-chevron-left mr-2"/>Previous
          </button>
          <span className="text-[12px] font-black uppercase tracking-widest text-shTextMuted">
            {clientMeta.total_clients ?? clientMeta.total} families · {clientMeta.page} / {clientMeta.pages}
          </span>
          <button type="button" disabled={clientMeta.page >= clientMeta.pages || clientsLoading}
                  onClick={()=>setClientPage((p)=>Math.min(clientMeta.pages, p + 1))}
                  className="px-4 py-2 rounded-lg border border-shBorder text-[12px] font-black uppercase tracking-widest disabled:opacity-30 hover:border-shSecondary">
            Next<i className="fas fa-chevron-right ml-2"/>
          </button>
        </div>
      )}

      {awardPicker && (
        <ManualAwardPicker
          recipientType="client"
          recipientId={awardPicker.id}
          onClose={()=>setAwardPicker(null)}
          onAwarded={()=>{ loadTrophies(clients); }}
        />
      )}

      {emailClient && (
        <SendClientEmailModal client={emailClient} onClose={()=>setEmailClient(null)} />
      )}

      {open && (
        <Modal title={editing?"Edit Client":"New Client"} onClose={()=>setOpen(false)}>
          <div className="space-y-4">
            <Input label="Name" value={form.name} onChange={(v)=>setForm({...form, name:v})} testId="client-name-input" />
            {/* Profile photo — shown as an avatar on the Clients list card. */}
            <div className="flex items-center gap-3">
              <Avatar src={form.photo} icon="fa-user" size="lg" ring="border-shSecondary/40" testid="client-photo-preview"/>
              <div className="flex-1">
                <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Profile Photo</label>
                <div className="flex items-center gap-2 mt-1">
                  <label className="bg-shSecondary/10 text-shSecondary border border-shSecondary/40 px-3 py-2 rounded cursor-pointer text-[15px] font-black uppercase tracking-widest hover:bg-shSecondary/20" data-testid="client-photo-upload-btn">
                    <i className="fas fa-upload mr-1"/>{form.photo ? "Replace" : "Upload"}
                    <input type="file" accept="image/*" className="hidden" data-testid="client-photo-input"
                           onChange={async (e) => {
                             const f = e.target.files?.[0];
                             if (!f) return;
                             const dataUrl = await compressImage(f, { maxWidth: 600, quality: 0.8 });
                             setForm((s) => ({ ...s, photo: dataUrl }));
                             e.target.value = "";
                           }}/>
                  </label>
                  {form.photo && <button type="button" onClick={()=>setForm({...form, photo:""})} className="text-red-400 text-xs font-black uppercase">Remove</button>}
                </div>
                <p className="text-[13px] text-shTextMuted mt-1 normal-case">Optional. Auto-compressed. Falls back to a placeholder icon if empty.</p>
              </div>
            </div>
            <Input label="Address" value={form.address} onChange={(v)=>setForm({...form, address:v})} />
            <div className="grid grid-cols-2 gap-4">
              <Input label="Phone" value={form.phone} onChange={(v)=>setForm({...form, phone:v})} />
              <Input label="Credits" type="number" step="0.5" color="text-shSecondary" value={form.credits} onChange={(v)=>setForm({...form, credits:parseFloat(v)||0})} testId="client-credits-input" />
            </div>
            <Input label="Email" type="email" value={form.email} onChange={(v)=>setForm({...form, email:v})} />
            <Input label="Emergency Contact" color="text-red-400" value={form.emerg} onChange={(v)=>setForm({...form, emerg:v})} />
            <div>
              <Input label="Photo Gallery URL (ShootProof, PicTime, etc.)" color="text-shPrimary"
                     value={form.photo_gallery_url || ""}
                     onChange={(v)=>setForm({...form, photo_gallery_url: v.trim()})}
                     testId="client-photo-gallery-input" />
              <p className="text-[13px] text-shTextMuted mt-1 normal-case"><i className="fas fa-camera-retro mr-1"/>Per-client private gallery link. Shown on their portal as &ldquo;See your pup in action — order prints&rdquo;. Leave blank if no gallery yet.</p>
            </div>
            <div>
              <Input label="Photo Gallery Download PIN" color="text-shAccent"
                     value={form.photo_gallery_pin || ""}
                     onChange={(v)=>setForm({...form, photo_gallery_pin: v.trim()})}
                     testId="client-photo-gallery-pin-input" />
              <p className="text-[13px] text-shTextMuted mt-1 normal-case"><i className="fas fa-key mr-1"/>Optional. Shown to the client under &ldquo;See your pup in action&rdquo; with a copy button — used to unlock photo downloads on your gallery site. Leave blank to hide.</p>
            </div>
            <div>
              <button type="button" onClick={()=>setForm(f => ({...f, photo_gallery_has_new: !f.photo_gallery_has_new}))}
                      data-testid="client-photo-gallery-new-toggle"
                      className={`w-full flex items-center justify-between gap-3 rounded border px-3 py-2.5 transition ${form.photo_gallery_has_new
                          ? "bg-shAccent/15 border-shAccent/60 hover:bg-shAccent/25"
                          : "bg-[var(--sh-card-base)] border-shBorder hover:border-shAccent/40"}`}>
                <div className="flex items-center gap-3 text-left">
                  <i className={`fas fa-bell ${form.photo_gallery_has_new ? "text-shAccent" : "text-shTextMuted"} text-lg w-6 text-center`}/>
                  <div>
                    <p className={`text-[15px] font-black uppercase tracking-widest ${form.photo_gallery_has_new ? "text-shAccent" : "text-shText"}`}>
                      {form.photo_gallery_has_new ? "New photos badge: ON" : "Notify of New Photos"}
                    </p>
                    <p className="text-[13px] text-shTextMuted normal-case tracking-normal">{form.photo_gallery_has_new
                      ? "Client sees a pulsing NEW badge on their gallery link. Clears when they open it."
                      : "Flip on after uploading a fresh batch to nudge the client to visit their gallery."}</p>
                  </div>
                </div>
                <span className={`text-[13px] font-black uppercase tracking-widest px-2.5 py-1 rounded ${form.photo_gallery_has_new ? "bg-shAccent/30 text-shAccent" : "bg-shSurfaceRaised text-shTextMuted"}`}>
                  {form.photo_gallery_has_new ? "On" : "Off"}
                </span>
              </button>
            </div>
            {!editing && (
              <div className="border-t border-shBorder pt-4 -mx-1" data-testid="quick-add-dog-section">
                <button type="button" onClick={()=>setAddDog(v=>!v)} data-testid="quick-add-dog-toggle"
                        className={`w-full flex items-center justify-between gap-3 rounded border px-3 py-2.5 transition ${addDog ? "bg-shPrimary/10 border-shPrimary/50" : "bg-[var(--sh-card-base)] border-shBorder hover:border-shPrimary/40"}`}>
                  <div className="flex items-center gap-3 text-left">
                    <i className={`fas fa-paw text-lg w-6 text-center ${addDog ? "text-shPrimary" : "text-shTextMuted"}`}/>
                    <div>
                      <p className={`text-[15px] font-black uppercase tracking-widest ${addDog ? "text-shPrimary" : "text-shText"}`}>Also add a dog</p>
                      <p className="text-[13px] text-shTextMuted normal-case tracking-normal">Saves a trip to the Dogs screen for new sign-ups.</p>
                    </div>
                  </div>
                  <span className={`text-[13px] font-black uppercase tracking-widest px-2.5 py-1 rounded ${addDog ? "bg-shPrimary/30 text-shPrimary" : "bg-shSurfaceRaised text-shTextMuted"}`}>{addDog ? "On" : "Off"}</span>
                </button>

                {addDog && (
                  <div className="mt-3 space-y-3 bg-[var(--sh-card-base)] border border-shBorder rounded-lg p-4">
                    <Input label="Dog Name" color="text-shPrimary" value={dog.name}
                           onChange={(v)=>setDog({...dog, name:v})} testId="quick-dog-name-input" />
                    <div className="grid grid-cols-2 gap-3">
                      <Input label="Breed" value={dog.breed} onChange={(v)=>setDog({...dog, breed:v})} testId="quick-dog-breed-input" />
                      <div className="grid grid-cols-2 gap-2">
                        <Input label="Age (yrs)" type="number" value={dog.age_y} onChange={(v)=>setDog({...dog, age_y:parseInt(v)||0})} />
                        <Input label="Age (mos)" type="number" value={dog.age_m} onChange={(v)=>setDog({...dog, age_m:parseInt(v)||0})} />
                      </div>
                    </div>
                    <Input label="Birthday (optional)" type="date" value={dog.birthday}
                           onChange={(v)=>setDog({...dog, birthday:v})} testId="quick-dog-birthday-input" />
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Sex</label>
                        <select value={dog.sex} onChange={(e)=>setDog({...dog, sex:e.target.value})}
                                data-testid="quick-dog-sex-select"
                                className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
                          <option value="Male">Male</option>
                          <option value="Female">Female</option>
                        </select>
                      </div>
                      <div>
                        <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Fixed / Altered</label>
                        <select value={dog.fixed} onChange={(e)=>setDog({...dog, fixed:e.target.value})}
                                className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
                          <option value="No">No</option>
                          <option value="Yes">Yes</option>
                        </select>
                      </div>
                    </div>
                    <div>
                      <p className="text-[14px] font-black text-shTextMuted uppercase tracking-widest mb-1">Vaccine Expiry Dates + Optional Cert Photos</p>
                      <div className="space-y-2">
                        <VaccineCertRow vaccine="rabies" label="Rabies" dog={dog} setDog={setDog} testIdBase="quick-dog-rabies"/>
                        <VaccineCertRow vaccine="bordetella" label="Bordetella" dog={dog} setDog={setDog} testIdBase="quick-dog-bordetella"/>
                        <VaccineCertRow vaccine="dhpp" label="DHPP" dog={dog} setDog={setDog} testIdBase="quick-dog-dhpp"/>
                      </div>
                      <p className="text-[13px] text-shTextMuted normal-case mt-1.5"><i className="fas fa-keyboard text-shSecondary mr-1"/>Tip: copy a cert photo from your phone/email then press <kbd className="bg-[var(--sh-card-base)] border border-shBorder rounded px-1.5 py-0.5 text-[12px] mx-0.5">Ctrl/Cmd + V</kbd> to drop it on the next empty cert. Leave blank to skip — the client will be prompted on their portal.</p>
                    </div>
                    <Input label="Notes (optional)" value={dog.notes} onChange={(v)=>setDog({...dog, notes:v})}
                           testId="quick-dog-notes-input" />
                    <p className="text-[13px] text-shTextMuted normal-case"><i className="fas fa-circle-info text-shSecondary mr-1"/>Feeding, medications, training skills, and photos can be added from the Dogs screen after save.</p>
                  </div>
                )}
              </div>
            )}
            {err && <div className="text-[15px] text-red-400 bg-red-500/10 rounded p-3 uppercase font-black">{err}</div>}
            <div className="flex justify-end gap-3 pt-4">
              <button onClick={()=>setOpen(false)} className="text-shTextMuted font-black uppercase text-[14px] tracking-widest">Cancel</button>
              <button onClick={submitClient} data-testid="save-client-button" className="bg-shSecondary text-shText px-8 py-2 rounded font-black text-[14px] uppercase tracking-widest shadow-lg">Save</button>
            </div>
          </div>
        </Modal>
      )}

      {portalOpen && (
        <Modal title="Portal Login" onClose={()=>setPortalOpen(null)}>
          <p className="text-[15px] text-shTextMuted mb-4">Set the email and password the client will use to access the portal.</p>
          <div className="space-y-4">
            <Input label="Login Email" type="email" value={portalForm.email} onChange={(v)=>setPortalForm({...portalForm, email:v})} testId="portal-email-input" />
            <Input label="Temporary password (min 8 chars)" type="password" value={portalForm.password} onChange={(v)=>setPortalForm({...portalForm, password:v})} testId="portal-password-input" />
            {err && <div className="text-[15px] text-red-400 bg-red-500/10 rounded p-3 uppercase font-black">{err}</div>}
            <div className="flex justify-end gap-3 pt-4">
              <button onClick={()=>setPortalOpen(null)} className="text-shTextMuted font-black uppercase text-[14px] tracking-widest">Cancel</button>
              <button onClick={savePortal} data-testid="save-portal-button" className="bg-shPrimary text-bgHeader px-8 py-2 rounded font-black text-[14px] uppercase tracking-widest shadow-lg">Save Login</button>
            </div>
          </div>
        </Modal>
      )}

      {sellOpen && (
        <SellPackModal client={sellOpen} packs={packs}
                       onClose={()=>setSellOpen(null)}
                       onSold={(r)=>{ setSellOpen(null); load(); if (r?.receipt) setReceipt({ client: sellOpen, ...r.receipt }); }} />
      )}

      {sellProgramOpen && (
        <SellProgramModal client={sellProgramOpen}
                          onClose={()=>setSellProgramOpen(null)}
                          onSold={()=>{ setSellProgramOpen(null); load(); }} />
      )}

      {takePaymentOpen && (
        <TakePaymentModal presetClientId={takePaymentOpen.id}
                          onClose={()=>setTakePaymentOpen(null)}
                          onSuccess={()=>{ setTakePaymentOpen(null); load(); }} />
      )}

      {receipt && (
        <ReceiptModal data={receipt} onClose={()=>setReceipt(null)} />
      )}

      {receiptsOpen && (
        <ReceiptsListModal client={receiptsOpen}
                           onClose={()=>setReceiptsOpen(null)}
                           onReprint={(r)=>{ setReceipt({ client: receiptsOpen, ...r }); setReceiptsOpen(null); }} />
      )}
      {filesOpen && <ClientFilesModal client={filesOpen} onClose={()=>setFilesOpen(null)} canDelete={owner} />}
      {legacyOpen && <LegacyPricingModal client={legacyOpen} onClose={()=>setLegacyOpen(null)} />}
      {lotsOpen && <PackLotsModal client={lotsOpen} onClose={()=>setLotsOpen(null)} />}
      {previewId && <ClientPortalPreview clientId={previewId} onClose={()=>setPreviewId(null)} />}

      {hubOpen && (
        <ClientHub
          client={hubOpen}
          onClose={()=>setHubOpen(null)}
          can={can}
          initialTab={hubInitialTab}
          focusRecordId={hubFocusId}
          onJumpToDog={onJumpToDog}
          onAddDog={()=>{ setHubOpen(null); onAddDog(); }}
          onBook={()=>{ setHubOpen(null); onBookForClient(hubOpen.id); }}
          onSellPack={()=>{ setHubOpen(null); setSellOpen(hubOpen); }}
          onSellProgram={()=>{ setHubOpen(null); setSellProgramOpen(hubOpen); }}
          onTakePayment={()=>{ setHubOpen(null); setTakePaymentOpen(hubOpen); }}
          onOpenFiles={()=>{ setHubOpen(null); setFilesOpen(hubOpen); }}
          onOpenPackLots={()=>{ setHubOpen(null); setLotsOpen(hubOpen); }}
          onEditClient={()=>{ setHubOpen(null); openEditClient(hubOpen); }}
          onOpenSpecialPricing={()=>{ setLegacyOpen(hubOpen); setHubOpen(null); }}
        />
      )}
      {adjustOpen && <AdjustCreditsModal client={adjustOpen} onClose={()=>setAdjustOpen(null)} onSaved={()=>{ setAdjustOpen(null); load(); }} />}
    </div>
  );
}


function AdjustCreditsModal({ client, onClose, onSaved }) {
  const [deltas, setDeltas] = useState({ daycare: 0, training: 0, boarding: 0, photography: 0 });
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");
  const [saving, setSaving] = useState(false);

  const current = {
    daycare: client.credits || 0,
    training: client.training_credits || 0,
    boarding: client.boarding_credits || 0,
    photography: client.photography_credits || 0,
  };
  const next = {
    daycare: current.daycare + (Number(deltas.daycare) || 0),
    training: current.training + (Number(deltas.training) || 0),
    boarding: current.boarding + (Number(deltas.boarding) || 0),
    photography: current.photography + (Number(deltas.photography) || 0),
  };
  const anyChange = (Number(deltas.daycare)||0) || (Number(deltas.training)||0) || (Number(deltas.boarding)||0) || (Number(deltas.photography)||0);
  const anyNegative = next.daycare < 0 || next.training < 0 || next.boarding < 0 || next.photography < 0;

  const rows = [
    { key: "daycare", label: "Daycare", color: "text-shPrimary", testid: "adjust-daycare" },
    { key: "training", label: "Training", color: "text-purple-400", testid: "adjust-training" },
    { key: "boarding", label: "Boarding", color: "text-shAccent", testid: "adjust-boarding" },
    // Photo session credits (a prepaid photography pack). Whole sessions only, like training.
    { key: "photography", label: "Photo sessions", color: "text-amber-400", testid: "adjust-photography", whole: true },
  ];

  const save = async () => {
    setErr(""); setSaving(true);
    try {
      await api.post(`/clients/${client.id}/adjust-credits`, {
        daycare: Number(deltas.daycare) || 0,
        training: Number(deltas.training) || 0,
        boarding: Number(deltas.boarding) || 0,
        photography: Number(deltas.photography) || 0,
        note,
      });
      onSaved();
    } catch (e) {
      setErr(formatErr(e?.response?.data?.detail) || "Save failed.");
    } finally { setSaving(false); }
  };

  return (
    <Modal title={`Adjust credits · ${client.name}`} onClose={onClose} maxWidth="max-w-md">
      <p className="text-[14px] text-shTextMuted mb-4">
        Use positive numbers to add, negative to remove. This is for fixing data-entry mistakes or comping a client — it doesn&rsquo;t create a receipt.
      </p>
      <div className="space-y-3" data-testid="adjust-credits-modal">
        {rows.map(r => (
          <div key={r.key} className="bg-[var(--sh-card-base)]/60 border border-shBorder rounded p-3 flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <p className="text-[13px] uppercase font-black text-shTextMuted tracking-widest">{r.label}</p>
              <p className="text-[14px] text-shTextMuted">Current <span className="text-shText font-black">{fmtCredits(current[r.key])}</span> → New <span className={`font-black ${next[r.key] < 0 ? "text-red-400" : r.color}`}>{fmtCredits(next[r.key])}</span></p>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button type="button" onClick={()=>setDeltas(d => ({ ...d, [r.key]: (Number(d[r.key])||0) - (r.key === "training" || r.whole ? 1 : 0.5) }))}
                      data-testid={`${r.testid}-minus`}
                      className="w-9 h-9 bg-shSurfaceRaised hover:bg-red-500/30 text-red-400 rounded font-black"><i className="fas fa-minus"/></button>
              <input type="number" step={r.key === "training" || r.whole ? "1" : "0.5"} value={deltas[r.key]}
                     onChange={(e)=>setDeltas(d => ({ ...d, [r.key]: e.target.value }))}
                     data-testid={`${r.testid}-input`}
                     className="w-16 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-center text-shText text-sm" />
              <button type="button" onClick={()=>setDeltas(d => ({ ...d, [r.key]: (Number(d[r.key])||0) + (r.key === "training" || r.whole ? 1 : 0.5) }))}
                      data-testid={`${r.testid}-plus`}
                      className="w-9 h-9 bg-shSurfaceRaised hover:bg-shPrimary/30 text-shPrimary rounded font-black"><i className="fas fa-plus"/></button>
            </div>
          </div>
        ))}
        <div>
          <label className="text-[14px] text-shTextMuted font-black uppercase tracking-widest">Reason / note <span className="text-gray-600 normal-case tracking-normal">(saved to audit log)</span></label>
          <textarea value={note} onChange={(e)=>setNote(e.target.value)} rows={2} data-testid="adjust-note"
                    placeholder="e.g. comp for missed appointment, fixing entry mistake…"
                    className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm"/>
        </div>
        {err && <p className="text-[15px] text-red-400 font-black uppercase tracking-widest">{err}</p>}
        {anyNegative && <p className="text-[14px] text-red-400 font-black uppercase tracking-widest">Cannot drop a balance below zero.</p>}
        <div className="flex gap-2 pt-1">
          <button onClick={onClose} className="flex-1 text-shTextMuted hover:text-shText py-2 text-[15px] font-black uppercase tracking-widest">Cancel</button>
          <button onClick={save} disabled={!anyChange || anyNegative || saving} data-testid="adjust-save"
                  className="flex-1 bg-shAccent text-bgHeader py-2 rounded font-black text-[15px] uppercase tracking-widest shadow disabled:opacity-50">
            {saving ? "Saving…" : "Apply"}
          </button>
        </div>
      </div>
    </Modal>
  );
}


function SellPackModal({ client, packs, onClose, onSold }) {
  const [poolFilter, setPoolFilter] = useState("all"); // all | daycare | training
  const active = packs.filter(p => p.active && (poolFilter === "all" || p.service_type === poolFilter));
  // Client-specific pricing (individual override or tier) — the sell endpoint
  // charges resolve_client_price's number, so the modal must show that same
  // number, never the public list price. Falls back to list price until the
  // fetch lands (or if it fails, matching the backend's own fallback).
  const [clientPrices, setClientPrices] = useState({});
  useEffect(() => {
    let live = true;
    api.get(`/clients/${client.id}/credit-pack-prices`)
      .then(r => { if (live) setClientPrices(r.data?.prices || {}); })
      .catch(() => {});
    return () => { live = false; };
  }, [client.id]);
  const effectivePrice = (p) => {
    const cp = clientPrices[p.id];
    return cp ? Number(cp.effective_price) : Number(p.price);
  };
  const priceInfo = (p) => clientPrices[p.id] || null;
  // cart: { [pack_id]: quantity }
  const [cart, setCart] = useState({});
  const [method, setMethod] = useState("cash");
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  // Sprint 110di-61 — Partial pay toggle on the bulk pack-sale cart.
  const [payMode, setPayMode] = useState("full"); // "full" | "partial"
  const [amountPaid, setAmountPaid] = useState("");

  const addToCart = (id) => setCart(c => ({ ...c, [id]: (c[id] || 0) + 1 }));
  const removeFromCart = (id) => setCart(c => {
    const n = (c[id] || 0) - 1;
    const next = { ...c };
    if (n <= 0) delete next[id]; else next[id] = n;
    return next;
  });
  const clearItem = (id) => setCart(c => { const n = { ...c }; delete n[id]; return n; });

  const cartItems = Object.entries(cart).map(([pid, qty]) => {
    const pack = packs.find(p => p.id === pid);
    return pack ? { pack, qty } : null;
  }).filter(Boolean);

  const totalCredits = cartItems.reduce((sum, it) => sum + (it.pack.qty * it.qty), 0);
  const totalDaycare = cartItems.filter(it => (it.pack.service_type || "daycare") === "daycare").reduce((s, it) => s + it.pack.qty * it.qty, 0);
  const totalTraining = cartItems.filter(it => it.pack.service_type === "training").reduce((s, it) => s + it.pack.qty * it.qty, 0);
  const totalBoarding = cartItems.filter(it => it.pack.service_type === "boarding").reduce((s, it) => s + it.pack.qty * it.qty, 0);
  const totalPhoto = cartItems.filter(it => it.pack.service_type === "photography").reduce((s, it) => s + it.pack.qty * it.qty, 0);
  const totalCharge = cartItems.reduce((sum, it) => sum + (effectivePrice(it.pack) * it.qty), 0);

  const once = useOnceKeys();   // a second press, or a retry after a lost answer, sells the packs once
  const sell = async () => {
    setBusy(true); setErr("");
    try {
      const items = cartItems.map(it => ({ pack_id: it.pack.id, quantity: it.qty }));
      const body = { items, payment_method: method, note, idempotency_key: once.key() };
      if (payMode === "partial" && amountPaid !== "") body.amount_paid = Number(amountPaid);
      const r = await api.post(`/clients/${client.id}/sell-packs`, body);
      once.done();
      emitRegisterChanged(); // pack sale committed — refresh register displays
      onSold?.(r.data);
    } catch (e) {
      setErr(e.response?.data?.detail || "Sale failed");
    } finally { setBusy(false); }
  };

  return (
    <Modal title={`Sell Credit Packs · ${client.name}`} onClose={onClose}>
      {packs.filter(p=>p.active).length === 0 ? (
        <p className="text-[14px] text-shTextMuted">No packs configured. Set them up in <span className="text-shSecondary">Settings → Credit Packs</span> first.</p>
      ) : (
        <div className="space-y-4" data-testid="sell-pack-modal">
          <div className="flex gap-2 flex-wrap">
            {[
              {k:"all", label:"All"},
              {k:"daycare", label:"Daycare", color:"text-shPrimary"},
              {k:"training", label:"Training", color:"text-purple-400"},
              {k:"boarding", label:"Boarding", color:"text-shAccent"},
              ...(packs.some(p => p.active && p.service_type === "photography") ? [{k:"photography", label:"Photo sessions", color:"text-amber-400"}] : []),
            ].map(p => (
              <button key={p.k} onClick={()=>setPoolFilter(p.k)} data-testid={`pool-filter-${p.k}`}
                      className={`px-3 py-1.5 rounded text-[13px] font-black uppercase tracking-widest border ${poolFilter===p.k?"bg-[var(--sh-card-base)] border-shSecondary text-shSecondary":"border-shBorder text-shTextMuted hover:text-shSecondary"}`}>
                {p.label}
              </button>
            ))}
          </div>

          <div>
            <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Available Packs · tap to add</label>
            <div className="mt-2 space-y-1.5 max-h-56 overflow-auto pr-1">
              {active.map(p => {
                const isTr = p.service_type === "training";
                const isBd = p.service_type === "boarding";
                const isPh = p.service_type === "photography";
                const color = isTr ? "text-purple-400" : isBd ? "text-shAccent" : isPh ? "text-amber-400" : "text-shPrimary";
                const iconHex = p.color || (isTr ? "#a855f7" : isBd ? "#f26522" : isPh ? "#f59e0b" : "#8cc63f");
                const unit = isTr ? "sessions" : isBd ? "nights" : isPh ? "photo sessions" : "credits";
                const inCart = cart[p.id] || 0;
                return (
                  <button key={p.id} onClick={()=>addToCart(p.id)} data-testid={`add-pack-${p.id}`}
                          className={`w-full text-left flex items-center justify-between bg-[var(--sh-card-base)] border rounded p-2.5 hover:border-shSecondary transition ${inCart > 0 ? "border-shSecondary" : "border-shBorder"}`}>
                    <div className="min-w-0 flex-1 flex items-center gap-2.5">
                      <i className={`fas ${p.icon || (isTr ? "fa-graduation-cap" : isBd ? "fa-moon" : isPh ? "fa-camera-retro" : "fa-sun")} shrink-0`} style={{ color: iconHex }}/>
                      <div className="min-w-0 flex-1">
                        <p className="text-[14px] font-black text-shText truncate">{p.name}</p>
                        <p className={`text-[13px] uppercase tracking-widest font-bold ${color}`}>
                          {p.qty} {unit} · {effectivePrice(p) !== Number(p.price) && <span className="line-through opacity-50 mr-1">${Number(p.price).toFixed(2)}</span>}${effectivePrice(p).toFixed(2)} · ${(effectivePrice(p) / Math.max(p.qty, 1)).toFixed(2)}/each
                        </p>
                        {effectivePrice(p) !== Number(p.price) && (
                          <p className="text-[10px] font-black uppercase tracking-widest text-shSecondary" data-testid={`client-price-badge-${p.id}`}>
                            {priceInfo(p)?.pricing_source === "tier" ? `${priceInfo(p)?.tier_name || "Tier"} price` : "Client price"}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {inCart > 0 && <span className="bg-shSecondary text-bgHeader px-2 py-0.5 rounded text-[14px] font-black">×{inCart}</span>}
                      <i className="fas fa-plus text-shPrimary text-[14px]" />
                    </div>
                  </button>
                );
              })}
              {active.length === 0 && <p className="text-[15px] text-shTextMuted italic">No packs in this pool.</p>}
            </div>
          </div>

          {cartItems.length > 0 && (
            <div className="border border-shPrimary/40 bg-shPrimary/5 rounded p-3 space-y-2" data-testid="sell-cart">
              <p className="text-[13px] uppercase tracking-widest text-shPrimary font-black">Cart · {cartItems.length} line item{cartItems.length === 1 ? "" : "s"}</p>
              {cartItems.map(({ pack, qty }) => {
                const isTr = pack.service_type === "training";
                const isBd = pack.service_type === "boarding";
                const isPh = pack.service_type === "photography";
                const color = isTr ? "text-purple-400" : isBd ? "text-shAccent" : isPh ? "text-amber-400" : "text-shPrimary";
                const unit = isTr ? "sessions" : isBd ? "nights" : isPh ? "photo sessions" : "credits";
                return (
                  <div key={pack.id} className="flex items-center justify-between gap-2 bg-[var(--sh-card-base)] rounded px-2 py-1.5" data-testid={`cart-row-${pack.id}`}>
                    <div className="min-w-0 flex-1">
                      <p className="text-[15px] text-shText font-bold truncate">{pack.name}</p>
                      <p className={`text-[12px] uppercase tracking-widest font-bold ${color}`}>
                        {pack.qty * qty} {unit} · ${(effectivePrice(pack) * qty).toFixed(2)}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button onClick={()=>removeFromCart(pack.id)} data-testid={`cart-minus-${pack.id}`}
                              className="bg-shSurfaceRaised text-shText w-7 h-7 rounded font-black text-sm hover:bg-red-500/40">−</button>
                      <span className="text-shText font-black w-6 text-center text-sm">{qty}</span>
                      <button onClick={()=>addToCart(pack.id)} data-testid={`cart-plus-${pack.id}`}
                              className="bg-shSurfaceRaised text-shText w-7 h-7 rounded font-black text-sm hover:bg-shPrimary/40">+</button>
                      <button onClick={()=>clearItem(pack.id)} className="text-shTextMuted hover:text-red-400 ml-1"><i className="fas fa-times text-xs"/></button>
                    </div>
                  </div>
                );
              })}
              <div className="grid grid-cols-4 gap-2 pt-2 text-center">
                <div><p className="text-[12px] uppercase tracking-widest text-shTextMuted">Daycare</p><p className="text-shPrimary text-lg font-black">+{totalDaycare}</p></div>
                <div><p className="text-[12px] uppercase tracking-widest text-shTextMuted">Training</p><p className="text-purple-400 text-lg font-black">+{totalTraining}</p></div>
                <div><p className="text-[12px] uppercase tracking-widest text-shTextMuted">Boarding</p><p className="text-shAccent text-lg font-black">+{totalBoarding}</p></div>
                <div><p className="text-[12px] uppercase tracking-widest text-shTextMuted">Charge</p><p className="text-shText text-lg font-black" data-testid="cart-total-charge">${totalCharge.toFixed(2)}</p></div>
              </div>
              {totalPhoto > 0 && (
                <p className="text-center text-[13px] uppercase tracking-widest text-shTextMuted" data-testid="cart-total-photo">Photo sessions <span className="text-amber-400 text-lg font-black normal-case">+{totalPhoto}</span></p>
              )}
            </div>
          )}

          <div>
            <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Payment method</label>
            <select value={method} onChange={(e)=>setMethod(e.target.value)}
                    className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
              <option value="cash">Cash</option><option value="card">Card</option><option value="venmo">Venmo</option><option value="paypal">PayPal</option><option value="check">Check</option><option value="other">Other</option>
            </select>
          </div>
          <div>
            <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Note (optional)</label>
            <input value={note} onChange={(e)=>setNote(e.target.value)} placeholder="e.g., birthday gift, returning customer"
                   className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm" />
          </div>
          {/* Sprint 110di-61 — Partial-pay toggle. Identical UX to the
              CheckoutModal partial-pay flow. */}
          {totalCharge > 0 && (
            <div className="border-t border-shBorder pt-3">
              <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black block mb-2">
                <i className="fas fa-cash-register mr-1 text-shPrimary"/>How much is the client paying today?
              </label>
              <div className="grid grid-cols-2 gap-2">
                <button type="button" onClick={()=>{ setPayMode("full"); setAmountPaid(""); }}
                        data-testid="sell-pack-pay-full"
                        className={`p-2 rounded border-2 text-left transition ${payMode==="full" ? "border-shPrimary bg-shPrimary/15 text-shText" : "border-shBorder bg-[var(--sh-card-base)] text-shTextMuted hover:border-shPrimary/50"}`}>
                  <div className="text-[12px] font-black uppercase tracking-widest"><i className="fas fa-check-circle mr-1"/>Paid in full</div>
                </button>
                <button type="button" onClick={()=>{ setPayMode("partial"); }}
                        data-testid="sell-pack-pay-partial"
                        className={`p-2 rounded border-2 text-left transition ${payMode==="partial" ? "border-shAccent bg-shAccent/15 text-shText" : "border-shBorder bg-[var(--sh-card-base)] text-shTextMuted hover:border-shAccent/50"}`}>
                  <div className="text-[12px] font-black uppercase tracking-widest"><i className="fas fa-file-invoice-dollar mr-1"/>Partial / on tab</div>
                </button>
              </div>
              {payMode === "partial" && (
                <div className="mt-2 grid grid-cols-3 gap-3 items-end bg-shAccent/5 border border-shAccent/30 rounded p-3"
                     data-testid="sell-pack-partial-block">
                  <div>
                    <p className="text-[10px] uppercase tracking-widest text-shTextMuted font-black">Total</p>
                    <p className="text-xl font-black text-shText mt-1">${totalCharge.toFixed(2)}</p>
                  </div>
                  <div>
                    <label className="text-[10px] uppercase tracking-widest text-shAccent font-black block">Paying today</label>
                    <input type="number" step="0.01" min="0" value={amountPaid}
                           onChange={(e)=>setAmountPaid(e.target.value)}
                           data-testid="sell-pack-amount-paid"
                           autoFocus placeholder="$0.00"
                           className="w-full mt-1 bg-[var(--sh-card-base)] border-2 border-shAccent/60 rounded p-2 text-shText text-lg font-black focus:border-shAccent focus:outline-none"/>
                  </div>
                  <div>
                    <p className="text-[10px] uppercase tracking-widest text-shTextMuted font-black">On tab</p>
                    <p className="text-xl font-black mt-1">
                      <span className={amountPaid === "" ? "text-shTextMuted" : (Number(amountPaid) < totalCharge ? "text-shAccent" : (Number(amountPaid) > totalCharge ? "text-shPrimary" : "text-shTextMuted"))}>
                        {amountPaid === "" ? `+$${totalCharge.toFixed(2)}` : Number(amountPaid) < totalCharge ? `+$${(totalCharge - Number(amountPaid)).toFixed(2)}` : Number(amountPaid) > totalCharge ? `−$${(Number(amountPaid) - totalCharge).toFixed(2)}` : "$0.00"}
                      </span>
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}
          <p className="text-[13px] text-shTextMuted italic">Income is recognized when each credit is redeemed at check-out, not now.</p>
          {err && <p className="text-red-400 text-[15px]">{err}</p>}
          <div className="flex justify-end gap-3 pt-2">
            <button onClick={onClose} className="text-shTextMuted font-black uppercase text-[14px] tracking-widest">Cancel</button>
            <button onClick={sell} disabled={busy || cartItems.length === 0} data-testid="confirm-sell-pack"
                    className="bg-shPrimary text-bgHeader px-8 py-2 rounded font-black text-[14px] uppercase tracking-widest shadow-lg disabled:opacity-50">
              {busy ? "Selling…" : (totalCredits > 0 ? `Sell · +${totalCredits} credits · $${totalCharge.toFixed(2)}` : "Sell")}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

// ─── Sprint 110bw — Sell Training Program modal ─────────────────────────
export function SellProgramModal({ client, onClose, onSold }) {
  const programOnce = useOnceKeys();
  const onlineSchool = useFeature("online_school");
  const [programs, setPrograms] = useState([]);
  const [dogs, setDogs] = useState([]);
  const [breakdown, setBreakdown] = useState(null);
  const [programId, setProgramId] = useState("");
  const [dogId, setDogId] = useState("");
  const [overridePrice, setOverridePrice] = useState("");
  const [method, setMethod] = useState("cash");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Sprint 110ce — recurring session scheduling state. Hidden for Board & Train.
  const [scheduleEnabled, setScheduleEnabled] = useState(true);
  const [dow, setDow] = useState(1);          // 0=Mon … 6=Sun, default Tuesday
  const [scheduleTime, setScheduleTime] = useState("10:00");
  const [scheduleStart, setScheduleStart] = useState("");
  const [overrideClosures, setOverrideClosures] = useState(false);
  // Sprint 110di-61 — Partial-pay toggle.
  const [payMode, setPayMode] = useState("full"); // "full" | "partial"
  const [amountPaid, setAmountPaid] = useState("");

  useEffect(() => {
    (async () => {
      const [p, d, b] = await Promise.all([
        api.get("/programs?include_custom=true&register_only=true").catch(()=>({data:[]})),
        // Sprint 110ca — `/clients/{id}/dogs` doesn't exist; the `/dogs` endpoint
        // returns all dogs for an admin caller, so we filter to this client.
        api.get("/dogs").catch(()=>({data:[]})),
        api.get(`/admin/clients/${client.id}/training-credits`).catch(()=>({data:null})),
      ]);
      // An Online School course can't be given while Online School is off (the server refuses it too).
      const sellable = (p.data || []).filter(pr =>
        (pr.format?.count || 0) > 0 && pr.active !== false
        && (onlineSchool || pr.purchase_fulfillment !== "online_school")
      );
      setPrograms(sellable);
      const clientDogs = (d.data || []).filter(dog => dog.owner_id === client.id);
      setDogs(clientDogs);
      setBreakdown(b.data);
    })();
  }, [client.id, onlineSchool]);

  const selectedProgram = programs.find(p => p.id === programId);
  // A self-guided online course is access for one dog: no in-person credits,
  // no weekly sessions, and it needs the dog picked.
  const onlineCourse = selectedProgram?.purchase_fulfillment === "online_school"
    && selectedProgram?.delivery_mode === "self_guided";
  const qty = selectedProgram?.format?.count || 0;
  const unit = selectedProgram?.format?.unit || "sessions";
  const listPrice = Number(selectedProgram?.price || 0);
  const effectivePrice = overridePrice !== "" ? Number(overridePrice) : listPrice;
  const perEach = qty > 0 ? (effectivePrice / qty) : 0;

  // Release closure — the server refuses a sale for a dog that is already enrolled and
  // says so with a structured 409. We show that plainly and let the operator confirm an
  // extra block of sessions; nothing is charged until they do.
  const [alreadyEnrolled, setAlreadyEnrolled] = useState(null);

  const sell = async (allowAdditional = false) => {
    if (!programId) { setError("Pick a program"); return; }
    if (onlineCourse && !dogId) { setError("Pick the dog who's taking this online course"); return; }
    setBusy(true); setError("");
    try {
      const body = { program_id: programId, payment_method: method, note };
      if (dogId) body.dog_id = dogId;
      if (overridePrice !== "") body.override_price = Number(overridePrice);
      // Sprint 110di-61 — Partial pay.
      if (payMode === "partial" && amountPaid !== "") body.amount_paid = Number(amountPaid);
      // Sprint 110ce — scheduling fields. Board & Train doesn't get bookings.
      const programType = selectedProgram?.type;
      if (dogId && scheduleEnabled && programType !== "board_train" && !onlineCourse && scheduleTime) {
        body.schedule_day_of_week = Number(dow);
        body.schedule_time = scheduleTime;
        if (scheduleStart) body.schedule_start_date = scheduleStart;
        if (overrideClosures) body.schedule_override_closures = true;
      }
      if (allowAdditional) body.allow_additional_sessions = true;
      body.idempotency_key = programOnce.key();   // a second press, or a retry after a lost answer, sells it once
      const r = await api.post(`/clients/${client.id}/sell-program`, body);
      programOnce.done();
      setAlreadyEnrolled(null);
      const sb = r.data.scheduled_bookings || [];
      const warns = r.data.schedule_warnings || [];
      const parts = [onlineCourse ? `Sold ${r.data.lot.pack_name} · online course access` : `Sold ${r.data.lot.pack_name} · +${qty} ${unit}`];
      if (sb.length) parts.push(`${sb.length} weekly session${sb.length === 1 ? "" : "s"} booked`);
      if (warns.length) parts.push(`(${warns.length} closure${warns.length === 1 ? "" : "s"} skipped)`);
      toast.success(parts.join(" · "));
      // The sale can succeed while the dog still is not set up to train. Never let that
      // land as a bare "Sold" — say what did not happen, so nobody assumes training started.
      if (r.data.enrollment_warning) toast.warning(r.data.enrollment_warning, { duration: 10_000 });
      onSold?.(r.data);
    } catch (e) {
      const d = e.response?.data?.detail_object || e.response?.data?.detail;
      if (d && typeof d === "object" && d.code === "dog_already_enrolled") { setAlreadyEnrolled(d); setError(""); }
      else setError(e.response?.data?.detail || "Could not complete sale");
    } finally { setBusy(false); }
  };

  // Preview the dates that will be auto-booked so the operator can sanity-check
  const schedulePreview = useMemo(() => {
    if (!qty || !scheduleEnabled || selectedProgram?.type === "board_train") return [];
    const anchor = scheduleStart ? new Date(scheduleStart + "T00:00:00") : new Date();
    const wdTarget = Number(dow);
    const anchorWd = (anchor.getDay() + 6) % 7;  // JS Sunday=0; convert to Mon=0
    const delta = (wdTarget - anchorWd + 7) % 7;
    const first = new Date(anchor);
    first.setDate(anchor.getDate() + delta);
    const out = [];
    for (let i = 0; i < qty; i++) {
      const d = new Date(first);
      d.setDate(first.getDate() + i * 7);
      out.push(d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }));
    }
    return out;
  }, [qty, scheduleEnabled, selectedProgram, scheduleStart, dow]);

  return (
    <Modal title={`Sell Training Program · ${client.name}`} onClose={onClose} maxWidth="max-w-lg">
      <div className="space-y-3" data-testid="sell-program-modal">
        {breakdown && breakdown.global_training_credits > 0 && (
          <div className="bg-purple-500/5 border border-purple-500/30 rounded p-2 text-[12px]">
            <p className="font-black uppercase tracking-widest text-purple-300 mb-1">
              <i className="fas fa-graduation-cap mr-1"/>Current training credits: {breakdown.global_training_credits}
            </p>
            {breakdown.by_program.length > 0 && (
              <ul className="text-shTextMuted text-[11px] space-y-0.5">
                {breakdown.by_program.map(p => (
                  <li key={p.program_id}>
                    • {p.program_name}: <span className="text-shPrimary font-black">{p.qty_remaining}</span> of {p.qty_total} {p.unit} left
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <label className="block">
          <span className="text-[13px] font-black uppercase tracking-widest text-shTextMuted">Program *</span>
          <select value={programId} onChange={(e)=>setProgramId(e.target.value)}
                  data-testid="sell-program-select"
                  className="mt-1 w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
            <option value="">— pick a program —</option>
            {programs.map(p => (
              <option key={p.id} value={p.id}>
                {p.name} · {p.format?.count} {p.format?.unit || "sessions"} · ${Number(p.price || 0).toFixed(2)}
              </option>
            ))}
          </select>
          {programs.length === 0 && (
            <p className="text-[11px] text-shAccent mt-1 italic">
              No sellable programs found. Make sure programs have a session count + price set.
            </p>
          )}
        </label>

        <label className="block">
          <span className="text-[13px] font-black uppercase tracking-widest text-shTextMuted">
            Assign to dog <span className="text-gray-600 normal-case">(optional)</span>
          </span>
          <select value={dogId} onChange={(e)=>setDogId(e.target.value)}
                  data-testid="sell-program-dog"
                  className="mt-1 w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
            <option value="">{onlineCourse ? "— pick the dog taking the course —" : `— don't assign now (credits only) —`}</option>
            {dogs.map(d => <option key={d.id} value={d.id}>{d.name} · {d.breed || "—"}</option>)}
          </select>
          {dogId && (
            <p className="text-[11px] text-shPrimary mt-1 italic">
              Will auto-enroll this dog so trainer can start logging sessions immediately.
            </p>
          )}
        </label>

        {/* Sprint 110ce — recurring session scheduler. Hidden when no dog is
            picked (need someone to book FOR) and when the program is Board &
            Train (the dog will already be on-site). */}
        {dogId && selectedProgram && selectedProgram.type !== "board_train" && !onlineCourse && (
          <div className="bg-shSecondary/5 border border-shSecondary/30 rounded p-3 space-y-2"
               data-testid="sell-program-schedule">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={scheduleEnabled}
                onChange={(e) => setScheduleEnabled(e.target.checked)}
                data-testid="sell-program-schedule-toggle"
                className="w-4 h-4 accent-shSecondary"
              />
              <span className="text-[12px] font-black uppercase tracking-widest text-shSecondary">
                <i className="fas fa-calendar-check mr-1"/>Auto-book {qty || "N"} weekly sessions
              </span>
            </label>
            {scheduleEnabled && (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="text-[11px] font-black uppercase tracking-widest text-shTextMuted">Day of week</span>
                    <select value={dow} onChange={(e) => setDow(e.target.value)}
                            data-testid="sell-program-schedule-dow"
                            className="mt-1 w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
                      {["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
                        .map((d, i) => <option key={i} value={i}>{d}</option>)}
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[11px] font-black uppercase tracking-widest text-shTextMuted">Time</span>
                    <input type="time" value={scheduleTime}
                           onChange={(e) => setScheduleTime(e.target.value)}
                           data-testid="sell-program-schedule-time"
                           className="mt-1 w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm"/>
                  </label>
                </div>
                <label className="block">
                  <span className="text-[11px] font-black uppercase tracking-widest text-shTextMuted">
                    Start date <span className="text-gray-600 normal-case">(blank = next occurrence)</span>
                  </span>
                  <input type="date" value={scheduleStart}
                         onChange={(e) => setScheduleStart(e.target.value)}
                         data-testid="sell-program-schedule-start"
                         className="mt-1 w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm"/>
                </label>
                <label className="flex items-center gap-2 text-[11px] text-shTextMuted cursor-pointer">
                  <input
                    type="checkbox"
                    checked={overrideClosures}
                    onChange={(e) => setOverrideClosures(e.target.checked)}
                    data-testid="sell-program-override-closures"
                    className="w-3 h-3 accent-orange-500"
                  />
                  <span>Book even on closed days (skip the auto-skip)</span>
                </label>
                {schedulePreview.length > 0 && (
                  <div className="bg-[var(--sh-card-base)]/60 border border-shBorder rounded p-2 mt-2"
                       data-testid="sell-program-schedule-preview">
                    <p className="text-[10px] font-black uppercase tracking-widest text-shTextMuted mb-1">
                      <i className="fas fa-eye mr-1"/>Sessions preview · {schedulePreview.length} weekly
                    </p>
                    <div className="flex flex-wrap gap-1 text-[11px]">
                      {schedulePreview.slice(0, 12).map((d, i) => (
                        <span key={i} className="bg-shSurfaceRaised text-shTextMuted rounded px-1.5 py-0.5">{d} · {scheduleTime}</span>
                      ))}
                      {schedulePreview.length > 12 && (
                        <span className="text-shTextMuted text-[10px] self-center">… +{schedulePreview.length - 12} more</span>
                      )}
                    </div>
                    <p className="text-[10px] text-shTextMuted mt-1 italic">
                      Closed-day dates will be skipped automatically (rolling forward 7 days each time).
                    </p>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        <div className="grid grid-cols-2 gap-2">
          <label className="block">
            <span className="text-[13px] font-black uppercase tracking-widest text-shTextMuted">Price ($)</span>
            <input type="number" min="0" step="0.01"
                   value={overridePrice}
                   placeholder={listPrice ? listPrice.toFixed(2) : "0.00"}
                   onChange={(e)=>setOverridePrice(e.target.value)}
                   data-testid="sell-program-price"
                   className="mt-1 w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm"/>
            {overridePrice !== "" && Number(overridePrice) !== listPrice && (
              <p className="text-[11px] text-shAccent mt-1 italic">
                {Number(overridePrice) < listPrice ? "Discount" : "Surcharge"} applied
              </p>
            )}
          </label>
          <label className="block">
            <span className="text-[13px] font-black uppercase tracking-widest text-shTextMuted">Payment</span>
            <select value={method} onChange={(e)=>setMethod(e.target.value)}
                    data-testid="sell-program-method"
                    className="mt-1 w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
              <option value="cash">Cash</option>
              <option value="card">Card</option>
              <option value="venmo">Venmo</option>
              <option value="paypal">PayPal</option>
              <option value="check">Check</option>
              <option value="other">Other</option>
              <option value="complimentary">Complimentary</option>
            </select>
          </label>
        </div>

        <label className="block">
          <span className="text-[13px] font-black uppercase tracking-widest text-shTextMuted">Note <span className="text-gray-600 normal-case">(optional)</span></span>
          <input type="text" value={note} onChange={(e)=>setNote(e.target.value)}
                 data-testid="sell-program-note"
                 className="mt-1 w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm"/>
        </label>

        {selectedProgram && (
          <div className="bg-[var(--sh-card-base)]/60 border border-shBorder rounded p-3 text-[13px]" data-testid="sell-program-summary">
            <p className="font-black uppercase tracking-widest text-shPrimary mb-2">
              <i className="fas fa-receipt mr-1"/>Summary
            </p>
            <p className="text-shTextMuted">
              {selectedProgram.name} · {onlineCourse ? "online course" : `${qty} ${unit}`}
            </p>
            <p className="text-shTextMuted text-[12px] mt-1">
              {onlineCourse
                ? `$${effectivePrice.toFixed(2)} total · gives the dog access to the course (no in-person sessions)`
                : `$${effectivePrice.toFixed(2)} total · $${perEach.toFixed(2)} per ${unit.replace(/s$/, "")}`}
            </p>
          </div>
        )}

        {/* Sprint 110di-61 — Partial-pay toggle for program sales. */}
        {selectedProgram && effectivePrice > 0 && (
          <div className="border-t border-shBorder pt-3">
            <label className="text-[13px] uppercase tracking-widest text-shTextMuted font-black block mb-2">
              <i className="fas fa-cash-register mr-1 text-shPrimary"/>How much is the client paying today?
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={()=>{ setPayMode("full"); setAmountPaid(""); }}
                      data-testid="sell-program-pay-full"
                      className={`p-2 rounded border-2 text-left transition ${payMode==="full" ? "border-shPrimary bg-shPrimary/15 text-shText" : "border-shBorder bg-[var(--sh-card-base)] text-shTextMuted hover:border-shPrimary/50"}`}>
                <div className="text-[12px] font-black uppercase tracking-widest"><i className="fas fa-check-circle mr-1"/>Paid in full</div>
              </button>
              <button type="button" onClick={()=>setPayMode("partial")}
                      data-testid="sell-program-pay-partial"
                      className={`p-2 rounded border-2 text-left transition ${payMode==="partial" ? "border-shAccent bg-shAccent/15 text-shText" : "border-shBorder bg-[var(--sh-card-base)] text-shTextMuted hover:border-shAccent/50"}`}>
                <div className="text-[12px] font-black uppercase tracking-widest"><i className="fas fa-file-invoice-dollar mr-1"/>Partial / on tab</div>
              </button>
            </div>
            {payMode === "partial" && (
              <div className="mt-2 grid grid-cols-3 gap-3 items-end bg-shAccent/5 border border-shAccent/30 rounded p-3" data-testid="sell-program-partial-block">
                <div>
                  <p className="text-[10px] uppercase tracking-widest text-shTextMuted font-black">Total</p>
                  <p className="text-xl font-black text-shText mt-1">${effectivePrice.toFixed(2)}</p>
                </div>
                <div>
                  <label className="text-[10px] uppercase tracking-widest text-shAccent font-black block">Paying today</label>
                  <input type="number" step="0.01" min="0" value={amountPaid}
                         onChange={(e)=>setAmountPaid(e.target.value)}
                         data-testid="sell-program-amount-paid"
                         autoFocus placeholder="$0.00"
                         className="w-full mt-1 bg-[var(--sh-card-base)] border-2 border-shAccent/60 rounded p-2 text-shText text-lg font-black focus:border-shAccent focus:outline-none"/>
                </div>
                <div>
                  <p className="text-[10px] uppercase tracking-widest text-shTextMuted font-black">On tab</p>
                  <p className="text-xl font-black mt-1">
                    <span className={amountPaid === "" ? "text-shTextMuted" : (Number(amountPaid) < effectivePrice ? "text-shAccent" : (Number(amountPaid) > effectivePrice ? "text-shPrimary" : "text-shTextMuted"))}>
                      {amountPaid === "" ? `+$${effectivePrice.toFixed(2)}` : Number(amountPaid) < effectivePrice ? `+$${(effectivePrice - Number(amountPaid)).toFixed(2)}` : Number(amountPaid) > effectivePrice ? `−$${(Number(amountPaid) - effectivePrice).toFixed(2)}` : "$0.00"}
                    </span>
                  </p>
                </div>
              </div>
            )}
          </div>
        )}

        {error && (
          <p className="text-red-400 text-[13px] font-black uppercase tracking-widest" data-testid="sell-program-error">
            <i className="fas fa-circle-exclamation mr-1"/>{error}
          </p>
        )}

        {alreadyEnrolled && (
          <div className="rounded-xl border border-shAccent/50 bg-shAccent/10 p-3 space-y-2" data-testid="sell-program-already-enrolled">
            <p className="text-[12px] font-black uppercase tracking-widest text-shAccent">
              <i className="fas fa-circle-info mr-1.5"/>Already enrolled · nothing charged
            </p>
            <p className="text-[14px] text-shText leading-snug">{alreadyEnrolled.msg}</p>
          </div>
        )}

        <div className="flex gap-2 pt-2">
          <button onClick={onClose} className="flex-1 text-shTextMuted py-3 text-[14px] font-black uppercase tracking-widest">
            Cancel
          </button>
          {alreadyEnrolled ? (
            <button onClick={() => sell(true)} disabled={busy}
                    data-testid="sell-program-confirm-additional"
                    className="flex-1 bg-shAccent text-[#071018] py-3 rounded font-black text-[14px] uppercase tracking-widest disabled:opacity-50">
              {busy ? <><i className="fas fa-circle-notch fa-spin mr-1"/>Selling…</> : <><i className="fas fa-plus mr-1"/>Sell {qty} more anyway</>}
            </button>
          ) : (
            <button onClick={() => sell(false)} disabled={busy || !programId}
                    data-testid="sell-program-confirm"
                    className="flex-1 bg-purple-500 text-shText py-3 rounded font-black text-[14px] uppercase tracking-widest disabled:opacity-50">
              {busy ? <><i className="fas fa-circle-notch fa-spin mr-1"/>Selling…</> : <><i className="fas fa-check mr-1"/>Confirm sale</>}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}



function Modal({ title, children, onClose, maxWidth = "max-w-md" }) {
  return (
    <div className="fixed inset-0 bg-black/80 flex items-end sm:items-center justify-center p-0 sm:p-4 z-50">
      <div className={`bg-[var(--sh-card-base)] border border-shBorder rounded-t-2xl sm:rounded-2xl w-full ${maxWidth} p-5 sm:p-8 shadow-2xl animate-slide-in max-h-[calc(var(--app-height)_-_1rem)] sm:max-h-[calc(var(--app-height)_-_2rem)] overflow-y-auto`}>
        <div className="flex items-center justify-between mb-5 sm:mb-6 sticky top-0 bg-[var(--sh-card-base)] pt-1 -mt-1 z-10">
          <h4 className="text-lg sm:text-xl font-black text-shText uppercase italic tracking-tight pr-3">{title}</h4>
          <button onClick={onClose} className="text-shTextMuted hover:text-shText text-xl shrink-0 p-1 -m-1"><i className="fas fa-times" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

function ReceiptsListModal({ client, onClose, onReprint }) {
  const [receipts, setReceipts] = useState(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    let alive = true;
    api.get(`/clients/${client.id}/receipts`)
      .then(r => { if (alive) setReceipts(r.data || []); })
      .catch(e => { if (alive) setErr(e.response?.data?.detail || "Failed to load receipts"); });
    return () => { alive = false; };
  }, [client.id]);

  return (
    <Modal title={`Receipts · ${client.name}`} onClose={onClose} maxWidth="max-w-lg">
      <div className="space-y-3 max-h-[60vh] overflow-auto" data-testid="receipts-list">
        {err && <p className="text-red-400 text-[15px]">{err}</p>}
        {receipts === null && !err && <p className="text-shTextMuted text-[15px]">Loading…</p>}
        {receipts && receipts.length === 0 && (
          <p className="text-[14px] text-shTextMuted italic">No pack purchases yet. Sales will appear here automatically.</p>
        )}
        {receipts && receipts.map((r, i) => {
          const dt = new Date(r.sold_at);
          const dc = r.totals?.daycare?.qty || 0;
          const tr = r.totals?.training?.qty || 0;
          return (
            <div key={i} data-testid={`receipt-row-${i}`}
                 className="bg-[var(--sh-card-base)] border border-shBorder rounded p-3 hover:border-shSecondary transition">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-[14px] font-black text-shText">{dt.toLocaleDateString()} · {dt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</p>
                  <p className="text-[13px] uppercase tracking-widest text-shTextMuted mt-0.5">
                    {r.line_count} item{r.line_count === 1 ? "" : "s"} · {r.lot_count} pack{r.lot_count === 1 ? "" : "s"} · {r.payment_method} · {r.sold_by}
                  </p>
                  <div className="flex gap-2 mt-1.5 flex-wrap">
                    {dc > 0 && <span className="text-[12px] uppercase tracking-widest font-black text-shPrimary bg-shPrimary/10 px-2 py-0.5 rounded">+{dc} daycare</span>}
                    {tr > 0 && <span className="text-[12px] uppercase tracking-widest font-black text-purple-400 bg-purple-400/10 px-2 py-0.5 rounded">+{tr} training</span>}
                  </div>
                  {r.note && <p className="text-[14px] text-shTextMuted italic mt-1.5 truncate">&ldquo;{r.note}&rdquo;</p>}
                </div>
                <div className="text-right shrink-0">
                  <p className="text-shPrimary text-xl font-black">${r.total_price.toFixed(2)}</p>
                  <button onClick={()=>onReprint(r)} data-testid={`reprint-${i}`}
                          className="mt-1.5 text-[13px] font-black uppercase tracking-widest text-shSecondary hover:text-shText">
                    <i className="fas fa-print mr-1"/>Reprint
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
      <div className="flex justify-end pt-4">
        <button onClick={onClose} className="text-shTextMuted font-black uppercase text-[14px] tracking-widest">Close</button>
      </div>
    </Modal>
  );
}

function ReceiptModal({ data, onClose }) {
  const { client, lines = [], totals = {}, total_price = 0, payment_method = "cash", note = "", sold_by = "", sold_at = "" } = data || {};
  const dc = totals.daycare?.qty || 0;
  const tr = totals.training?.qty || 0;
  const bd = totals.boarding?.qty || 0;
  const ph = totals.photography?.qty || 0;
  const dateStr = sold_at ? new Date(sold_at).toLocaleString() : new Date().toLocaleString();
  const print = () => window.print();

  return (
    <div className="fixed inset-0 bg-black/85 flex items-center justify-center p-4 z-50 print:bg-white print:p-0 print:block" data-testid="pack-receipt">
      <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl w-full max-w-lg shadow-2xl print:shadow-none print:bg-white print:border-0 print:rounded-none print:max-w-none print:w-full">
        {/* Header (hidden in print) */}
        <div className="flex items-center justify-between p-6 border-b border-shBorder print:hidden">
          <h4 className="text-xl font-black text-shText uppercase italic tracking-tight">
            <i className="fas fa-receipt text-shPrimary mr-2"/>Sale Complete
          </h4>
          <button onClick={onClose} className="text-shTextMuted hover:text-shText" data-testid="receipt-close"><i className="fas fa-times"/></button>
        </div>

        {/* Printable receipt body */}
        <div id="pack-receipt-print" className="p-6 text-shText print:text-black print:p-10">
          <div className="border-b border-shBorder pb-4 mb-4 print:border-gray-300">
            <p className="text-[13px] uppercase tracking-widest text-shPrimary print:text-gray-600 font-black">Sit Happens · Receipt</p>
            <h3 className="text-2xl font-black mt-1 uppercase tracking-tight print:text-black">{client?.name}</h3>
            <p className="text-[14px] text-shTextMuted print:text-gray-600 mt-1">{dateStr} · Sold by {sold_by}</p>
          </div>

          <table className="w-full text-[14px]">
            <thead>
              <tr className="text-[12px] uppercase tracking-widest text-shTextMuted print:text-gray-600">
                <th className="text-left font-black pb-2">Item</th>
                <th className="text-right font-black pb-2">Qty</th>
                <th className="text-right font-black pb-2">Each</th>
                <th className="text-right font-black pb-2">Total</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i} className="border-t border-shBorder print:border-gray-300" data-testid={`receipt-line-${i}`}>
                  <td className="py-2.5 font-bold">
                    {l.name}
                    <p className="text-[12px] uppercase tracking-widest text-shTextMuted print:text-gray-600 font-bold">
                      {(l.pack_qty || 0) * l.qty} {l.service_type === "training" ? "training sessions" : l.service_type === "boarding" ? "boarding nights" : l.service_type === "photography" ? "photo sessions" : "daycare credits"}
                    </p>
                  </td>
                  <td className="text-right py-2.5 font-bold">{l.qty}</td>
                  <td className="text-right py-2.5">${l.unit_price.toFixed(2)}</td>
                  <td className="text-right py-2.5 font-black">${l.line_total.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="mt-4 grid grid-cols-2 sm:grid-cols-3 gap-3 text-[15px]">
            {dc > 0 && (
              <div className="bg-[var(--sh-card-base)] border border-shBorder rounded p-3 print:bg-white print:border-gray-300">
                <p className="text-[12px] uppercase tracking-widest text-shTextMuted print:text-gray-600 font-black">Daycare credits added</p>
                <p className="text-shPrimary text-2xl font-black print:text-black">+{dc}</p>
              </div>
            )}
            {tr > 0 && (
              <div className="bg-[var(--sh-card-base)] border border-shBorder rounded p-3 print:bg-white print:border-gray-300">
                <p className="text-[12px] uppercase tracking-widest text-shTextMuted print:text-gray-600 font-black">Training sessions added</p>
                <p className="text-purple-400 text-2xl font-black print:text-black">+{tr}</p>
              </div>
            )}
            {bd > 0 && (
              <div className="bg-[var(--sh-card-base)] border border-shBorder rounded p-3 print:bg-white print:border-gray-300">
                <p className="text-[12px] uppercase tracking-widest text-shTextMuted print:text-gray-600 font-black">Boarding nights added</p>
                <p className="text-shAccent text-2xl font-black print:text-black">+{bd}</p>
              </div>
            )}
            {ph > 0 && (
              <div className="bg-[var(--sh-card-base)] border border-shBorder rounded p-3 print:bg-white print:border-gray-300" data-testid="receipt-photo-sessions">
                <p className="text-[12px] uppercase tracking-widest text-shTextMuted print:text-gray-600 font-black">Photo sessions added</p>
                <p className="text-amber-400 text-2xl font-black print:text-black">+{ph}</p>
              </div>
            )}
          </div>

          <div className="mt-5 border-t-2 border-shPrimary pt-3 flex items-end justify-between print:border-black">
            <div>
              <p className="text-[12px] uppercase tracking-widest text-shTextMuted print:text-gray-600 font-black">Payment · {payment_method}</p>
              <p className="text-[12px] uppercase tracking-widest text-shTextMuted print:text-gray-600 font-black mt-1">Credits never expire</p>
            </div>
            <div className="text-right">
              <p className="text-[12px] uppercase tracking-widest text-shTextMuted print:text-gray-600 font-black">Total charged</p>
              <p className="text-shPrimary text-3xl font-black print:text-black" data-testid="receipt-total">${total_price.toFixed(2)}</p>
            </div>
          </div>

          {note && <p className="mt-4 text-[14px] text-shTextMuted italic print:text-gray-600">Note: {note}</p>}

          <p className="mt-6 text-[13px] text-shTextMuted print:text-gray-600 text-center">
            Sit Happens Dog Training · Daycare · Boarding<br/>
            Thank you for your business!
          </p>
        </div>

        {/* Actions (hidden in print) */}
        <div className="flex justify-end gap-3 p-6 border-t border-shBorder print:hidden">
          <button onClick={onClose} className="text-shTextMuted font-black uppercase text-[14px] tracking-widest" data-testid="receipt-done">Done</button>
          <button onClick={print} data-testid="receipt-print"
                  className="bg-shSecondary text-bgHeader px-8 py-2 rounded font-black text-[14px] uppercase tracking-widest shadow-lg hover:bg-shSecondary/90">
            <i className="fas fa-print mr-2"/>Print Receipt
          </button>
        </div>
      </div>
    </div>
  );
}

export function Input({ label, value, onChange, type="text", color="text-shTextMuted", testId }) {
  return (
    <div>
      <label className={`text-[14px] font-black uppercase tracking-widest ${color}`}>{label}</label>
      <input type={type} value={value ?? ""} onChange={(e)=>onChange(e.target.value)} data-testid={testId}
             className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm focus:border-shSecondary outline-none" />
    </div>
  );
}

export { Modal };

/** Vaccine row inside the quick-add-dog section: date input + optional cert
 *  photo with file-picker, drag-drop, and clipboard paste (Cmd/Ctrl+V) entry
 *  points. Used during the New Client flow so the admin can attach the cert
 *  the moment the client texts/emails it during sign-up. */
function VaccineCertRow({ vaccine, label, dog, setDog, testIdBase }) {
  const photoKey = `${vaccine}_photo`;
  const photo = dog[photoKey] || "";
  const date = dog[vaccine] || "";
  const [err, setErr] = useState("");

  const ingest = async (file) => {
    if (!file) return;
    setErr("");
    try {
      const compressed = await compressImage(file, { maxWidth: 1400, maxHeight: 1400, quality: 0.78 });
      setDog((d) => ({ ...d, [photoKey]: compressed }));
    } catch {
      setErr("Couldn't read that image.");
    }
  };

  const onFile = (e) => ingest(e.target.files?.[0]);
  const onDrop = (e) => {
    e.preventDefault();
    const f = e.dataTransfer.files?.[0];
    if (f) ingest(f);
  };
  const onPasteRow = async (e) => {
    const items = e.clipboardData?.items || [];
    for (const it of items) {
      if (it.kind === "file" && it.type.startsWith("image/")) {
        e.preventDefault();
        ingest(it.getAsFile());
        return;
      }
    }
  };

  return (
    <div className="bg-[var(--sh-card-base)] border border-shBorder rounded p-2"
         onPaste={onPasteRow} onDragOver={(e)=>e.preventDefault()} onDrop={onDrop}
         data-testid={`${testIdBase}-row`}>
      <div className="grid grid-cols-12 gap-2 items-center">
        <div className="col-span-4">
          <p className="text-[13px] font-black text-shTextMuted uppercase tracking-widest">{label}</p>
        </div>
        <div className="col-span-5">
          <input type="date" value={date}
                 onChange={(e)=>setDog({...dog, [vaccine]: e.target.value})}
                 data-testid={`${testIdBase}-input`} style={{colorScheme:"dark"}}
                 className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-1.5 text-shText text-sm" />
        </div>
        <div className="col-span-3 flex justify-end gap-1.5">
          {photo ? (
            <>
              <img src={photo} alt={`${label} cert`} className="h-8 w-8 object-cover rounded border border-shPrimary/40"
                   data-testid={`${testIdBase}-preview`} title="Cert attached"/>
              <button type="button" onClick={()=>setDog((d)=>({...d, [photoKey]: ""}))}
                      data-testid={`${testIdBase}-photo-clear`}
                      className="text-[12px] font-black uppercase tracking-widest text-red-400 hover:text-red-300 px-1">Clear</button>
            </>
          ) : (
            <label className="bg-[var(--sh-card-base)] border border-shBorder rounded px-2 py-1 text-[12px] font-black uppercase tracking-widest text-shTextMuted hover:text-shPrimary hover:border-shPrimary/40 cursor-pointer"
                   data-testid={`${testIdBase}-photo-label`}>
              <i className="fas fa-paperclip mr-1"/>Cert
              <input type="file" accept="image/*" className="hidden" onChange={onFile}
                     data-testid={`${testIdBase}-photo-input`}/>
            </label>
          )}
        </div>
      </div>
      {err && <p className="text-[13px] text-red-400 mt-1 normal-case">{err}</p>}
    </div>
  );
}


// Format ISO timestamp into a friendly "5d ago" / "3h ago" / "Today" label, or
// "Never" if the client has never logged in. Used in the Portal column so admin
// can spot which clients are actually using the app.
function lastLoginLabel(iso) {
  if (!iso) return "Never logged in";
  const t = new Date(iso).getTime();
  if (!t) return "Never logged in";
  const mins = (Date.now() - t) / 60000;
  if (mins < 2) return "Just now";
  if (mins < 60) return `${Math.floor(mins)} min ago`;
  const hrs = mins / 60;
  if (hrs < 24) return `${Math.floor(hrs)}h ago`;
  const days = hrs / 24;
  if (days < 14) return `${Math.floor(days)}d ago`;
  const weeks = days / 7;
  if (weeks < 9) return `${Math.floor(weeks)}w ago`;
  const months = days / 30;
  return `${Math.floor(months)}mo ago`;
}

// Color codes recency: green = active, gray = quiet, red = stale (>90 days).
function lastLoginColor(iso) {
  if (!iso) return "text-shTextMuted";
  const days = (Date.now() - new Date(iso).getTime()) / 86400000;
  if (days < 7) return "text-shPrimary";
  if (days < 30) return "text-shSecondary";
  if (days < 90) return "text-shTextMuted";
  return "text-red-400";
}

// Sprint 110aw — Meet-n-Greet client status pill. Click to advance the
// client through prospect → evaluation_scheduled → evaluated → active /
// rejected. Hidden when the client is already `active`.
function ClientStatusPill({ status, clientId, onChange, owner = true }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const labels = {
    prospect: { text: "Prospect", color: "bg-shAccent/20 text-shAccent border-shAccent/40" },
    evaluation_scheduled: { text: "Eval Scheduled", color: "bg-shSecondary/20 text-shSecondary border-shSecondary/40" },
    evaluated: { text: "Evaluated", color: "bg-purple-500/20 text-purple-400 border-purple-500/40" },
    rejected: { text: "Rejected", color: "bg-red-500/20 text-red-400 border-red-500/40" },
    active: { text: "Active", color: "bg-shPrimary/20 text-shPrimary border-shPrimary/40" },
    // A one-off who came in for a quick service — a real record, but not a
    // family on file until someone converts them.
    walk_in: { text: "Walk-In", color: "bg-orange-500/20 text-orange-300 border-orange-500/40" },
  };
  const meta = labels[status] || labels.prospect;
  const setStatus = async (newStatus) => {
    setBusy(true);
    try {
      await api.post(`/clients/${clientId}/status`, { status: newStatus, note });
      setOpen(false); setNote(""); onChange?.();
    } catch (e) {
      toast.error(e.response?.data?.detail || "Failed to update status");
    } finally { setBusy(false); }
  };
  return (
    <>
      <button onClick={(e)=>{ e.stopPropagation(); setOpen(true); }}
              data-testid={`client-status-pill-${clientId}`}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-widest border mt-1 ${meta.color} hover:opacity-80`}>
        <i className="fas fa-handshake text-[10px]"/>{meta.text}
      </button>
      {open && createPortal((
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-[100]" onClick={()=>setOpen(false)}>
          <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-6 w-full max-w-md shadow-2xl" onClick={(e)=>e.stopPropagation()}
               data-testid="client-status-modal">
            <h4 className="text-lg font-black text-shText uppercase italic mb-2">Update client status</h4>
            <p className="text-[13px] text-shTextMuted mb-3">Current: <strong className="text-shText">{meta.text}</strong></p>
            <textarea value={note} onChange={(e)=>setNote(e.target.value)}
                      placeholder="Optional note (e.g. 'Passed eval — friendly with all sizes')"
                      data-testid="client-status-note"
                      className="block w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm mb-3" rows={2}/>
            <div className="grid grid-cols-1 gap-2">
              {!owner && <p className="text-[12px] text-shTextMuted" data-testid="client-status-owner-note">{status === "rejected"
                ? "A family marked Rejected can only be changed by the owner."
                : "Staff can move a family to Active; other status changes are the owner's."}</p>}
              {["evaluation_scheduled", "evaluated", "active", "rejected", "walk_in"].filter(s => s !== status && (owner || (s === "active" && status !== "rejected"))).map(s => (
                <button key={s} onClick={()=>setStatus(s)} disabled={busy}
                        data-testid={`client-status-set-${s}`}
                        className={`px-3 py-2 rounded font-black text-[12px] uppercase tracking-widest border text-left ${labels[s].color} hover:opacity-80 disabled:opacity-50`}>
                  <i className="fas fa-chevron-right mr-2 text-[10px]"/>{labels[s].text}
                </button>
              ))}
              <button onClick={()=>setOpen(false)} disabled={busy}
                      className="text-shTextMuted hover:text-shText font-black text-[12px] uppercase tracking-widest mt-1 py-2">
                Cancel
              </button>
            </div>
          </div>
        </div>
      ), document.body)}
    </>
  );
}




// ─── Sprint 110dk — Collapse client card action buttons into one popover ────
// Single "MANAGE CLIENT ▾" button that opens a floating menu of every
// secondary admin action. Reduces client-card scroll by ~75%. Color cues
// preserved per item so visual scanning still works.
//
// IMPLEMENTATION NOTE: The menu is rendered via React portal at document.body
// because each client card has `isolation: isolate` (Sprint 110dj) for splatter
// clipping — that traps any z-index inside the card and would hide the
// popover behind the next card in the grid. Portal + fixed positioning
// (computed from the trigger's bounding rect) escapes all stacking contexts.
function ClientActionsMenu({
  clientId, hasPortal,
  onSendClaim, onSetPassword, onSellPack, onSellProgram, onTakePayment,
  onAdjustCredits, onReceipts, onFiles, onLegacy, onPackLots,
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ left: 0, top: 0, width: 0 });
  const triggerRef = useRef(null);
  const menuRef = useRef(null);

  // Recompute position when opened OR when window resizes / scrolls.
  useEffect(() => {
    if (!open) return;
    const reposition = () => {
      const btn = triggerRef.current;
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      // Open downward by default; if it would overflow the viewport, flip up.
      const menuMaxH = 460;
      const spaceBelow = window.innerHeight - r.bottom;
      const openUp = spaceBelow < 320 && r.top > spaceBelow;
      // Menu labels ("Manually set portal password", etc.) don't fit in the
      // trigger button's own width — give the menu a sensible minimum width
      // instead of matching the (narrow) trigger, clamped to the viewport so
      // it never overflows off-screen on mobile.
      const menuWidth = Math.min(Math.max(r.width, 340), window.innerWidth - 16);
      setPos({
        left: Math.min(r.left, window.innerWidth - menuWidth - 8),
        top: openUp ? Math.max(8, r.top - menuMaxH - 8) : r.bottom + 6,
        width: menuWidth,
        openUp,
      });
    };
    reposition();
    const onDocClick = (e) => {
      if (menuRef.current && menuRef.current.contains(e.target)) return;
      if (triggerRef.current && triggerRef.current.contains(e.target)) return;
      setOpen(false);
    };
    const onEsc = (e) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onEsc);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onEsc);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);

  const fire = (fn) => () => { setOpen(false); fn && fn(); };

  const items = [
    { label: hasPortal ? "Send password reset email" : "Send claim account email",
      icon: "fa-envelope", color: "text-shPrimary", onClick: onSendClaim,
      testId: `menu-send-claim-${clientId}` },
    ...(onSetPassword ? [{ label: hasPortal ? "Manually set portal password" : "Manually create portal login",
      icon: "fa-key", color: "text-shSecondary", onClick: onSetPassword,
      testId: `menu-set-password-${clientId}` }] : []),   // owner only (audit #49)
    { divider: true },
    { label: "Sell Credit Pack", icon: "fa-coins", color: "text-shPrimary",
      onClick: onSellPack, testId: `menu-sell-pack-${clientId}` },
    { label: "Sell Training Program", icon: "fa-graduation-cap", color: "text-purple-300",
      onClick: onSellProgram, testId: `menu-sell-program-${clientId}` },
    // Sprint 110di-61 — Take a standalone payment (settle a tab, prepay).
    { label: "Take Payment", icon: "fa-cash-register", color: "text-shPrimary",
      onClick: onTakePayment, testId: `menu-take-payment-${clientId}` },
    { label: "Adjust Credits", icon: "fa-plus-minus", color: "text-shAccent",
      onClick: onAdjustCredits, testId: `menu-adjust-credits-${clientId}` },
    { divider: true },
    { label: "Receipts", icon: "fa-receipt", color: "text-shTextMuted",
      onClick: onReceipts, testId: `menu-receipts-${clientId}` },
    { label: "Files & Practice", icon: "fa-folder-open", color: "text-shSecondary",
      onClick: onFiles, testId: `menu-files-${clientId}` },
    { label: "Client-Specific Pricing", icon: "fa-tag", color: "text-amber-400",
      onClick: onLegacy, testId: `menu-legacy-${clientId}` },
    { label: "View Pack Lots", icon: "fa-layer-group", color: "text-shSecondary",
      onClick: onPackLots, testId: `menu-pack-lots-${clientId}` },
  ];

  const menu = open ? createPortal(
    <div ref={menuRef}
         data-testid={`manage-client-menu-${clientId}`}
         role="menu"
         style={{
           position: "fixed",
           left: pos.left,
           top: pos.top,
           width: pos.width,
           zIndex: 9999,
           // Solid opaque dark fill so the menu is visually distinct from the
           // card behind it (cards have semi-transparent grunge gradients).
           backgroundColor: "#0a1426",
           backgroundImage: "linear-gradient(155deg, rgba(10,20,38,1) 0%, rgba(4,10,22,1) 100%)",
         }}
         className="border-2 border-shSecondary rounded-lg shadow-[0_28px_56px_-12px_rgba(0,0,0,0.95),0_0_28px_rgba(0,174,240,0.45)] overflow-hidden">
      {items.map((it, i) => it.divider ? (
        <div key={`d${i}`} className="h-px bg-shSurfaceRaised" />
      ) : (
        <button key={it.label}
                role="menuitem"
                onClick={fire(it.onClick)}
                data-testid={it.testId}
                className="w-full text-left px-4 py-2.5 flex items-center gap-3 hover:bg-shSecondary/15 transition group">
          <i className={`fas ${it.icon} ${it.color} w-4 text-center`} />
          <span className={`text-[14px] font-black uppercase tracking-widest ${it.color}`}>{it.label}</span>
          <i className="fas fa-chevron-right ml-auto text-[10px] text-gray-600 group-hover:text-shTextMuted transition" />
        </button>
      ))}
    </div>,
    document.body
  ) : null;

  return (
    <div className="mt-2">
      <button ref={triggerRef}
              onClick={()=>setOpen(o=>!o)}
              data-testid={`manage-client-toggle-${clientId}`}
              aria-expanded={open}
              className="w-full bg-[var(--sh-card-base)] border-2 border-shSecondary/60 text-shSecondary py-2.5 rounded text-[15px] font-black uppercase tracking-widest hover:border-shSecondary hover:bg-shSecondary/10 flex items-center justify-center gap-2 transition shadow-[0_0_14px_rgba(0,174,240,0.25)]">
        <i className="fas fa-bars-staggered" />
        Manage Client
        <i className={`fas fa-chevron-${open ? "up" : "down"} text-[12px] transition-transform`} />
      </button>
      {menu}
    </div>
  );
}
