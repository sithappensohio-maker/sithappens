import { useEffect, useState } from "react";
import { API_BASE, api, formatErr } from "../../lib/api";
import { formatBytes } from "../../lib/videoClipUpload";
import { formatTime12 } from "../../lib/videoSessions";
import ModalSurface from "../premium/ModalSurface";

/**
 * Plays the video a client attached to a video session.
 *
 * A clip can be several minutes long, so it is streamed, not downloaded
 * first: GET /video-sessions/{id}/clip (the client who sent it, or staff who
 * run bookings) hands back a short-lived link, and the <video> tag plays
 * straight from that. A <video> tag can't send a login, which is why the
 * link itself carries the permission.
 */
export default function VideoClipModal({ session, question, onClose }) {
  // The video belongs to a session, or to a question a client asked.
  const about = question || session;
  const clipUrl = question ? `/video-questions/${question.id}/clip` : `/video-sessions/${session.id}/clip`;
  const [clip, setClip] = useState(null);
  const [error, setError] = useState("");
  const [playError, setPlayError] = useState(false);

  useEffect(() => {
    let live = true;
    api.get(clipUrl)
      .then((r) => { if (live) setClip(r.data); })
      .catch((e) => { if (live) setError(formatErr(e?.response?.data?.detail) || "Couldn't load the video. Please try again."); });
    return () => { live = false; };
  }, [clipUrl]);

  return (
    <ModalSurface title={`Video from ${about.client_name || about.dog_name}`} onClose={onClose} maxWidth="max-w-2xl" testId="video-clip-modal">
      <p className="text-[14px] text-shTextMuted mb-3">
        {question
          ? `${question.dog_name} · sent with their question`
          : `${session.dog_name} · session on ${session.date_label} at ${formatTime12(session.time)}`}
        {clip?.size_bytes ? ` · ${formatBytes(clip.size_bytes)}` : ""}
      </p>
      {error && <p className="text-[14px] text-red-400" role="alert" data-testid="video-clip-error">{error}</p>}
      {!clip && !error && <p className="text-[14px] text-shTextMuted" data-testid="video-clip-loading">Loading the video…</p>}
      {clip && (
        // eslint-disable-next-line jsx-a11y/media-has-caption -- a client's own phone video has no captions
        <video src={`${API_BASE}${clip.stream_path}`} controls playsInline preload="metadata" data-testid="video-clip-player"
               onError={() => setPlayError(true)} className="w-full max-h-[60vh] rounded-lg bg-black" />
      )}
      {clip?.download_path && (
        // Staff only (the server sends this link to nobody else): the video is
        // cleared after the keep time and is not in the backups.
        <p className="text-[14px] text-shTextMuted mt-3" data-testid="video-clip-keep">
          <a href={`${API_BASE}${clip.download_path}`} download className="underline text-shText font-bold" data-testid="video-clip-download">
            <i className="fas fa-download mr-2" />Save a copy
          </a>
          {clip.keep_days ? ` · kept here for ${clip.keep_days === 365 ? "1 year" : `${clip.keep_days} days`} after the ${question ? "question is answered" : "session"}` : ""}
        </p>
      )}
      {playError && (
        <p className="text-[14px] text-shTextMuted mt-2" data-testid="video-clip-play-error">
          This browser couldn't play the video. Close this and open it again; if it still won't play, the file may be in a
          format this browser doesn't support.
        </p>
      )}
    </ModalSurface>
  );
}
