import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../../lib/api";
import ModalSurface from "../premium/ModalSurface";
import PremiumButton from "../premium/PremiumButton";
import { accentRgb } from "../premium/tokens";
import EntitySearchPicker from "../EntitySearchPicker";
import VideoSlotPicker from "./VideoSlotPicker";
import { formatTime12 } from "../../lib/videoSessions";

/**
 * Staff schedule a video session for a client.
 *
 * Staff schedule FREE sessions (it takes the `pricing` permission to give
 * one away). A paid session is booked and paid for by the client in their
 * portal, so there is no "charge later" option here.
 */
export default function VideoScheduleModal({ canMakeFree, price, presetClientId = "", presetDogId = "", onClose, onCreated }) {
  const [clients, setClients] = useState([]);
  const [dogs, setDogs] = useState([]);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(true);
  const [clientId, setClientId] = useState(presetClientId);
  const [dogId, setDogId] = useState(presetDogId);
  const [when, setWhen] = useState({ date: "", time: "" });
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const sending = useRef(false); // a double tap must not book two sessions

  useEffect(() => {
    let live = true;
    Promise.all([api.get("/clients/options"), api.get("/dogs/options")])
      .then(([c, d]) => { if (live) { setClients(c.data || []); setDogs(d.data || []); } })
      .catch((e) => { if (live) setLoadError(formatErr(e.response?.data?.detail) || "Couldn't load clients. Close this and try again."); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, []);

  const clientItems = useMemo(() => clients.map((c) => ({
    id: c.id, primaryLabel: c.name, secondaryLabel: c.email || c.phone || "",
    searchText: `${c.name || ""} ${c.email || ""} ${c.phone || ""}`,
  })), [clients]);
  const clientDogs = useMemo(() => dogs.filter((d) => d.owner_id === clientId), [dogs, clientId]);

  // One dog: pick it for them. A different client: start the dog over.
  useEffect(() => {
    setDogId(clientDogs.some((d) => d.id === presetDogId) ? presetDogId : (clientDogs.length === 1 ? clientDogs[0].id : ""));
  }, [clientId, clientDogs, presetDogId]);

  const ready = canMakeFree && clientId && dogId && when.date && when.time && !saving;

  const submit = async () => {
    if (!ready || sending.current) return;
    sending.current = true;
    setSaving(true);
    try {
      const { data } = await api.post("/admin/video-sessions", {
        client_id: clientId, dog_id: dogId, date: when.date, time: when.time,
        free: true, free_reason: reason.trim(), notes: notes.trim(),
      });
      toast.success(`Video session booked for ${data.date_label} at ${formatTime12(data.time)}`);
      onCreated?.(data);
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "Couldn't book that session.");
      if (e.response?.status === 409) setWhen((w) => ({ ...w, time: "" })); // the time went: pick again
    } finally {
      sending.current = false;
      setSaving(false);
    }
  };

  return (
    <ModalSurface
      title="Schedule a video session"
      onClose={onClose}
      maxWidth="max-w-lg"
      testId="video-schedule-modal"
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <PremiumButton variant="ghost" type="button" onClick={onClose} data-testid="video-schedule-cancel">Cancel</PremiumButton>
          <PremiumButton type="button" disabled={!ready} onClick={submit} data-testid="video-schedule-save">
            <i className="fas fa-video" />{saving ? "Booking…" : "Book free session"}
          </PremiumButton>
        </div>
      )}
    >
      {loadError && <p className="text-[14px] text-red-400 mb-3" data-testid="video-schedule-load-error">{loadError}</p>}

      {!canMakeFree && (
        <div className="rounded-md p-3 mb-4 text-[14px] text-shText" data-testid="video-schedule-no-pricing"
             style={{ border: `1px solid rgba(${accentRgb("orange")},0.4)`, background: `rgba(${accentRgb("orange")},0.1)` }}>
          Staff schedule free sessions, and making one free needs the <strong>pricing</strong> permission, which your login
          doesn't have. A paid session (${Number(price || 0).toFixed(2)}) is booked by the client in their portal.
        </div>
      )}

      <div className="space-y-4">
        <div>
          <p className="text-[13px] font-black text-shTextMuted uppercase tracking-widest mb-1">Client</p>
          <EntitySearchPicker
            testid="video-schedule-client"
            items={clientItems}
            selectedId={clientId}
            onSelect={setClientId}
            searchPlaceholder="Search by name, email or phone…"
            noItemsLabel={loading ? "Loading clients…" : "No clients on file"}
            changeLabel="Change client"
          />
        </div>

        {clientId && (
          <div>
            <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest" htmlFor="video-schedule-dog">Dog</label>
            {clientDogs.length === 0 ? (
              <p className="text-[14px] text-shTextMuted mt-1" data-testid="video-schedule-no-dogs">
                This client has no dog on file. Add the dog to their record first.
              </p>
            ) : (
              <select
                id="video-schedule-dog"
                value={dogId}
                onChange={(e) => setDogId(e.target.value)}
                data-testid="video-schedule-dog"
                className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none"
              >
                <option value="">Choose a dog…</option>
                {clientDogs.map((d) => <option key={d.id} value={d.id}>{d.name}{d.breed ? ` · ${d.breed}` : ""}</option>)}
              </select>
            )}
          </div>
        )}

        <VideoSlotPicker date={when.date} time={when.time} onChange={setWhen} testid="video-schedule-slots" />

        <div className="rounded-md border border-shBorder p-3">
          <p className="text-[15px] font-bold text-shText"><i className="fas fa-gift text-shPrimary mr-2" />Free session</p>
          <p className="text-[13px] text-shTextMuted mt-1">Nothing is charged and no bill is made.</p>
          <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest block mt-3" htmlFor="video-schedule-reason">
            Reason (optional, for your records)
          </label>
          <input
            id="video-schedule-reason"
            type="text"
            maxLength={300}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g. Long-time client"
            data-testid="video-schedule-reason"
            className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none"
          />
        </div>

        <div>
          <label className="text-[13px] font-black text-shTextMuted uppercase tracking-widest" htmlFor="video-schedule-notes">
            What to work on (optional)
          </label>
          <textarea
            id="video-schedule-notes"
            rows={3}
            maxLength={1000}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            data-testid="video-schedule-notes"
            className="w-full mt-1 bg-[var(--sh-card-base)] border border-shBorder rounded-md p-3 text-shText text-[15px] focus:border-shPrimary outline-none"
          />
        </div>
      </div>
    </ModalSurface>
  );
}
