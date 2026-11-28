// Sends ONE video for a video session, in pieces.
//
// The client picks a single file and sees a single progress bar. Behind it
// the file is cut into pieces (the size the server asks for) because the web
// server refuses any one request over 25 MB, and a few minutes of phone video
// is hundreds of megabytes. The server puts the pieces back into one file
// (backend/domains/video_sessions/clips.py). A piece that fails is sent
// again on its own; sending a piece twice is harmless.
import { api } from "./api";

const TRIES_PER_PIECE = 4;
export const VIDEO_TYPES = ["video/mp4", "video/quicktime", "video/webm", "video/x-m4v", "video/3gpp"];

export function formatBytes(n) {
  const bytes = Number(n) || 0;
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

// Why this file can't be sent, in words for the client; "" when it can.
export function clipProblem(file, maxBytes) {
  if (!file) return "Please pick a video.";
  const type = String(file.type || "").toLowerCase();
  if (!VIDEO_TYPES.includes(type)) {
    return type.startsWith("video/")
      ? "That kind of video isn't supported. Please send an MP4 or MOV (the usual phone formats)."
      : "Please pick a video file.";
  }
  if (!file.size) return "That video file is empty. Please pick it again.";
  if (maxBytes && file.size > maxBytes) {
    return `That video is ${formatBytes(file.size)}. The most we can take is ${formatBytes(maxBytes)}: a few minutes of video.`;
  }
  return "";
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Where the pieces of a clip are sent: a clip belongs to a video session, or
// to a question a client asked ("I need help").
export function clipUploadBase(kind, id) {
  return kind === "question" ? `/portal/video-questions/${id}/clip/uploads` : `/portal/video-sessions/${id}/clip/uploads`;
}

/**
 * Upload `file` as the clip for a session (pass its id) or for anything
 * else (pass a path from clipUploadBase). `onProgress(fraction)` is called
 * as pieces land (0..1). `shouldStop()` is polled between pieces; returning
 * true abandons the upload. Resolves with the session as the server now has
 * it; rejects with the request error (or an Error named "ClipUploadStopped").
 */
export async function uploadClip(target, file, { onProgress = () => {}, shouldStop = () => false, retryDelayMs = 1500 } = {}) {
  const base = String(target).startsWith("/") ? target : clipUploadBase("session", target);
  const { data: started } = await api.post(base, {
    filename: file.name || "clip", size_bytes: file.size, mime: String(file.type || "").toLowerCase(),
  });
  const pieceBytes = Number(started.chunk_bytes) || 8 * 1024 * 1024;
  const uploadId = started.upload_id;
  const abandon = () => api.delete(`${base}/${uploadId}`).catch(() => {});
  onProgress(0);
  try {
    for (let offset = 0; offset < file.size; offset += pieceBytes) {
      if (shouldStop()) {
        const stopped = new Error("stopped");
        stopped.name = "ClipUploadStopped";
        throw stopped;
      }
      const piece = file.slice(offset, Math.min(offset + pieceBytes, file.size));
      for (let attempt = 1; ; attempt++) {
        try {
          await api.put(`${base}/${uploadId}/chunks/${offset}`, piece, {
            headers: { "Content-Type": "application/octet-stream" },
          });
          break;
        } catch (e) {
          const status = e?.response?.status;
          // The server said no (not ours, wrong size, gone): trying again won't help.
          if ((status && status >= 400 && status < 500) || attempt >= TRIES_PER_PIECE) throw e;
          await pause(retryDelayMs * attempt);
        }
      }
      onProgress(Math.min(1, (offset + piece.size) / file.size));
    }
    const { data } = await api.post(`${base}/${uploadId}/finish`);
    return data;
  } catch (e) {
    await abandon();
    throw e;
  }
}
