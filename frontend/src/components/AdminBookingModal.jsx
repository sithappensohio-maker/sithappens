import { useEffect, useMemo, useRef, useState } from "react";
import { api, formatErr } from "../lib/api";
import { useAuth } from "../lib/auth";
import { friendsFamilyOn } from "../lib/friendsFamily";
import GuestDogModal from "./GuestDogModal";
import WalkInModal from "./WalkInModal";
import EntitySearchPicker from "./EntitySearchPicker";
import MultiDatePicker from "./MultiDatePicker";
import { useEditLock } from "../lib/useLiveRefresh";
import { todayISO } from "../lib/date";


const fmtUSD = (n) => `$${(Math.max(0, Number(n) || 0)).toFixed(2)}`;
const fmtCredits = (n) => {
  const val = Math.round((Number(n) || 0) * 10) / 10;
  return Number.isInteger(val) ? String(val) : val.toFixed(1);
};

// Real dog photo, with a never-broken fallback. GET /dogs/options deliberately
// omits photo/photos (keeps the search list light); this only ever receives a
// photo once one has been fetched for a dog actually on screen.
function DogAvatarImg({ photo, name, sizeClass }) {
  const initial = (name || "?").trim().charAt(0).toUpperCase() || "?";
  if (photo) {
    return <img src={photo} alt={name || "Dog"} className={`${sizeClass} rounded-full object-cover border border-shBorder shrink-0`} />;
  }
  return (
    <div className={`${sizeClass} rounded-full bg-shPrimary/20 text-shPrimary font-black grid place-items-center border border-shBorder shrink-0`}>
      {initial}
    </div>
  );
}

// Numbered step header for the restyled left-column layout ("Option D").
function StepLabel({ n, text }) {
  return (
    <div className="flex items-center gap-2 mb-3">
      <span className="w-6 h-6 rounded-full bg-shPrimary text-bgHeader font-black text-[12px] grid place-items-center shrink-0">{n}</span>
      <span className="text-[13px] font-black text-shText uppercase tracking-widest">{text}</span>
    </div>
  );
}

export const addDaysISO = (iso, days) => {
  if (!iso || !Number(days)) return "";
  const d = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(d.getTime())) return "";
  d.setDate(d.getDate() + Number(days));
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
};


export const boardTrainProgramDurationDays = (program) => {
  if (!program || program.type !== "board_train") return 0;
  const fmt = program.format || {};
  const count = Number(fmt.count || 0);
  const unit = String(fmt.unit || "").toLowerCase();
  if (count > 0 && ["week", "weeks", "wk", "wks"].includes(unit)) return count * 7;
  if (count > 0 && ["day", "days"].includes(unit)) return count;
  const estimatedWeeks = Number(program.estimated_weeks || 0);
  return estimatedWeeks > 0 ? estimatedWeeks * 7 : 0;
};

export const legacyBoardTrainDurationDays = (service) => {
  const hay = `${service?.slug || ""} ${service?.name || ""}`.toLowerCase().replaceAll("_", " ");
  if (!/board\s*(?:&|and)?\s*train/.test(hay)) return 0;
  const m = hay.match(/\b(\d{1,2})\s*[- ]?\s*(?:week|weeks|wk|wks)\b/);
  if (m) return Number(m[1]) * 7;
  if (/\bper\s+(?:week|wk)\b/.test(hay) || hay.includes("board train week")) return 7;
  return 0;
};

export const resolveBoardTrainSchedule = (service, programs = []) => {
  if (!service) return { isBoardTrain: false, durationDays: 0, program: null };
  const linked = service.package_program_id
    ? (programs || []).find(p => p.id === service.package_program_id) || null
    : null;
  if (linked?.type === "board_train") {
    return {
      isBoardTrain: true,
      durationDays: boardTrainProgramDurationDays(linked),
      program: linked,
    };
  }
  const legacyDays = legacyBoardTrainDurationDays(service);
  return { isBoardTrain: legacyDays > 0, durationDays: legacyDays, program: null };
};

const creditPoolForService = (serviceType) => {
  if (serviceType === "daycare") return { key: "credits", label: "daycare credits" };
  if (serviceType === "training") return { key: "training_credits", label: "training credits" };
  if (serviceType === "boarding") return { key: "boarding_credits", label: "boarding credits" };
  return null;
};

const pluralUnit = (count, label) => {
  const clean = String(label || "units").replace(/s$/, "");
  return `${count} ${Number(count) === 1 ? clean : `${clean}s`}`;
};

const getMultiDogDiscountConfig = (settings, serviceType) => {
  // Daycare/boarding read the configurable multi_dog_discount_core block
  // (default: 50% off — the historical fixed rule). Legacy by_service /
  // additional_dog_rate values stay ignored for these two services; those
  // were the source of weird daycare totals like $47.50.
  if (serviceType === "daycare" || serviceType === "boarding") {
    if (settings && settings.multi_dog_discount_enabled === false) return null;
    const core = (settings?.multi_dog_discount_core || {})[serviceType] || {};
    if (core.enabled === false) return null;
    const value = Number(core.value ?? 50);
    if (!(value > 0)) return null;
    return {
      mode: core.mode === "flat" ? "flat" : "percent",
      value,
      label: core.label || "Additional dog discount",
      source: "settings_core",
    };
  }
  if (!settings) return null;
  const per = settings.multi_dog_discount_by_service || {};
  const svcCfg = per[serviceType];
  if (svcCfg && Object.keys(svcCfg).length > 0) {
    if (!svcCfg.enabled) return null;
    return {
      mode: svcCfg.mode || "percent",
      value: Number(svcCfg.value || 0),
      label: svcCfg.label || "Additional dog discount",
    };
  }
  return null;
};


const calcDiscountAmount = (rawAdditionalDogBase, cfg, additionalDogs) => {
  const raw = Math.max(0, Number(rawAdditionalDogBase) || 0);
  const dogs = Math.max(0, Number(additionalDogs) || 0);
  if (!cfg || raw <= 0 || dogs <= 0) return 0;
  const value = Number(cfg.value || 0);
  if (value <= 0) return 0;
  if ((cfg.mode || "percent") === "flat") return Math.min(raw, value * dogs);
  return raw * (Math.min(100, Math.max(0, value)) / 100);
};

// Quick Check-In picks the service for the operator. An individual client
// price is keyed to ONE exact `services.id`, so picking the catalogue default
// when the client's rate lives on a different service of the same type books
// them onto a service they have no override for — and they ring at full
// price. The resolver is not wrong; the wrong service was chosen before
// pricing ever ran, and checkout cannot repair it because the booking now
// legitimately holds that service's id.
//
// This chooses a service IDENTITY only. What the client pays is still decided
// server-side by resolve_client_price at quote, booking and checkout.
//
//   exactly one override match -> that service
//   none                       -> unchanged: catalogue default, else first
//   more than one              -> choose nothing; the operator must decide
//
// `prices` is GET /clients/{id}/service-prices, keyed by service id.
export function pickCheckInService(services, prices, wantedType) {
  const ofType = (services || []).filter(s => s && s.service_type === wantedType);
  const matches = ofType.filter(
    s => (prices || {})[s.id]?.pricing_source === "client_override");
  if (matches.length === 1) {
    return { serviceId: matches[0].id, reason: "client_override", options: matches };
  }
  if (matches.length > 1) {
    // Never guess between two client-priced services — they can be different
    // amounts, and picking one would silently charge the wrong rate.
    return { serviceId: null, reason: "ambiguous", options: matches };
  }
  const fallback = ofType.find(s => s.is_default) || ofType[0] || null;
  return { serviceId: fallback ? fallback.id : null, reason: "default", options: [] };
}

// What the Exact Service picker should say for one service.
//
// The picker used to hardcode the catalogue `base_price`, so a client with a
// $20 rate on a $30 service saw "Daycare A · daycare · $30.00" in the primary
// control while a separate badge below said $20. The most prominent number in
// the form was the one the client would NOT be charged, which reads as
// "Quick Check-In still brings up the whole price".
//
// Every amount here comes from the server's own resolve_client_price answer
// (`effective_price` / `list_price`). Nothing is computed in React.
export function serviceOptionLabel(svc, prices) {
  const head = `${svc.name} · ${svc.service_type}`;
  const p = prices ? prices[svc.id] : null;
  if (p && p.pricing_source !== "standard"
      && Number(p.effective_price) !== Number(p.list_price)) {
    return `${head} · $${Number(p.effective_price).toFixed(2)} client price `
      + `(standard $${Number(p.list_price).toFixed(2)})`;
  }
  const shown = p ? p.list_price : svc.base_price;
  return `${head} · $${Number(shown || 0).toFixed(2)}`;
}

