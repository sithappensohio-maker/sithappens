import { useEffect, useState } from "react";
import { api, formatErr } from "../../lib/api";
import { formatTime12 } from "../../lib/videoSessions";
import ModalSurface from "../premium/ModalSurface";

/**
 * Plays the clip a client attached to a video session. The clip is fetched
 * only when this opens (it can be several megabytes), from
 * GET /video-sessions/{id}/clip, which lets in the client who sent it and
 * staff who run bookings.
 */
export default function VideoClipModal({ session, onClose }) {
  const [clip, setClip] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    api.get(`/video-sessions/${session.id}/clip`)
      .then((r) => { if (live) setClip(r.data); })
      .catch((e) => { if (live) setError(formatErr(e?.response?.data?.detail) || "Couldn't load the clip. Please try again."); });
    return () => { live = false; };
  }, [session.id]);

  return (
    <ModalSurface title={`Clip from ${session.client_name || session.dog_name}`} onClose={onClose} maxWidth="max-w-2xl" testId="video-clip-modal">
      <p className="text-[14px] text-shTextMuted mb-3">
        {session.dog_name} · session on {session.date_label} at {formatTime12(session.time)}
      </p>
      {error && <p className="text-[14px] text-red-400" role="alert" data-testid="video-clip-error">{error}</p>}
      {!clip && !error && <p className="text-[14px] text-shTextMuted" data-testid="video-clip-loading">Loading the clip…</p>}
      {clip && (
        // eslint-disable-next-line jsx-a11y/media-has-caption -- a client's own phone clip has no captions
        <video src={clip.data} controls playsInline preload="metadata" data-testid="video-clip-player"
               className="w-full max-h-[60vh] rounded-lg bg-black" />
      )}
    </ModalSurface>
  );
}
