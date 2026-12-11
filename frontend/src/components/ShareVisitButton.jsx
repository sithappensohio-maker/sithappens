import { useState } from "react";
import { toast } from "sonner";
import { api, formatErr } from "../lib/api";

/**
 * "Share {dog}'s day" on a report card in the client portal.
 *
 * Nothing is public until the owner taps this. It makes a private link
 * (backend domains/growth/share.py) showing the photos and mood tags only —
 * never the staff note or the owner's name — and opens the phone's share
 * sheet (or copies the link). "Stop sharing" takes the link back.
 */
export default function ShareVisitButton({ booking }) {
  const [busy, setBusy] = useState(false);
  const [shared, setShared] = useState(Boolean(booking.report_card_share?.token));
  const dog = booking.dog_name || "my dog";

  const share = async () => {
    setBusy(true);
    let url = "";
    try {
      const { data } = await api.post(`/portal/bookings/${booking.id}/report-card/share`);
      url = `${window.location.origin}${data.url}`;
      setShared(true);
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "Couldn't make a share link.");
      setBusy(false);
      return;
    }
    // The link exists now; how it leaves the phone is best effort.
    if (navigator.share) {
      try { await navigator.share({ title: `${dog}'s day`, text: `Look at ${dog}'s day!`, url }); }
      catch { /* closed the sheet: the link still exists */ }
    } else {
      try {
        await navigator.clipboard.writeText(url);
        toast.success("Link copied. Paste it anywhere to share.");
      } catch {
        window.prompt("Copy this link to share:", url);
      }
    }
    setBusy(false);
  };

  const stop = async () => {
    setBusy(true);
    try {
      await api.delete(`/portal/bookings/${booking.id}/report-card/share`);
      setShared(false);
      toast.success("Stopped sharing. The link no longer works.");
    } catch (e) {
      toast.error(formatErr(e.response?.data?.detail) || "Couldn't stop sharing.");
    }
    setBusy(false);
  };

  return (
    <div className="flex flex-wrap items-center gap-2 mt-3" data-testid={`share-visit-${booking.id}`}>
      <button type="button" onClick={share} disabled={busy} data-testid={`share-visit-${booking.id}-share`}
              className="min-h-[40px] px-3 rounded border border-shGreen/50 text-shGreen text-[12px] font-black uppercase tracking-widest hover:bg-shGreen/10 disabled:opacity-60">
        <i className="fas fa-share-nodes mr-1.5" />{shared ? "Share again" : `Share ${dog}'s day`}
      </button>
      {shared && (
        <button type="button" onClick={stop} disabled={busy} data-testid={`share-visit-${booking.id}-stop`}
                className="min-h-[40px] px-3 text-[11px] font-black uppercase tracking-widest text-gray-400 hover:text-white">
          Stop sharing
        </button>
      )}
      <span className="text-[11px] text-gray-500">Shows the photos and mood tags only.</span>
    </div>
  );
}