export default function AdminBookingModal({ defaultCheckIn = false, defaultDate = null, existing = null, presetClientId = null, presetDogId = null, presetServiceType = null, presetNotes = null, onClose, onCreated }) {
  useEditLock(true);
  const [clients, setClients] = useState([]);
  const [dogs, setDogs] = useState([]);
  const [kennels, setKennels] = useState([]);
  const [closedDates, setClosedDates] = useState([]);
  const [clientId, setClientId] = useState(existing?.client_id || presetClientId || "");
  // Booking someone who is not on file yet (a walk-in here for a nail trim)
  // must not mean abandoning this modal to go and create them first.
  const [walkInOpen, setWalkInOpen] = useState(false);
  const [dogId, setDogId] = useState(existing?.dog_id || presetDogId || "");
  // Quick Check-in mode: dog-first selection (the common drop-off flow).
  // Normal booking creation stays client-first.
  const isQuickCheckin = defaultCheckIn && !existing;
  const [serviceType, setServiceType] = useState(existing?.service_type || presetServiceType || "daycare");
  const [serviceId, setServiceId] = useState(existing?.service_id || "");
  const [catalogServices, setCatalogServices] = useState([]);
  const [catalogPrograms, setCatalogPrograms] = useState([]);
  // Per-service effective prices for THIS client, straight from the server's
  // resolve_client_price. Used to pick the right service and to show staff
  // what the client will actually be charged.
  const [clientServicePrices, setClientServicePrices] = useState(null);
  // A pricing lookup that FAILED must never be mistaken for "this client has
  // no special pricing" — that is how someone gets charged the standard rate
  // by accident.
  const [clientPriceError, setClientPriceError] = useState("");
  // Set once the operator picks a service by hand, so auto-selection never
  // fights them afterwards.
  const serviceTouchedRef = useRef(false);
  const [date, setDate] = useState(existing?.date || defaultDate || todayISO());
  const [endDate, setEndDate] = useState(existing?.end_date || "");
  // Multi-date mode: book several non-consecutive days at once (daycare /
  // training / grooming / photography). Not allowed for boarding (spans dates)
  // and not allowed when editing an existing booking.
  const [isMultiDate, setIsMultiDate] = useState(false);
  const [multiDates, setMultiDates] = useState([]);
  const [kennel, setKennel] = useState(existing?.kennel || "");
  // Editing shows what's stored — a blank time stays blank. The 9 to 5 defaults
  // are for a new booking only; saving a note must never invent times (audit #37).
  const [dropoffTime, setDropoffTime] = useState(existing ? (existing.dropoff_time || "") : "09:00");
  const [pickupTime, setPickupTime] = useState(existing ? (existing.pickup_time || "") : "17:00");
  // Distinct appointment time for training/grooming/photography — these are
  // scheduled SLOTS, not drop-off windows. Persisted on the booking as `time`.
  const [appointmentTime, setAppointmentTime] = useState(existing?.time || "");
  const [groomingType, setGroomingType] = useState(existing?.grooming_type || "bath");
  const [notes, setNotes] = useState(existing?.notes || presetNotes || "");
  const [checkInNow, setCheckInNow] = useState(defaultCheckIn);
  const [overrideVaccines, setOverrideVaccines] = useState(false);
  const [overrideCapacity, setOverrideCapacity] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [conflicts, setConflicts] = useState([]);
  const isEdit = !!existing;
  // Sprint 110an — add-ons eligible for the chosen base service type.
  // Re-fetched whenever serviceType changes so the picker stays in sync
  // with the catalog (e.g. admin flips an add-on's "for: boarding" toggle
  // and immediately sees it appear / disappear from the booking modal).
  const [eligibleAddons, setEligibleAddons] = useState([]);
  const [selectedAddonIds, setSelectedAddonIds] = useState([]);

  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState("");
  const [quoteLines, setQuoteLines] = useState([]);
  const [multiDogDiscountSettings, setMultiDogDiscountSettings] = useState({});

  // Sprint 110di-38 — Multi-dog group booking (admin variant).
  // Mirrors the portal wizard pattern: primary dog + extras share the same
  // date / service / dropoff window; per-dog add-ons & notes. Disabled in
  // edit and multi-date modes.
  const [extraDogs, setExtraDogs] = useState([]);
  const clientDogsForGroup = useMemo(
    () => (dogs || []).filter(d => d.owner_id === clientId),
    [dogs, clientId]
  );
  // Friends & family (owner request 2026-09-28): dogs of OTHER families on this
  // booking for the multi-dog discount, one family paying ONE bill. Only with
  // the server's switch on and the permission (lib/friendsFamily); daycare and
  // boarding only.
  const auth = useAuth();
  const ffAllowed = friendsFamilyOn(auth) && ["daycare", "boarding"].includes(serviceType);
  const canAddFamily = !!auth?.can?.("clients_edit");
  const [ffMode, setFfMode] = useState(false);
  const ff = ffMode && ffAllowed;
  const ffRef = useRef(false);
  ffRef.current = ff;
  const [payerId, setPayerId] = useState("");
  const [friendAddOpen, setFriendAddOpen] = useState(false);
  // One-time guest dog (owner request 2026-11-26): an extra dog that came
  // along with a family on file. Offered only while checking in now — the
  // desk's "no vaccine records" confirmation covers today's visit only.
  const [guestAddOpen, setGuestAddOpen] = useState(false);
  const canGuest = canAddFamily && !!clientId && !!dogId && checkInNow && !existing;
  // Reset extras whenever client changes — selecting a new owner means the
  // dog list changes and any previously-picked extras may not belong to
  // them anymore. (A friends & family booking keeps its friends' dogs.)
  useEffect(() => { if (!ffRef.current) setExtraDogs([]); }, [clientId]);
  useEffect(() => {
    if (ff) return;
    setExtraDogs(prev => {
      const own = prev.filter(e => dogs.find(d => d.id === e.dog_id)?.owner_id === clientId);
      return own.length === prev.length ? prev : own;
    });
    setPayerId("");
  }, [ff, clientId, dogs]);

  // Keep group booking selections impossible to double-count. When the primary
  // dog changes, or an older browser state contains the same dog twice, remove
  // duplicates so estimate math stays obvious and correct.
  useEffect(() => {
    setExtraDogs(prev => {
      const seen = new Set([dogId].filter(Boolean));
      const cleaned = [];
      for (const row of prev || []) {
        if (!row?.dog_id || seen.has(row.dog_id)) continue;
        seen.add(row.dog_id);
        cleaned.push(row);
      }
      return cleaned.length === (prev || []).length ? prev : cleaned;
    });
  }, [dogId]);

  const addExtraDog = () => {
    const used = new Set([dogId, ...extraDogs.map(e => e.dog_id)]);
    const next = clientDogsForGroup.find(d => !used.has(d.id));
    if (!next) return;
    setExtraDogs([...extraDogs, { dog_id: next.id, addon_service_ids: [], notes: "" }]);
  };
  const removeExtraDog = (idx) => setExtraDogs(extraDogs.filter((_, i) => i !== idx));
  const updateExtraDog = (idx, patch) =>
    setExtraDogs(extraDogs.map((e, i) => i === idx ? { ...e, ...patch } : e));
  const toggleExtraAddon = (idx, addonId) => {
    const cur = extraDogs[idx].addon_service_ids || [];
    const next = cur.includes(addonId) ? cur.filter(x => x !== addonId) : [...cur, addonId];
    updateExtraDog(idx, { addon_service_ids: next });
  };

  // Real dog photos (the one new feature besides the restyle). Cached per
  // dog_id with a ref so switching back to an already-fetched dog never
  // re-hits the network.
  const [dogPhotos, setDogPhotos] = useState({});
  const fetchedPhotoIdsRef = useRef(new Set());
  const unmountedRef = useRef(false);
  // React 18 StrictMode (frontend/src/index.js) mounts every component once,
  // tears it down, then mounts it again, purely in dev. A ref flipped true
  // only in the cleanup and never reset on (re)mount stays stuck true
  // forever after that dance, silently dropping every setState this guard
  // protects for the rest of the component's real life.
  useEffect(() => { unmountedRef.current = false; return () => { unmountedRef.current = true; }; }, []);

  useEffect(() => {
    (async () => {
      try {
        const [cRes, dRes, sRes, svcRes, progRes] = await Promise.all([
          api.get("/clients/options"),
          api.get("/dogs/options"),
          // The public variant, not the gated admin one — this modal reads
          // only operational fields (kennels, closed dates, booking rules,
          // multi-dog-discount config), and /settings/public already
          // whitelists every one of them. /settings itself needs the real
          // Settings-page "settings" permission, which front-line staff
          // (front desk, daycare/boarding staff, even a manager) don't hold
          // by default — gating THIS read behind it broke every one of
          // them straight through the shared Promise.all below, with no
          // dog/client list at all even though those two calls succeeded.
          api.get("/settings/public"),
          api.get("/services"),
          // Program Studio carries the authoritative 1/2/3-week Board & Train
          // duration. Keep the rest of Quick Check-In usable if this optional
          // read fails; a linked service will then fail closed below instead
          // of being treated as a one-hour appointment.
          api.get("/programs").catch(() => ({ data: [] })),
        ]);
        // Lightweight option endpoints avoid loading setup/waiver/history
        // decoration into a booking modal. They remain capped, so a preset/existing
        // client or dog that
        // falls outside the returned window must still resolve, otherwise the
        // controlled selects silently drift to the first option and the
        // booking lands on the WRONG client.
        let clientRows = cRes.data;
        let dogRows = dRes.data;
        const wantClient = existing?.client_id || presetClientId;
        if (wantClient && !clientRows.some(c => c.id === wantClient)) {
          try { const one = await api.get(`/clients/${wantClient}`); if (one.data?.id) clientRows = [one.data, ...clientRows]; } catch { /* keep list as-is */ }
        }
        const wantDog = existing?.dog_id || presetDogId;
        if (wantDog && !dogRows.some(d => d.id === wantDog)) {
          try { const one = await api.get(`/dogs/${wantDog}`); if (one.data?.id) dogRows = [one.data, ...dogRows]; } catch { /* keep list as-is */ }
        }
        setClients(clientRows);
        setDogs(dogRows);
        // A Photo Special's Portrait Session is only booked from Photo Specials.
        const activeBaseServices = (Array.isArray(svcRes.data) ? svcRes.data : []).filter(s => s.active !== false && !s.is_addon && !s.photo_special_only && !s.video_session_only);
        setCatalogServices(activeBaseServices);
        setCatalogPrograms(Array.isArray(progRes.data) ? progRes.data : []);
        if (existing?.service_id) {
          const chosen = activeBaseServices.find(s => s.id === existing.service_id);
          if (chosen) { setServiceId(chosen.id); setServiceType(chosen.service_type); }
        } else if (!existing?.service_id) {
          const wantedType = existing?.service_type || presetServiceType || "daycare";
          const chosen = activeBaseServices.find(s => s.service_type === wantedType && s.is_default)
            || activeBaseServices.find(s => s.service_type === wantedType);
          if (chosen) { setServiceId(chosen.id); setServiceType(chosen.service_type); }
        }
        setKennels(sRes.data.kennels || []);
        setClosedDates(Array.isArray(sRes.data?.closed_dates) ? sRes.data.closed_dates : []);
        if (!existing) {
          const cutoff = sRes.data?.booking_rules?.boarding_free_pickup_cutoff;
          if (/^\d{2}:\d{2}$/.test(cutoff || "")) setPickupTime(cutoff);
        }
        setMultiDogDiscountSettings({
          multi_dog_discount_enabled: sRes.data?.multi_dog_discount_enabled,
          multi_dog_discount_mode: sRes.data?.multi_dog_discount_mode || "percent",
          multi_dog_discount_value: Number(sRes.data?.multi_dog_discount_value ?? 50),
          multi_dog_discount_label: sRes.data?.multi_dog_discount_label || "Additional dog discount",
          multi_dog_discount_by_service: sRes.data?.multi_dog_discount_by_service || {},
          multi_dog_discount_core: sRes.data?.multi_dog_discount_core || {},
        });
        if (!existing && !presetClientId && !presetDogId) {
          if (isQuickCheckin) {
            // Pre-select the first dog and its owner so the form is ready to submit.
            const firstDog = (dRes.data || []).find(d => d.owner_id);
            if (firstDog) {
              setDogId(firstDog.id);
              setClientId(firstDog.owner_id);
            }
          } else if (cRes.data[0]) {
            setClientId(cRes.data[0].id);
          }
        }
      } catch (e) { setErr(formatErr(e.response?.data?.detail)); }
    })();
  }, [existing, isQuickCheckin, presetClientId, presetDogId, presetServiceType]);

  // Auto-detect conflicts when dog/date/client change. Keyed on clientId so
  // when the user switches clients (which auto-resets dogId via clientDogs),
  // the effect reliably re-fires once dogId stabilises.
  useEffect(() => {
    if (!dogId || !date) { setConflicts([]); return; }
    const t = setTimeout(async () => {
      try {
        const { data } = await api.get("/bookings/conflicts", { params: { dog_id: dogId, date_str: date } });
        setConflicts((data.conflicts || []).filter(c => c.id !== existing?.id));
      } catch { setConflicts([]); }
    }, 250);
    return () => clearTimeout(t);
  }, [clientId, dogId, date, existing]);

  const clientDogs = useMemo(() => dogs.filter(d => d.owner_id === clientId), [dogs, clientId]);
  useEffect(() => {
    // In normal mode, auto-pick the first dog when client changes.
    // In quick-checkin mode, the dog dropdown drives clientId so we skip this.
    if (!isQuickCheckin && clientDogs.length && !clientDogs.find(d => d.id === dogId)) {
      setDogId(clientDogs[0].id);
    }
  }, [clientDogs, dogId, isQuickCheckin]);

  // Quick check-in: sorted "all dogs" list with owner name embedded so the
  // admin can find dogs faster (most relevant to drop-off workflows).
  const allDogsSorted = useMemo(() => {
    const byName = [...dogs].filter(d => d.owner_id).sort((a, b) =>
      (a.name || "").localeCompare(b.name || "", undefined, { sensitivity: "base" })
    );
    const clientMap = Object.fromEntries(clients.map(c => [c.id, c]));
    return byName.map(d => ({
      ...d,
      ownerLabel: clientMap[d.owner_id]?.name || "—",
    }));
  }, [dogs, clients]);

  // EntitySearchPicker item lists — plain data, no JSX. Quick Check-in's dog
  // picker (any dog, owner shown) and the scheduled flow's client/dog pair
  // (client: any client, no photo; dog: scoped to that one client, real photo).
  const dogPickerItems = useMemo(() => allDogsSorted.map(d => ({
    id: d.id,
    primaryLabel: d.name,
    secondaryLabel: `${d.breed || "—"} · ${d.ownerLabel}`,
    searchText: `${d.name || ""} ${d.breed || ""} ${d.ownerLabel || ""}`,
  })), [allDogsSorted]);
  const clientPickerItems = useMemo(() => clients.map(c => ({
    id: c.id,
    primaryLabel: c.name,
    secondaryLabel: `${c.credits ?? 0} credits`,
  })), [clients]);
  const clientDogPickerItems = useMemo(() => clientDogs.map(d => ({
    id: d.id,
    primaryLabel: d.name,
    secondaryLabel: d.breed || "—",
  })), [clientDogs]);

  // Lazily fetch the real photo for any dog actually on screen (the primary
  // dog, plus any extra/friend dogs in a group booking). The capped
  // /dogs/options list never carries photo data (see routes.py projection) —
  // GET /dogs/{id} does, and this file already uses that exact backfill call
  // elsewhere. A dog row already carrying a `photo` key (e.g. backfilled at
  // load, or handed back by WalkInModal) is used as-is, no extra request.
  // Guarded only against real unmount — NOT against this effect's own deps
  // changing (extraDogs gets a fresh [] identity on an unrelated client
  // change, which must never cancel an already-in-flight photo fetch).
  useEffect(() => {
    const ids = [...new Set([dogId, ...extraDogs.map(e => e.dog_id)].filter(Boolean))];
    const need = ids.filter(id => !fetchedPhotoIdsRef.current.has(id));
    if (!need.length) return;
    need.forEach(id => fetchedPhotoIdsRef.current.add(id));
    (async () => {
      for (const id of need) {
        const row = dogs.find(d => d.id === id);
        if (row && Object.prototype.hasOwnProperty.call(row, "photo")) {
          if (!unmountedRef.current) setDogPhotos(prev => ({ ...prev, [id]: row.photo || "" }));
          continue;
        }
        try {
          const { data } = await api.get(`/dogs/${id}`);
          if (!unmountedRef.current) setDogPhotos(prev => ({ ...prev, [id]: data?.photo || "" }));
        } catch {
          if (!unmountedRef.current) setDogPhotos(prev => ({ ...prev, [id]: "" }));
        }
      }
    })();
  }, [dogId, extraDogs, dogs]);

  const selectedClient = useMemo(() => clients.find(c => c.id === clientId) || null, [clients, clientId]);
  // Friends & family: the families with a dog on this booking, and who pays
  // (one of them — the server refuses a payer with no dog on the booking).
  const familyName = (cid) => clients.find(c => c.id === cid)?.name || "—";
  const ffFamilies = ff
    ? [...new Set([dogId, ...extraDogs.map(e => e.dog_id)].map(id => dogs.find(d => d.id === id)?.owner_id).filter(Boolean))]
    : [];
  const ffMixed = ffFamilies.length > 1;
  const ffPayer = ffFamilies.includes(payerId) ? payerId
    : ffFamilies.includes(clientId) ? clientId : (ffFamilies[0] || clientId);
  const ffBooking = ffMixed && !isMultiDate;   // what submit books as friends & family
  // Whose prices apply: the paying family's, on a friends & family booking.
  const pricingClientId = ffBooking ? ffPayer : clientId;
  const ffUsed = new Set([dogId, ...extraDogs.map(e => e.dog_id)]);
  const addFriendDog = (id) => setExtraDogs(prev => (prev.some(e => e.dog_id === id) || id === dogId
    ? prev : [...prev, { dog_id: id, addon_service_ids: [], notes: "" }]));
  const selectedCatalogService = useMemo(
    () => catalogServices.find(s => s.id === serviceId) || null,
    [catalogServices, serviceId]
  );
  // Board & Train stays remain service_type=training for pricing/credits, but
  // their linked Program Studio record owns the residential duration. Do NOT
  // key this off service_type: that is exactly why they were rendered as
  // one-hour training appointments before.
  const boardTrainSchedule = useMemo(
    () => resolveBoardTrainSchedule(selectedCatalogService, catalogPrograms),
    [selectedCatalogService, catalogPrograms]
  );
  const boardTrainDurationDays = Number(boardTrainSchedule.durationDays || 0);
  const isBoardTrainStay = boardTrainSchedule.isBoardTrain;
  const isDateSpanService = serviceType === "boarding" || isBoardTrainStay;

  // Dog-first check-in resolves the owner at runtime, but GET /clients is
  // capped (1,000 rows against many more clients on file), so the owner of the
  // dog just picked is frequently NOT in the loaded window and the Client
  // readout showed "—". The file already back-fills an out-of-window client
  // for `existing`/`presetClientId` at load; do the same for one chosen during
  // the session, and fold it into the SAME `clients` state so nothing is
  // duplicated and every consumer (readout, dog labels, credits) agrees.
  useEffect(() => {
    if (!clientId || clients.some(c => c.id === clientId)) return;
    let cancelled = false;
    api.get(`/clients/${clientId}`)
      .then(({ data }) => {
        if (cancelled || !data?.id) return;
        setClients(prev => (prev.some(c => c.id === data.id) ? prev : [data, ...prev]));
      })
      .catch(() => { /* readout falls back to the dash it already showed */ });
    return () => { cancelled = true; };
  }, [clientId, clients]);

  // What does THIS client actually pay for each service? Needed wherever the
  // Admin is knowingly booking for a specific existing client — the scheduled
  // flow showed the same misleading catalogue price the check-in flow did.
  // (On a friends & family booking: the family paying for it.)
  useEffect(() => {
    if (!pricingClientId) { setClientServicePrices(null); setClientPriceError(""); return; }
    let cancelled = false;
    setClientServicePrices(null);
    setClientPriceError("");
    api.get(`/clients/${pricingClientId}/service-prices`)
      .then(({ data }) => {
        if (cancelled) return;
        setClientServicePrices(data?.prices || {});
        setClientPriceError("");
      })
      .catch((e) => {
        if (cancelled) return;
        // Deliberately NOT {}: an empty map would look exactly like "no
        // overrides exist" and would quietly present standard prices.
        setClientServicePrices(null);
        setClientPriceError(
          formatErr(e?.response?.data?.detail) || "Could not load this client's pricing.");
      });
    return () => { cancelled = true; };
  }, [pricingClientId]);

  // ...and once we know, select the service that carries their price.
  useEffect(() => {
    if (!isQuickCheckin || !clientServicePrices || serviceTouchedRef.current) return;
    if (!catalogServices.length) return;
    const pick = pickCheckInService(catalogServices, clientServicePrices, serviceType);
    if (pick.reason === "ambiguous") { setServiceId(""); return; }
    if (pick.serviceId && pick.serviceId !== serviceId) setServiceId(pick.serviceId);
  }, [isQuickCheckin, clientServicePrices, catalogServices, serviceType]);  // eslint-disable-line react-hooks/exhaustive-deps

  // What the picker is telling the operator right now. Quick Check-In only:
  // the scheduled flow shows truthful prices but does not auto-pick a service.
  const checkInPricing = useMemo(() => {
    if (!isQuickCheckin || !clientServicePrices) return null;
    const pick = pickCheckInService(catalogServices, clientServicePrices, serviceType);
    const selected = serviceId ? clientServicePrices[serviceId] : null;
    return {
      pick,
      selected,
      // an override exists for this service type, but not for what is selected
      mismatch: pick.options.length > 0 && pick.reason !== "ambiguous"
        && selected?.pricing_source !== "client_override",
    };
  }, [isQuickCheckin, clientServicePrices, catalogServices, serviceType, serviceId]);
  const selectedDog = dogs.find(d => d.id === dogId);
  const rabies = selectedDog?.vaccines?.rabies || "";
  const rabiesOk = rabies && rabies >= todayISO();

  // A Board & Train package owns its stay length. Changing the start date or
  // switching between 1/2/3-week programs immediately recomputes pickup so
  // Quick Check-In cannot accidentally submit a one-day training appointment.
  useEffect(() => {
    if (!isBoardTrainStay || !date || boardTrainDurationDays <= 0) return;
    // Editing a stay that hasn't moved keeps its own pickup date (the program's
    // length may have changed since it was booked) — audit #37.
    if (isEdit && existing?.end_date && date === existing.date) {
      if (endDate !== existing.end_date) setEndDate(existing.end_date);
      return;
    }
    const computed = addDaysISO(date, boardTrainDurationDays);
    if (computed && computed !== endDate) setEndDate(computed);
    if (appointmentTime) setAppointmentTime("");
  }, [isBoardTrainStay, boardTrainDurationDays, date]); // eslint-disable-line react-hooks/exhaustive-deps

  // Force-off multi-date for any spanning stay (ordinary boarding OR Board &
  // Train) and when editing (you edit a single booking at a time).
  useEffect(() => {
    if (isDateSpanService || isEdit) {
      setIsMultiDate(false);
    }
  }, [isDateSpanService, isEdit]);

  // Re-load eligible add-ons whenever the base service type changes.
  useEffect(() => {
    if (isEdit) return; // editing doesn't re-attach add-ons (do it via the booking detail)
    let cancelled = false;
    (async () => {
      try {
        const { data } = await api.get("/services/addons", { params: { for: serviceType } });
        if (!cancelled) {
          setEligibleAddons(data || []);
          // Drop selections that no longer apply (e.g. switched daycare → boarding)
          setSelectedAddonIds(prev => prev.filter(id => (data || []).some(a => a.id === id)));
        }
      } catch {
        if (!cancelled) setEligibleAddons([]);
      }
    })();
    return () => { cancelled = true; };
  }, [serviceType, isEdit]);

  // Admin-facing live estimate. Uses the same backend /pricing/quote
  // endpoint that powers the client portal so admin-created bookings do not
  // silently use different math. Read-only: does not create bookings or spend credits.
  useEffect(() => {
    if (isEdit) {
      setQuoteLines([]);
      setQuoteError("");
      setQuoteLoading(false);
      return;
    }

    const primaryDog = dogs.find(d => d.id === dogId);
    const hasOneDate = !!date;
    const datesToQuote = isMultiDate ? [...multiDates].sort() : (hasOneDate ? [date] : []);

    if (!dogId || !serviceType || datesToQuote.length === 0) {
      setQuoteLines([]);
      setQuoteError("");
      setQuoteLoading(false);
      return;
    }

    if (isDateSpanService) {
      if (!endDate) {
        setQuoteLines([]);
        setQuoteError(isBoardTrainStay ? "Board & Train duration is unavailable." : "Pick a pickup date to see the boarding estimate.");
        setQuoteLoading(false);
        return;
      }
      if (endDate <= date) {
        setQuoteLines([]);
        setQuoteError(isBoardTrainStay ? "Board & Train must span at least one day." : "Pickup date must be after the drop-off date to calculate boarding nights.");
        setQuoteLoading(false);
        return;
      }
    }

    const dogRows = [
      {
        dog_id: dogId,
        dog_name: primaryDog?.name || "Selected dog",
        addon_service_ids: selectedAddonIds,
      },
      ...extraDogs
        .filter(e => e?.dog_id)
        .map(e => ({
          dog_id: e.dog_id,
          dog_name: dogs.find(d => d.id === e.dog_id)?.name || "Extra dog",
          addon_service_ids: e.addon_service_ids || [],
        })),
    ];

    let cancelled = false;
    setQuoteLoading(true);
    setQuoteError("");

    Promise.all(
      dogRows.flatMap(row =>
        datesToQuote.map(d =>
          api.post("/pricing/quote", {
            service_type: serviceType,
            service_id: serviceId || undefined,
            date: d,
            end_date: isDateSpanService ? endDate : null,
            ...(ffBooking ? { client_id: ffPayer } : { dog_id: row.dog_id }),
            dropoff_time: isDateSpanService ? (dropoffTime || undefined) : undefined,
            pickup_time: isDateSpanService ? (pickupTime || undefined) : undefined,
            addon_service_ids: row.addon_service_ids || [],
          }).then(({ data }) => ({
            dog_id: row.dog_id,
            dog_name: row.dog_name,
            date: d,
            quote: data || {},
          }))
        )
      )
    )
      .then(lines => {
        if (!cancelled) setQuoteLines(lines || []);
      })
      .catch(e => {
        if (!cancelled) {
          setQuoteLines([]);
          setQuoteError(formatErr(e.response?.data?.detail) || "Estimate unavailable. Check service pricing setup.");
        }
      })
      .finally(() => {
        if (!cancelled) setQuoteLoading(false);
      });

    return () => { cancelled = true; };
  }, [
    isEdit,
    dogId,
    serviceType,
    serviceId,
    date,
    endDate,
    dropoffTime,
    pickupTime,
    isMultiDate,
    multiDates,
    selectedAddonIds,
    extraDogs,
    dogs,
    isDateSpanService,
    isBoardTrainStay,
    ffBooking,
    ffPayer,
  ]);

  const quoteSummary = useMemo(() => {
    if (!quoteLines.length) return null;
    const rawTotal = quoteLines.reduce((sum, l) => sum + Number(l.quote?.estimated_price || 0), 0);
    const baseTotal = quoteLines.reduce((sum, l) => sum + Number(l.quote?.base_estimated_price || 0), 0);
    const addonTotal = quoteLines.reduce((sum, l) => sum + Number(l.quote?.add_on_total || 0), 0);
    const units = quoteLines.reduce((sum, l) => sum + Number(l.quote?.billable_units || 0), 0);
    const unitLabel = quoteLines[0]?.quote?.unit_label || (serviceType === "boarding" ? "nights" : "visits");
    const serviceName = quoteLines[0]?.quote?.service_name || serviceType;
    // No prepaid credits on a friends & family visit (first release).
    const pool = ffBooking ? null : creditPoolForService(serviceType);
    const creditsAvailable = pool && selectedClient ? Number(selectedClient[pool.key] || 0) : 0;
    const preferredRateApplied = quoteLines.some(l => !!l.quote?.preferred_rate_applied);
    const unitPrice = Number(quoteLines[0]?.quote?.unit_price || 0);
    const listUnitPrice = Number(quoteLines[0]?.quote?.list_unit_price || unitPrice);

    // Admin creates grouped bookings as one row per dog. For daycare/boarding,
    // the display must ignore any stale per-dog quote rows or old service
    // `additional_dog_rate` values. Use the highest normal per-dog base as the
    // reference rate, then apply 50% off that reference to each additional dog.
    // Example: two daycare dogs at $30/day => base $60, discount $15, total $45.
    const coreMultiDogService = serviceType === "daycare" || serviceType === "boarding";
    const uniqueDogIds = [...new Set(quoteLines.map(l => l.dog_id).filter(Boolean))];
    const additionalDogCount = coreMultiDogService ? Math.max(0, uniqueDogIds.length - 1) : 0;
    let standardBaseTotal = baseTotal;
    let additionalDogBase = 0;
    if (coreMultiDogService && uniqueDogIds.length > 1) {
      const baseByDog = uniqueDogIds.map(id =>
        quoteLines
          .filter(l => l.dog_id === id)
          .reduce((sum, l) => sum + Number(l.quote?.base_estimated_price || 0), 0)
      );
      const referenceDogBase = Math.max(...baseByDog, 0);
      if (referenceDogBase > 0) {
        standardBaseTotal = referenceDogBase * uniqueDogIds.length;
        additionalDogBase = referenceDogBase * additionalDogCount;
      }
    }
    const mdCfg = getMultiDogDiscountConfig(multiDogDiscountSettings, serviceType);
    const multiDogDiscountAmount = calcDiscountAmount(additionalDogBase, mdCfg, additionalDogCount);
    const total = Math.max(0, standardBaseTotal + addonTotal - multiDogDiscountAmount);
    const unitsForFirstDog = coreMultiDogService
      ? quoteLines
          .filter(l => l.dog_id === uniqueDogIds[0])
          .reduce((sum, l) => sum + Number(l.quote?.billable_units || 0), 0)
      : 0;
    // Boarding pickup after the checkout time bills one full daycare day per
    // dog — already inside each row's base_estimated_price; surfaced so the
    // breakdown can say so instead of showing an inflated-looking base.
    const latePickupFeePerDog = Number(quoteLines[0]?.quote?.late_pickup_daycare_fee || 0);
    // Display units PER DOG (the summed billable_units across dogs read as
    // nonsense, e.g. "4 boarding days" for a 2-dog 2-night stay).
    const dogCount = Math.max(1, uniqueDogIds.length);
    const displayUnits = coreMultiDogService && dogCount > 1 ? unitsForFirstDog : units;
    const creditUnitsRequired = pool
      ? (coreMultiDogService
          ? unitsForFirstDog * (1 + 0.5 * additionalDogCount)
          : quoteLines.reduce((sum, l) => sum + Number(l.quote?.credit_units_required || 0), 0))
      : 0;
    const creditsApplied = Math.min(creditsAvailable, creditUnitsRequired);
    const creditsRemainingAfter = Math.max(0, creditsAvailable - creditsApplied);
    const creditShortfall = Math.max(0, creditUnitsRequired - creditsApplied);
    const cashDue = Math.max(0, total - (creditsApplied * unitPrice));
    const coveredByCredits = !!pool && creditUnitsRequired > 0 && creditShortfall <= 0.0001 && addonTotal <= 0.0001;

    return {
      total, rawTotal, baseTotal: standardBaseTotal, addonTotal, units, unitLabel, creditUnitsRequired, serviceName, pool, creditsAvailable,
      creditsApplied, creditsRemainingAfter, creditShortfall, cashDue, coveredByCredits,
      preferredRateApplied, unitPrice, listUnitPrice,
      additionalDogBase, additionalDogCount,
      multiDogDiscountAmount,
      multiDogDiscountLabel: mdCfg?.label || "Additional dog discount",
      latePickupFeePerDog, dogCount, displayUnits,
    };
  }, [quoteLines, serviceType, selectedClient, multiDogDiscountSettings, ffBooking]);

  const submit = async () => {
    setErr("");
    if (!dogId) { setErr("Pick a dog"); return; }
    if (isBoardTrainStay && boardTrainDurationDays <= 0) {
      setErr("Board & Train duration is unavailable. Refresh and verify the linked Program Studio duration before check-in.");
      return;
    }
    if (isMultiDate && !isEdit) {
      if (multiDates.length === 0) { setErr("Pick at least one date"); return; }
      setSaving(true);
      try {
        const { data } = await api.post("/bookings/multi-dates", {
          dog_id: dogId,
          dates: multiDates,
          service_type: serviceType,
          service_id: serviceId || undefined,
          grooming_type: serviceType === "grooming" ? groomingType : null,
          time: ["training", "grooming", "photography"].includes(serviceType) && !isBoardTrainStay ? (appointmentTime || "") : "",
          notes,
          override_capacity: overrideCapacity,
          override_vaccines: overrideVaccines,
          addon_service_ids: selectedAddonIds,
        });
        const c = data.created?.length || 0;
        const s = data.skipped?.length || 0;
        if (c === 0) {
          setErr(`No bookings created — all ${s} day(s) were skipped (${(data.skipped || []).map(x => `${x.date}: ${x.reason}`).join("; ")})`);
          setSaving(false);
          return;
        }
        onCreated?.({
          summary: `${c} booking${c===1?"":"s"} created${s ? `, ${s} skipped` : ""}`,
          skipped: data.skipped,
        });
        onClose();
      } catch (e) { setErr(formatErr(e.response?.data?.detail) || "Save failed"); }
      setSaving(false);
      return;
    }
    if (isDateSpanService && endDate && endDate <= date) { setErr("End date must be after start date"); return; }
    setSaving(true);
    try {
      if (isEdit) {
        await api.patch(`/bookings/${existing.id}`, {
          notes,
          date,
          end_date: isDateSpanService ? (endDate || date) : null,
          kennel: serviceType === "boarding" ? kennel : (existing.kennel || ""),   // a Kennel Board spot stays put
          dropoff_time: dropoffTime || "",
          pickup_time: pickupTime || "",
          time: ["training", "grooming", "photography"].includes(serviceType) && !isBoardTrainStay ? (appointmentTime || "") : "",
        });
        onCreated?.();
      } else {
        const body = {
          dog_id: dogId,
          date,
          end_date: isDateSpanService ? (endDate || date) : null,
          service_type: serviceType,
          service_id: serviceId || undefined,
          grooming_type: serviceType === "grooming" ? groomingType : null,
          kennel: serviceType === "boarding" ? kennel : "",
          dropoff_time: dropoffTime || "",
          pickup_time: pickupTime || "",
          time: ["training", "grooming", "photography"].includes(serviceType) && !isBoardTrainStay ? (appointmentTime || "") : "",
          notes,
          override_vaccines: overrideVaccines,
          override_capacity: overrideCapacity,
          check_in_now: checkInNow,
          addon_service_ids: selectedAddonIds,
        };
        // Sprint 110di-38 — Group booking branch. When admin has added extra
        // dogs to this transaction, hit /bookings/group so all rows share a
        // group_id and any per-dog failure rolls back atomically. The legacy
        // single-dog path below stays untouched for the common case.
        if (extraDogs.length > 0) {
          const groupBody = {
            dogs: [
              { dog_id: dogId, addon_service_ids: selectedAddonIds, notes: "" },   // (the group note, below, goes to the family's dogs)
              ...extraDogs.map(e => ({
                dog_id: e.dog_id,
                addon_service_ids: e.addon_service_ids || [],
                notes: e.notes || "",
              })),
            ],
            date,
            end_date: isDateSpanService ? (endDate || date) : null,
            service_type: serviceType,
            service_id: serviceId || undefined,
            grooming_type: serviceType === "grooming" ? groomingType : null,
            dropoff_time: dropoffTime || "",
            pickup_time: pickupTime || "",
            time: ["training", "grooming", "photography"].includes(serviceType) && !isBoardTrainStay ? (appointmentTime || "") : "",
            notes,
            override_vaccines: overrideVaccines,
            override_capacity: overrideCapacity,
            check_in_now: checkInNow,
            ...(ffMixed ? { payer_client_id: ffPayer } : {}),
          };
          await api.post("/bookings/group", groupBody);
          onCreated?.();
        } else {
          const { data } = await api.post("/bookings", body);
          onCreated?.(data);
        }
      }
      onClose();
    } catch (e) { setErr(formatErr(e.response?.data?.detail) || "Save failed"); }
    setSaving(false);
  };

  // Shared by the Step 2 service tiles — identical to the old dropdown's
  // onChange, just callable from a click instead of a select's change event.
  const selectServiceById = (id) => {
    const svc = catalogServices.find(s => s.id === id);
    serviceTouchedRef.current = true;
    setServiceId(id);
    if (svc) {
      setServiceType(svc.service_type);
      if (svc.service_type === "grooming") {
        const marker = `${svc.slug || ""} ${svc.name || ""}`.toLowerCase();
        setGroomingType(marker.includes("nail") ? "nail_trim" : "bath");
      }
    }
  };

  return (
    <div className="fixed inset-0 bg-black/80 flex items-center justify-center p-2 sm:p-4 z-50" data-testid="admin-booking-modal">
      <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl w-full max-w-5xl p-4 sm:p-6 md:p-8 shadow-2xl max-h-[calc(var(--app-height)_-_1rem)] overflow-y-auto overflow-x-hidden animate-slide-in sh-modal-surface">
        <div className="flex items-center justify-between mb-5">
          <div>
            <h4 className="text-xl font-black text-shText uppercase italic tracking-tight">{isEdit ? "Edit Booking" : (defaultCheckIn ? "Quick Check-in" : "New Booking")}</h4>
            <p className="text-[14px] font-black text-shTextMuted uppercase tracking-widest mt-1">{isEdit ? "Update notes, kennel & times" : (defaultCheckIn ? "Walk-in or unscheduled drop-off" : "Schedule on behalf of a client")}</p>
          </div>
          <button onClick={onClose} className="text-shTextMuted hover:text-shText"><i className="fas fa-times text-xl" /></button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-6 items-start">
        <div className="space-y-5 min-w-0">

          {/* STEP 1 — Select Dog */}
          <div className="bg-[var(--sh-card-base)]/40 border border-shBorder rounded-2xl p-4">
            <StepLabel n={1} text="Select Dog" />
            {isQuickCheckin ? (
              // Quick Check-in: search-first dog picker. Searching/finding a
              // dog is faster than narrowing by client at drop-off time.
              <EntitySearchPicker
                testid="ab-dog"
                items={dogPickerItems}
                selectedId={dogId}
                onSelect={(id) => {
                  const d = allDogsSorted.find(x => x.id === id);
                  setDogId(id);
                  setClientId(d?.owner_id || "");
                }}
                photos={dogPhotos}
                searchPlaceholder="Search by dog name or client name…"
                noItemsLabel="No dogs on file"
                changeLabel="Change Dog"
                renderSelected={() => (
                  <>
                    <div className="text-[16px] font-black text-shText truncate">{selectedDog?.name || "—"}</div>
                    <div className="text-[13px] text-shTextMuted truncate">{selectedDog?.breed || "—"} · {clients.find(c => c.id === clientId)?.name || "—"}</div>
                    <div className="flex items-center gap-2 mt-1 flex-wrap">
                      <span className="text-[12px] text-shPrimary font-black uppercase tracking-widest">
                        {clients.find(c => c.id === clientId)?.credits ?? 0} credits
                      </span>
                      {selectedDog && (
                        <span className={`text-[11px] font-black uppercase tracking-widest ${rabiesOk ? "text-shPrimary" : "text-red-400"}`}>
                          <i className={`fas ${rabiesOk?"fa-shield-virus":"fa-exclamation-triangle"} mr-1`}/>
                          {rabiesOk ? "Rabies OK" : (rabies ? "Rabies expired" : "Rabies missing")}
                        </span>
                      )}
                    </div>
                  </>
                )}
              />
            ) : isEdit ? (
              // Editing an existing booking keeps the plain dropdowns — the
              // dog/client are whatever the booking already carries, and
              // today's code never locks or restyles them for edit.
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <div className="flex items-baseline justify-between gap-2">
                    <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Client</label>
                    <button type="button" onClick={()=>setWalkInOpen(true)} data-testid="ab-new-walk-in"
                            className="text-[11px] font-black uppercase tracking-widest text-shPrimary hover:opacity-80">
                      <i className="fas fa-plus mr-1"/>New walk-in
                    </button>
                  </div>
                  <select value={clientId} onChange={(e)=>setClientId(e.target.value)} data-testid="ab-client"
                          className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
                    {clients.map(c => <option key={c.id} value={c.id}>{c.name} · {c.credits} credits</option>)}
                  </select>
                </div>
                <div>
                  <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Dog</label>
                  <select value={dogId} onChange={(e)=>setDogId(e.target.value)} data-testid="ab-dog"
                          className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
                    {clientDogs.length === 0 && <option value="">No dogs on file</option>}
                    {clientDogs.map(d => <option key={d.id} value={d.id}>{d.name} ({d.breed || "—"})</option>)}
                  </select>
                </div>
              </div>
            ) : (
              // "Schedule on behalf of a client" — the same search+cards
              // picker as Quick Check-in, client-first: pick the client (no
              // photo — clients have no stored photo field), then the dog
              // scoped to that client (real photo, same lazy dogPhotos fetch).
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <div className="flex items-baseline justify-between gap-2">
                    <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Client</label>
                    <button type="button" onClick={()=>setWalkInOpen(true)} data-testid="ab-new-walk-in"
                            className="text-[11px] font-black uppercase tracking-widest text-shPrimary hover:opacity-80">
                      <i className="fas fa-plus mr-1"/>New walk-in
                    </button>
                  </div>
                  <div className="mt-1">
                    <EntitySearchPicker
                      testid="ab-client"
                      items={clientPickerItems}
                      selectedId={clientId}
                      onSelect={(id) => setClientId(id)}
                      searchPlaceholder="Search by client name…"
                      noItemsLabel="No clients on file"
                      changeLabel="Change Client"
                    />
                  </div>
                </div>
                <div>
                  <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Dog</label>
                  <div className="mt-1">
                    <EntitySearchPicker
                      testid="ab-dog"
                      items={clientDogPickerItems}
                      selectedId={dogId}
                      onSelect={(id) => setDogId(id)}
                      photos={dogPhotos}
                      searchPlaceholder="Search by dog name…"
                      noItemsLabel="No dogs on file"
                      changeLabel="Change Dog"
                    />
                  </div>
                </div>
              </div>
            )}

            {selectedDog && (
              <div className={`mt-3 text-[14px] font-black uppercase tracking-widest rounded p-2 ${rabiesOk ? "bg-shPrimary/10 text-shPrimary" : "bg-red-500/15 text-red-400"}`}>
                <i className={`fas ${rabiesOk?"fa-shield-virus":"fa-exclamation-triangle"} mr-2`} />
                Rabies: {rabiesOk ? `Valid through ${rabies}` : (rabies ? `Expired ${rabies}` : "Missing")}
              </div>
            )}

            {conflicts.length > 0 && (
              <div className="mt-3 text-[14px] font-black uppercase tracking-widest rounded p-3 bg-shAccent/15 text-shAccent border border-shAccent/40" data-testid="booking-conflicts">
                <p><i className="fas fa-triangle-exclamation mr-2"/>Heads up — this dog already has {conflicts.length} booking{conflicts.length===1?"":"s"} that day:</p>
                <ul className="mt-2 ml-5 list-disc space-y-1">
                  {conflicts.map(c => <li key={c.id}>{c.service_type} ({c.status}) — {c.date}{c.end_date && c.end_date!==c.date?` → ${c.end_date}`:""}</li>)}
                </ul>
              </div>
            )}
          </div>

          {/* STEP 2 — Service */}
          <div className="bg-[var(--sh-card-base)]/40 border border-shBorder rounded-2xl p-4">
            <StepLabel n={2} text="Service" />
            <div data-testid="ab-service-id" className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {catalogServices
                .slice()
                .sort((a,b) => String(a.service_type).localeCompare(String(b.service_type)) || String(a.name).localeCompare(String(b.name)))
                .map(s => {
                  const picked = serviceId === s.id;
                  return (
                    <button key={s.id} type="button"
                            onClick={() => { if (!isEdit) selectServiceById(s.id); }}
                            disabled={isEdit}
                            data-testid={`ab-service-tile-${s.id}`}
                            className={`text-left p-3 rounded-lg border transition ${picked ? "bg-shPrimary/15 border-shPrimary/60 shadow" : "bg-[var(--sh-card-base)]/40 border-shBorder hover:border-shPrimary/40"} ${isEdit ? "opacity-60 cursor-not-allowed" : ""}`}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[14px] font-black text-shText truncate">{s.name}</span>
                        {picked && <i className="fas fa-check-circle text-shPrimary"/>}
                      </div>
                      <div className="text-[12px] text-shTextMuted mt-0.5">{serviceOptionLabel(s, clientServicePrices)}</div>
                    </button>
                  );
                })}
              {catalogServices.length === 0 && (
                <div className="text-[13px] text-shTextMuted">No services configured.</div>
              )}
            </div>
            <p className="text-[11px] text-shTextMuted mt-1">Selecting the exact catalog service applies its own price, duration, and booking rules.</p>
            {isBoardTrainStay && (
              <div className="mt-2 rounded border border-shPrimary/40 bg-shPrimary/10 p-2" data-testid="ab-board-train-stay">
                <p className="text-[12px] font-black text-shPrimary uppercase tracking-widest">
                  <i className="fas fa-house-chimney mr-1"/>Board &amp; Train · {boardTrainSchedule.program?.format?.unit?.toLowerCase().startsWith("week")
                    ? `${boardTrainSchedule.program?.format?.count} week${Number(boardTrainSchedule.program?.format?.count) === 1 ? "" : "s"}`
                    : `${boardTrainDurationDays} days`}
                </p>
                <p className="text-[12px] text-shTextMuted mt-1">This dog will stay scheduled every day through the program pickup date.</p>
              </div>
            )}

            {isBoardTrainStay && boardTrainDurationDays <= 0 && (
              <div className="mt-2 rounded border border-red-500/60 bg-red-500/10 p-2" data-testid="ab-board-train-duration-error">
                <p className="text-[12px] font-black text-red-300 uppercase tracking-widest">Board &amp; Train duration unavailable</p>
                <p className="text-[12px] text-red-200 mt-1">This service is linked as Board &amp; Train, but its Program Studio duration could not be loaded. Refresh before checking the dog in.</p>
              </div>
            )}

            {clientPriceError && (
              <div className="mt-2 rounded border border-red-500/60 bg-red-500/10 p-2"
                   data-testid="ab-price-error">
                <p className="text-[13px] font-black text-red-300 uppercase tracking-widest">
                  Client pricing unavailable
                </p>
                <p className="text-[12px] text-shText mt-1">
                  {clientPriceError} Prices shown are standard rates — do not continue until
                  this loads, or this client may be charged the wrong amount.
                </p>
              </div>
            )}

            {checkInPricing?.pick?.reason === "ambiguous" && (
              <div className="mt-2 rounded border border-amber-500/60 bg-amber-500/10 p-2"
                   data-testid="ab-price-ambiguous">
                <p className="text-[13px] font-black text-amber-300 uppercase tracking-widest">
                  Choose the exact service
                </p>
                <p className="text-[12px] text-shText mt-1">
                  This client has special pricing on more than one {serviceType} service.
                  Pick the right one before check-in.
                </p>
                <ul className="mt-1 text-[12px] text-shTextMuted">
                  {checkInPricing.pick.options.map(o => (
                    <li key={o.id}>
                      {o.name} — ${Number(clientServicePrices?.[o.id]?.effective_price ?? 0).toFixed(2)}
                      {" "}<span className="line-through">${Number(clientServicePrices?.[o.id]?.list_price ?? 0).toFixed(2)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {checkInPricing?.mismatch && (
              <div className="mt-2 rounded border border-amber-500/60 bg-amber-500/10 p-2"
                   data-testid="ab-price-mismatch">
                <p className="text-[12px] text-amber-200">
                  This client has special pricing for another {serviceType} service.
                  Choose the correct service before check-in.
                </p>
              </div>
            )}

            {checkInPricing?.selected?.pricing_source === "client_override" && (
              <div className="mt-2 rounded border border-shGreen/50 bg-shGreen/10 p-2"
                   data-testid="ab-client-price">
                <p className="text-[12px] font-black text-shGreen uppercase tracking-widest">Client price</p>
                <p className="text-[19px] font-black text-shText leading-tight">
                  ${Number(checkInPricing.selected.effective_price || 0).toFixed(2)}
                </p>
                <p className="text-[12px] text-shTextMuted">
                  Standard ${Number(checkInPricing.selected.list_price || 0).toFixed(2)}
                </p>
              </div>
            )}
          </div>

          {serviceType === "grooming" && !serviceId && !isEdit && (
            <div data-testid="ab-grooming-types" className="mt-3">
              <label className="text-[15px] font-black text-shTextMuted uppercase tracking-widest">Grooming Service</label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-1">
                {[
                  { k: "bath", label: "Bath", icon: "fa-bath" },
                  { k: "nail_trim", label: "Nail Trim", icon: "fa-scissors" },
                ].map(g => (
                  <button key={g.k} onClick={()=>setGroomingType(g.k)} data-testid={`ab-grooming-${g.k}`}
                          className={`py-3 rounded text-[14px] font-black uppercase tracking-widest border flex items-center justify-center gap-2 ${groomingType===g.k?"bg-pink-500/15 text-pink-300 border-pink-500/60":"bg-[var(--sh-card-base)] border-shBorder text-shTextMuted"}`}>
                    <i className={`fas ${g.icon}`}/>{g.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* STEP 3 — Date */}
          <div className="bg-[var(--sh-card-base)]/40 border border-shBorder rounded-2xl p-4 space-y-3">
            <StepLabel n={3} text="Date" />
            {/* Multi-date toggle (admin only, non-boarding, not when editing) */}
            {!isEdit && !isDateSpanService && (
              <label className="flex items-center gap-3 cursor-pointer bg-shPrimary/5 border border-shPrimary/30 rounded p-2.5" data-testid="ab-multidate-toggle-row">
                <input type="checkbox" checked={isMultiDate} onChange={(e)=>setIsMultiDate(e.target.checked)}
                       data-testid="ab-multidate-toggle"
                       className="accent-shPrimary w-4 h-4" />
                <span className="text-[14px] font-black uppercase tracking-widest text-shPrimary">
                  <i className="fas fa-calendar-days mr-2"/>Book multiple specific days
                </span>
                {isMultiDate && multiDates.length > 0 && (
                  <span className="ml-auto text-[13px] font-black uppercase tracking-widest text-shText bg-shPrimary/20 px-2 py-0.5 rounded">
                    {multiDates.length} picked
                  </span>
                )}
              </label>
            )}

            {isMultiDate && !isEdit ? (
              <div data-testid="ab-multidate-section">
                <MultiDatePicker
                  value={multiDates}
                  onChange={setMultiDates}
                  closedDates={closedDates}
                  testid="ab-multidate"
                />
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">{isDateSpanService?"Drop-off Date":"Date"}</label>
                  <input type="date" value={date} onChange={(e)=>setDate(e.target.value)} data-testid="ab-date"
                         className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-xs" style={{colorScheme:"dark"}} />
                </div>
                {isDateSpanService && (
                  <div>
                    <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">{isBoardTrainStay ? "Program Pickup Date" : "Pickup Date"}</label>
                    <input type="date" value={endDate} onChange={(e)=>setEndDate(e.target.value)} readOnly={isBoardTrainStay} data-testid="ab-end-date"
                           className={`w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-xs ${isBoardTrainStay ? "opacity-80 cursor-not-allowed" : ""}`} style={{colorScheme:"dark"}} />
                    {isBoardTrainStay && (
                      <p className="text-[12px] text-shPrimary font-black uppercase tracking-widest mt-1" data-testid="ab-board-train-duration">
                        <i className="fas fa-house-chimney mr-1"/>{boardTrainSchedule.program?.format?.unit?.toLowerCase().startsWith("week")
                      ? `${boardTrainSchedule.program?.format?.count} week${Number(boardTrainSchedule.program?.format?.count) === 1 ? "" : "s"}`
                      : `${boardTrainDurationDays} days`} residential stay · set by Program Studio
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            {serviceType === "boarding" && kennels.length > 0 && (
              <div>
                <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Kennel / Room (optional)</label>
                <select value={kennel} onChange={(e)=>setKennel(e.target.value)} data-testid="ab-kennel"
                        className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm">
                  <option value="">— Unassigned —</option>
                  {kennels.map(k => <option key={k} value={k}>{k}</option>)}
                </select>
              </div>
            )}
          </div>

          {/* STEP 4 — Times */}
          <div className="bg-[var(--sh-card-base)]/40 border border-shBorder rounded-2xl p-4">
            <StepLabel n={4} text="Times" />
            {["training", "grooming", "photography"].includes(serviceType) && !isBoardTrainStay ? (
              <div>
                <label className="text-[14px] font-black text-shAccent uppercase tracking-widest">
                  <i className="fas fa-clock mr-2"/>Appointment Time
                </label>
                <input type="time" value={appointmentTime}
                       onChange={(e)=>setAppointmentTime(e.target.value)}
                       data-testid="ab-appointment-time"
                       className="w-full mt-1 bg-[var(--sh-card-base)] border border-shAccent/40 rounded p-2 text-shText text-xs focus:border-shAccent outline-none"
                       style={{colorScheme:"dark"}} />
                <p className="text-[13px] text-shTextMuted normal-case mt-1">This appears on the calendar at this exact time slot (not a drop-off window).</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Drop-off Time (optional)</label>
                  <input type="time" value={dropoffTime} onChange={(e)=>setDropoffTime(e.target.value)} data-testid="ab-dropoff-time"
                         className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-xs" style={{colorScheme:"dark"}} />
                </div>
                <div>
                  <label className="text-[14px] font-black text-shTextMuted uppercase tracking-widest">Pickup Time (optional)</label>
                  <input type="time" value={pickupTime} onChange={(e)=>setPickupTime(e.target.value)} data-testid="ab-pickup-time"
                         className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-xs" style={{colorScheme:"dark"}} />
                </div>
              </div>
            )}
          </div>

          {/* Sprint 110di-38 — Multi-dog group booking (admin). Shown only
              when not editing, not in multi-date mode, and the selected
              client has >1 dog on file. Primary dog is `dogId`; extras are
              tracked in `extraDogs` and share the booking's date/service. */}
          {!isEdit && !isMultiDate && (clientDogsForGroup.length > 1 || ffAllowed || canGuest) && (
            <div className="bg-[var(--sh-card-base)]/40 border border-shPrimary/30 rounded-lg p-3 space-y-3" data-testid="ab-multidog">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-shPrimary font-black uppercase tracking-widest text-[13px]"><i className="fas fa-paw mr-1.5"/>More dogs on this booking?</p>
                  <p className="text-shTextMuted text-[14px] mt-0.5">Same date and service. Per-dog add-ons.</p>
                  {ffAllowed && (
                    <label className="mt-1.5 inline-flex items-center gap-2 text-[13px] font-black text-shSecondary cursor-pointer">
                      <input type="checkbox" checked={ffMode} onChange={(e) => setFfMode(e.target.checked)} data-testid="ab-ff-toggle"
                             className="accent-shSecondary w-4 h-4"/>
                      Friends &amp; family — add other families&apos; dogs
                    </label>
                  )}
                </div>
                <div className="flex flex-col items-stretch gap-2 shrink-0">
                  {clientDogsForGroup.some(d => !ffUsed.has(d.id)) && (
                    <button type="button" onClick={addExtraDog} data-testid="ab-add-dog"
                            className="bg-shPrimary/20 border border-shPrimary/40 text-shPrimary px-3 py-1.5 rounded text-[13px] font-black uppercase tracking-widest hover:bg-shPrimary/30 transition whitespace-nowrap">
                      <i className="fas fa-plus mr-1"/>Add dog
                    </button>
                  )}
                  {canGuest && (
                    <button type="button" onClick={() => setGuestAddOpen(true)} data-testid="ab-add-guest-dog"
                            title="An extra dog that isn't on file, here just for today"
                            className="bg-shSecondary/15 border border-shSecondary/40 text-shSecondary px-3 py-1.5 rounded text-[13px] font-black uppercase tracking-widest hover:bg-shSecondary/25 transition whitespace-nowrap">
                      <i className="fas fa-plus mr-1"/>Guest dog
                    </button>
                  )}
                </div>
              </div>
              {extraDogs.map((extra, idx) => {
                const usedIds = new Set([dogId, ...extraDogs.map((e, i) => i !== idx ? e.dog_id : null).filter(Boolean)]);
                const available = (ff ? allDogsSorted : clientDogsForGroup).filter(d => !usedIds.has(d.id));
                return (
                  <div key={idx} className="border-t border-shBorder pt-3 space-y-2" data-testid={`ab-extra-dog-${idx}`}>
                    <div className="flex gap-2 items-center">
                      <select value={extra.dog_id}
                              onChange={(e)=>updateExtraDog(idx, { dog_id: e.target.value, addon_service_ids: [] })}
                              data-testid={`ab-extra-dog-select-${idx}`}
                              className="flex-1 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-[13px]">
                        {available.map(d => (
                          <option key={d.id} value={d.id}>{d.name} ({d.breed || "—"}){ff ? ` · ${d.ownerLabel}` : ""}</option>
                        ))}
                      </select>
                      <button type="button" onClick={()=>removeExtraDog(idx)} data-testid={`ab-remove-dog-${idx}`}
                              className="bg-red-500/15 border border-red-500/40 text-red-300 px-2 py-2 rounded text-[13px] font-black hover:bg-red-500/25 transition"
                              title="Remove this dog">
                        <i className="fas fa-times"/>
                      </button>
                    </div>
                    {eligibleAddons.length > 0 && (
                      <div className="pt-1">
                        <p className="text-[12px] font-black uppercase tracking-widest text-amber-400 mb-2">
                          <i className="fas fa-plus-circle mr-1"/>Add-ons for {(dogs.find(d=>d.id===extra.dog_id) || {}).name || "this dog"} (optional)
                        </p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {eligibleAddons.map(a => {
                            const on = (extra.addon_service_ids || []).includes(a.id);
                            return (
                              <button key={a.id} type="button"
                                      onClick={()=>toggleExtraAddon(idx, a.id)}
                                      data-testid={`ab-extra-addon-${idx}-${a.id}`}
                                      className={`flex items-center gap-3 p-3 rounded-lg border transition text-left ${
                                        on
                                          ? "bg-amber-500/15 border-amber-500/60 shadow"
                                          : "bg-[var(--sh-card-base)]/40 border-shBorder hover:border-amber-500/40"
                                      }`}>
                                <div className="w-9 h-9 rounded grid place-items-center shrink-0"
                                     style={{ background: `${a.color || "#f59e0b"}25`, color: a.color || "#f59e0b" }}>
                                  <i className={`fas ${a.icon || "fa-plus"}`}/>
                                </div>
                                <div className="flex-1 min-w-0">
                                  <div className="text-[14px] font-black text-shText truncate">{a.name}</div>
                                  {a.description && (
                                    <div className="text-[12px] text-shTextMuted truncate">{a.description}</div>
                                  )}
                                </div>
                                <div className="text-shPrimary font-black text-[14px] whitespace-nowrap">
                                  +${(a.base_price || 0).toFixed(2)}
                                </div>
                                {on && <i className="fas fa-check-circle text-amber-400"/>}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
              {ff && (
                <div className="border-t border-shBorder pt-3 space-y-2" data-testid="ab-ff-panel">
                  <div className="flex gap-2">
                    <select value="" onChange={(e) => e.target.value && addFriendDog(e.target.value)} data-testid="ab-ff-add-dog"
                            className="flex-1 min-w-0 bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-[13px]">
                      <option value="">Add a friend&apos;s dog…</option>
                      {allDogsSorted.filter(d => !ffUsed.has(d.id)).map(d => {
                        const rejected = clients.find(c => c.id === d.owner_id)?.client_status === "rejected";
                        return <option key={d.id} value={d.id} disabled={rejected}>{d.name} · {d.ownerLabel}{rejected ? " (rejected)" : ""}</option>;
                      })}
                    </select>
                    {canAddFamily && (
                      <button type="button" onClick={() => setFriendAddOpen(true)} data-testid="ab-ff-new-friend"
                              className="bg-shSecondary/15 border border-shSecondary/40 text-shSecondary px-3 py-1.5 rounded text-[12px] font-black uppercase tracking-widest whitespace-nowrap">
                        <i className="fas fa-plus mr-1"/>New friend + dog
                      </button>
                    )}
                  </div>
                  {ffMixed && (
                    <div data-testid="ab-ff-payer">
                      <p className="text-[12px] font-black uppercase tracking-widest text-shTextMuted mb-1">Who pays?</p>
                      <div className="flex flex-wrap gap-2">
                        {ffFamilies.map(cid => (
                          <label key={cid} className={`inline-flex items-center gap-2 rounded border px-3 py-1.5 text-[13px] font-black cursor-pointer ${
                            ffPayer === cid ? "border-shPrimary bg-shPrimary/10 text-shText" : "border-shBorder text-shTextMuted"}`}>
                            <input type="radio" name="ab-ff-payer" checked={ffPayer === cid} onChange={() => setPayerId(cid)}
                                   data-testid={`ab-ff-payer-${cid}`} className="accent-shPrimary"/>
                            {familyName(cid)}
                          </label>
                        ))}
                      </div>
                      <p className="text-[12.5px] text-shTextMuted mt-1.5" data-testid="ab-ff-one-bill">
                        One bill to {familyName(ffPayer)} when the last dog leaves, at {familyName(ffPayer)}&apos;s rates. The other
                        families see their dog&apos;s visit as covered — nothing to pay.
                      </p>
                    </div>
                  )}
                </div>
              )}
              {extraDogs.length > 0 && (
                <p className="text-shPrimary text-[13px] font-black uppercase tracking-widest pt-1 border-t border-shBorder" data-testid="ab-group-count">
                  <i className="fas fa-link mr-1"/>Group booking · {extraDogs.length + 1} dogs share this booking
                </p>
              )}
            </div>
          )}

          {/* Sprint 110an — add-ons picker. Only shown for new bookings (editing
              bookings should attach add-ons via the booking detail view).
              Tile-style multi-select so admins can quickly tack on a nail
              trim, bath, etc. at booking time. */}
          {!isEdit && eligibleAddons.length > 0 && (
            <div className="bg-[var(--sh-card-base)]/40 border border-shBorder rounded-2xl p-4" data-testid="booking-addons-picker">
              <StepLabel n={5} text="Add-ons" />
              <div className="flex items-center justify-between mb-2">
                <label className="text-[14px] font-black text-amber-400 uppercase tracking-widest">
                  <i className="fas fa-plus-circle mr-1"/>
                  {extraDogs.length > 0
                    ? `Add-ons for ${(dogs.find(d=>d.id===dogId) || {}).name || "primary dog"} (optional)`
                    : "Add-ons (optional)"}
                </label>
                {selectedAddonIds.length > 0 && (
                  <span className="text-[12px] text-amber-300 font-black uppercase tracking-widest">
                    {selectedAddonIds.length} selected · +${eligibleAddons
                      .filter(a => selectedAddonIds.includes(a.id))
                      .reduce((s, a) => s + (a.base_price || 0), 0)
                      .toFixed(2)}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {eligibleAddons.map(a => {
                  const picked = selectedAddonIds.includes(a.id);
                  return (
                    <button
                      key={a.id}
                      type="button"
                      data-testid={`booking-addon-${a.id}`}
                      onClick={() => setSelectedAddonIds(prev =>
                        picked ? prev.filter(x => x !== a.id) : [...prev, a.id]
                      )}
                      className={`flex items-center gap-3 p-3 rounded-lg border transition text-left ${
                        picked
                          ? "bg-amber-500/15 border-amber-500/60 shadow"
                          : "bg-[var(--sh-card-base)]/40 border-shBorder hover:border-amber-500/40"
                      }`}
                    >
                      <div className="w-9 h-9 rounded grid place-items-center shrink-0"
                           style={{ background: `${a.color || "#f59e0b"}25`, color: a.color || "#f59e0b" }}>
                        <i className={`fas ${a.icon || "fa-plus"}`}/>
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="text-[14px] font-black text-shText truncate">{a.name}</div>
                        {a.description && (
                          <div className="text-[12px] text-shTextMuted truncate">{a.description}</div>
                        )}
                      </div>
                      <div className="text-shPrimary font-black text-[14px] whitespace-nowrap">
                        +${(a.base_price || 0).toFixed(2)}
                      </div>
                      {picked && <i className="fas fa-check-circle text-amber-400"/>}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* STEP 6 — Notes */}
          <div className="bg-[var(--sh-card-base)]/40 border border-shBorder rounded-2xl p-4">
            <StepLabel n={6} text="Notes" />
            <textarea value={notes} onChange={(e)=>setNotes(e.target.value)} rows={2} placeholder="Special instructions, food, meds…"
                      className="w-full bg-[var(--sh-card-base)] border border-shBorder rounded p-2 text-shText text-sm focus:border-shSecondary outline-none" />
          </div>

          <div className="border-t border-shBorder pt-4 space-y-3">
            {!isMultiDate && (
              <label className="flex items-center gap-3 cursor-pointer">
                <input type="checkbox" checked={checkInNow} onChange={(e)=>setCheckInNow(e.target.checked)} data-testid="ab-checkin-now" className="accent-shPrimary w-4 h-4" />
                <span className="text-[15px] font-black uppercase tracking-widest text-shTextMuted"><i className="fas fa-clock-rotate-left mr-2 text-shPrimary"/>Check in immediately (stamps arrival time)</span>
              </label>
            )}
            <label className="flex items-center gap-3 cursor-pointer">
              <input type="checkbox" checked={overrideVaccines} onChange={(e)=>setOverrideVaccines(e.target.checked)} data-testid="ab-override-vax" className="accent-shAccent w-4 h-4" />
              <span className="text-[15px] font-black uppercase tracking-widest text-shTextMuted"><i className="fas fa-shield-virus mr-2 text-shAccent"/>Override vaccine requirements (admin override)</span>
            </label>
            <label className="flex items-center gap-3 cursor-pointer">
              <input type="checkbox" checked={overrideCapacity} onChange={(e)=>setOverrideCapacity(e.target.checked)} data-testid="ab-override-cap" className="accent-shAccent w-4 h-4" />
              <span className="text-[15px] font-black uppercase tracking-widest text-shTextMuted"><i className="fas fa-warehouse mr-2 text-shAccent"/>Override capacity limit</span>
            </label>
          </div>
        </div>

        {/* RIGHT COLUMN — Booking summary. Live-bound to the SAME quoteSummary
            state the left column computes; nothing here re-derives a price. */}
        <div className="lg:sticky lg:top-4 space-y-4">
          <div className="bg-[var(--sh-card-base)] border border-shBorder rounded-2xl p-4 space-y-3" data-testid="ab-booking-summary">
            <p className="text-[13px] font-black text-shPrimary uppercase tracking-widest"><i className="fas fa-clipboard-list mr-2"/>Booking Summary</p>
            {selectedDog ? (
              <div className="flex items-center gap-3">
                <DogAvatarImg photo={dogPhotos[dogId]} name={selectedDog.name} sizeClass="w-10 h-10 text-[13px]" />
                <div className="min-w-0">
                  <div className="text-[14px] font-black text-shText truncate">{selectedDog.name}</div>
                  <div className="text-[12px] text-shTextMuted truncate">{clients.find(c => c.id === clientId)?.name || "—"}</div>
                </div>
              </div>
            ) : (
              <p className="text-[12px] text-shTextMuted">No dog selected yet.</p>
            )}
          </div>

          {!isEdit && (
            <div className="bg-[var(--sh-card-base)] border border-shPrimary/30 rounded-lg p-4 space-y-3" data-testid="admin-booking-estimate">
              <div className="flex items-center justify-between gap-3">
                <span className="text-[13px] font-black text-shPrimary uppercase tracking-widest">
                  <i className="fas fa-receipt mr-2"/>Estimated Price
                </span>
                {quoteSummary?.serviceName && (
                  <span className="text-[11px] text-shTextMuted font-black uppercase tracking-widest text-right">
                    {quoteSummary.serviceName}
                  </span>
                )}
              </div>

              {quoteSummary?.preferredRateApplied && (
                <div className="bg-shPrimary/10 border border-shPrimary/30 rounded px-3 py-2 text-[12px] text-shPrimary font-black uppercase tracking-widest" data-testid="admin-booking-estimate-preferred-rate">
                  <i className="fas fa-star mr-1.5"/>Preferred client rate applied
                  {quoteSummary.listUnitPrice && quoteSummary.listUnitPrice !== quoteSummary.unitPrice && (
                    <span className="text-shTextMuted ml-1">({fmtUSD(quoteSummary.unitPrice)} instead of {fmtUSD(quoteSummary.listUnitPrice)})</span>
                  )}
                </div>
              )}

              {quoteLoading ? (
                <div className="text-[13px] text-shTextMuted font-black uppercase tracking-widest">
                  <i className="fas fa-circle-notch fa-spin mr-2"/>Calculating estimate…
                </div>
              ) : quoteError ? (
                <div className="bg-shAccent/10 border border-shAccent/40 rounded px-3 py-2 text-[13px] text-shAccent font-black uppercase tracking-widest" data-testid="admin-booking-estimate-error">
                  <i className="fas fa-triangle-exclamation mr-2"/>{quoteError}
                </div>
              ) : quoteSummary ? (
                <div className="space-y-2 text-[14px]">
                  <div className="flex justify-between" data-testid="admin-booking-estimate-base">
                    <span className="text-shTextMuted">
                      Base price
                      {quoteSummary.displayUnits > 0 && (
                        <span className="text-shTextMuted ml-1">
                          ({pluralUnit(quoteSummary.displayUnits, quoteSummary.unitLabel)}
                          {quoteSummary.dogCount > 1 ? ` × ${quoteSummary.dogCount} dogs` : ""})
                        </span>
                      )}
                    </span>
                    <span className="text-shText font-black">{fmtUSD(quoteSummary.baseTotal)}</span>
                  </div>

                  {quoteSummary.latePickupFeePerDog > 0 && (
                    <div className="text-[12px] text-shAccent" data-testid="admin-booking-estimate-late-pickup">
                      <i className="fas fa-clock mr-1.5"/>
                      Pickup after checkout time — adds a full daycare day ({fmtUSD(quoteSummary.latePickupFeePerDog)}/dog, included above).
                    </div>
                  )}

                  {quoteSummary.addonTotal > 0 && (
                    <div className="flex justify-between" data-testid="admin-booking-estimate-addons">
                      <span className="text-shTextMuted"><i className="fas fa-plus-circle text-shPrimary mr-1.5 opacity-60"/>Add-ons</span>
                      <span className="text-shText font-black">{fmtUSD(quoteSummary.addonTotal)}</span>
                    </div>
                  )}

                  {quoteSummary.multiDogDiscountAmount > 0 && (
                    <div className="flex justify-between text-shPrimary" data-testid="admin-booking-estimate-multi-dog-discount">
                      <span>
                        <i className="fas fa-tag mr-1.5"/>{quoteSummary.multiDogDiscountLabel}
                        <span className="text-shTextMuted ml-1">({quoteSummary.additionalDogCount} additional dog{quoteSummary.additionalDogCount === 1 ? "" : "s"})</span>
                      </span>
                      <span className="font-black">−{fmtUSD(quoteSummary.multiDogDiscountAmount)}</span>
                    </div>
                  )}

                  <div className="flex justify-between border-t border-shBorder pt-2" data-testid="admin-booking-estimate-total">
                    <span className="text-shText font-black uppercase tracking-widest text-[13px]">Estimated total</span>
                    <span className="text-shText font-black text-[20px]">{fmtUSD(quoteSummary.total)}</span>
                  </div>

                  {quoteSummary.pool && (
                    <div className="bg-shSecondary/10 border border-shSecondary/30 rounded px-3 py-2 text-[12px] text-shSecondary font-black uppercase tracking-widest space-y-1" data-testid="admin-booking-estimate-credits">
                      <div><i className="fas fa-ticket mr-2"/>Credit coverage</div>
                      <div className="text-shTextMuted">Needs {fmtCredits(quoteSummary.creditUnitsRequired)} {quoteSummary.pool.label}</div>
                      <div className="text-shTextMuted">Available now: {fmtCredits(quoteSummary.creditsAvailable)} credits</div>
                      {quoteSummary.creditsApplied > 0 && (
                        <div className="text-shPrimary">Uses {fmtCredits(quoteSummary.creditsApplied)} credits · after booking: {fmtCredits(quoteSummary.creditsRemainingAfter)} credits</div>
                      )}
                      {quoteSummary.coveredByCredits ? (
                        <div className="text-shPrimary">Covered by credits · amount due today $0.00</div>
                      ) : quoteSummary.creditsApplied > 0 ? (
                        <div className="text-shAccent">Partial credits · estimated cash balance {fmtUSD(quoteSummary.cashDue)}</div>
                      ) : null}
                    </div>
                  )}

                  {quoteLines.length > 1 && (
                    <div className="text-[12px] text-shTextMuted font-black uppercase tracking-widest" data-testid="admin-booking-estimate-line-count">
                      <i className="fas fa-calculator mr-1.5"/>{quoteLines.length} quoted line item{quoteLines.length === 1 ? "" : "s"} across selected dog/date entries.
                    </div>
                  )}

                  <p className="text-[11px] text-shTextMuted leading-relaxed" data-testid="admin-booking-estimate-disclaimer">
                    Estimate only. Checkout can still adjust for credits, discounts, extra services, or manual admin changes.
                  </p>
                </div>
              ) : (
                <div className="text-[13px] text-shTextMuted font-black uppercase tracking-widest" data-testid="admin-booking-estimate-empty">
                  Pick the client, dog, service, and date to see the estimate before creating the booking.
                </div>
              )}
            </div>
          )}

          {err && <div className="text-[15px] text-red-400 bg-red-500/10 rounded p-3 uppercase font-black">{err}</div>}

          <div className="flex justify-end gap-3 pt-2">
            <button onClick={onClose} className="text-shTextMuted font-black uppercase text-[14px] tracking-widest">Cancel</button>
            <button onClick={submit}
                    disabled={saving || !dogId || (isMultiDate && multiDates.length === 0) || !!clientPriceError}
                    data-testid="ab-submit"
                    className="bg-shPrimary text-bgHeader px-8 py-3 rounded font-black text-[14px] uppercase tracking-widest shadow-xl disabled:opacity-50">
              {saving ? "Saving…" : (isEdit
                ? "Save Changes"
                : (isMultiDate
                    ? `Book ${multiDates.length || ""} day${multiDates.length===1?"":"s"}`
                    : extraDogs.length > 0
                      ? `Create ${1 + extraDogs.length} bookings`
                      : (checkInNow ? "Book & Check In" : "Create Booking")))}
            </button>
          </div>
        </div>
      </div>
      </div>

      {walkInOpen && (
        <WalkInModal
          title="New walk-in"
          onClose={() => setWalkInOpen(false)}
          onCreated={({ client, dog }) => {
            // Seat the new pair into the pickers and select them, so the
            // booking carries straight on from where it was interrupted.
            setClients(prev => (prev.some(c => c.id === client.id) ? prev : [client, ...prev]));
            setDogs(prev => (prev.some(d => d.id === dog.id) ? prev : [dog, ...prev]));
            setClientId(client.id);
            setDogId(dog.id);
            setWalkInOpen(false);
          }}
        />
      )}
      {guestAddOpen && (
        <GuestDogModal
          clientId={clientId}
          clientName={clients.find(c => c.id === clientId)?.name}
          onClose={() => setGuestAddOpen(false)}
          onCreated={(dog) => {
            // One more dog on this visit, same date and service; it is checked in with the rest.
            setDogs(prev => (prev.some(d => d.id === dog.id) ? prev : [dog, ...prev]));
            addFriendDog(dog.id);
            setGuestAddOpen(false);
          }}
        />
      )}
      {friendAddOpen && (
        <WalkInModal
          friend
          vaccinesAllowed={!!auth?.can?.("dogs_edit")}
          title="Add a friend's dog"
          onClose={() => setFriendAddOpen(false)}
          onCreated={({ client, dog }) => {
            // Added as one more dog on this booking; the family booking it stays the same.
            setClients(prev => (prev.some(c => c.id === client.id) ? prev : [client, ...prev]));
            setDogs(prev => (prev.some(d => d.id === dog.id) ? prev : [dog, ...prev]));
            addFriendDog(dog.id);
            setFriendAddOpen(false);
          }}
        />
      )}
    </div>
  );
}
