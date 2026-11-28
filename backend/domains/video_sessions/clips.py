"""The video a client sends: before a Video Help Session, or with a question.

Owner, 2026-11-28: "the videos would definitely need to be at least a few
minutes". A few minutes of phone video is hundreds of megabytes, so a clip
cannot live inside a database record (16 MB ceiling) or arrive in one
request (the web server refuses anything over 25 MB). So:

  * the client picks ONE video. The browser sends it in pieces of
    CHUNK_BYTES and the server puts them back together into one file — the
    same way a large backup is uploaded (domains/backup/restore_jobs.py).
    A piece sent twice simply replaces itself, so a retry is always safe;
  * the file is kept on disk in its own folder inside the School media
    folder (the one place the server already keeps video files, so it
    survives a rebuild). Its `homework_media` row holds the facts about it
    and is marked with what it belongs to, not a homework;
  * clips are NOT in the nightly media archive: that archive is rewritten
    in full every night, and gigabytes of clips would be copied each time.
    A clip is something to watch, not a business record;
  * for the same reason a clip is removed CLIP_KEEP_DAYS after the thing it
    belongs to is over, so the disk does not fill;
  * it is played from a short-lived signed link, because a <video> tag
    cannot send a login. The link names one clip, expires, and supports
    byte ranges (seeking, and iPhones will not play without them).

A clip belongs to one of two things (`Owner`): a video session (a booking),
or a question a client sent with "I need help" (a `help_requests` row, see
questions.py). One clip each: a new one replaces the old one.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

from fastapi import HTTPException
from fastapi.responses import Response, StreamingResponse

from domains.backup import deletion_log
from domains.video_sessions import sessions

_log = logging.getLogger(__name__)

CLIP_DIR = "video_session_clips"           # inside the School media folder
MAX_BYTES = 1024 * 1024 * 1024             # 1 GB: roughly 5 to 10 minutes of phone video
CHUNK_BYTES = 8 * 1024 * 1024              # what the browser sends at a time (the web server's limit is 25 MB)
MAX_CHUNK_BYTES = 12 * 1024 * 1024
SPARE_BYTES = 2 * 1024 * 1024 * 1024       # refuse an upload that would leave the disk with less than this
STALE_UPLOAD_HOURS = 24                    # an upload nobody finished
CLIP_KEEP_DAYS = 30                        # after the session is over, or the question answered
LINK_MINUTES = 180                         # how long a watch link works
OPEN_FOR_A_CLIP = ("confirmed", "needs_new_time")
QUESTION_TYPE = "training"                 # help_requests.type of a dog-training question
QUESTION_OPEN = ("new", "reviewed")        # not answered or closed yet
MIME_EXT = {"video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm", "video/x-m4v": ".m4v", "video/3gpp": ".3gp"}
_UPLOAD_ID = re.compile(r"^[0-9a-f]{32}$")
_TOKEN_KIND = "video_session_clip"


# ───────────────────────────────────────────── where clips live

def root(g: dict) -> Path:
    return Path(str(g["SCHOOL_MEDIA_ROOT"])).resolve() / CLIP_DIR


def _incoming(g: dict, upload_id: str) -> Path:
    if not _UPLOAD_ID.match(str(upload_id or "")):
        raise HTTPException(status_code=404, detail="Upload not found. Please start it again.")
    return root(g) / "_incoming" / upload_id


def _safe_file(g: dict, row: Optional[dict]) -> Optional[Path]:
    """The clip's file, only if it really is a file inside the clips folder
    (a path in the database is never trusted on its own)."""
    raw = (row or {}).get("storage_path")
    if not raw:
        return None
    try:
        base, path = root(g), Path(raw).resolve()
        return path if base in path.parents and path.is_file() else None
    except Exception:
        return None


def _mb(n: int) -> str:
    return f"{n / (1024 * 1024):.0f} MB" if n < 1024 * 1024 * 1024 else f"{n / (1024 * 1024 * 1024):.1f} GB"


async def _drop(g: dict, media_id: Optional[str]) -> None:
    """Remove one clip: its record (through the deletion log) and its file."""
    if not media_id:
        return
    row = await g["db"].homework_media.find_one({"id": media_id}, {"_id": 0, "storage_path": 1})
    await deletion_log.delete_one(g["db"], "homework_media", {"id": media_id})
    path = _safe_file(g, row)
    if path:
        try:
            path.unlink(missing_ok=True)
        except OSError as exc:
            _log.warning("could not remove clip file %s: %s", path, exc)


# ───────────────────────────────────────────── what a clip belongs to

class Owner:
    """A video session or a client's question: the thing one clip is attached to."""

    def __init__(self, kind: str, doc: dict):
        self.kind, self.doc = kind, doc
        self.is_session = kind == "session"
        self.id, self.client_id, self.dog_id = doc["id"], doc.get("client_id"), doc.get("dog_id")
        self.collection = "bookings" if self.is_session else "help_requests"
        self.marker = "video_session_id" if self.is_session else "help_request_id"   # on the homework_media row
        self.prefix = "video." if self.is_session else ""                            # where its clip_* fields live

    @property
    def media_id(self) -> Optional[str]:
        return ((self.doc.get("video") or {}) if self.is_session else self.doc).get("clip_media_id")

    def is_open(self) -> bool:
        if self.is_session:
            return sessions.state_of(self.doc) in OPEN_FOR_A_CLIP
        return self.doc.get("status") in QUESTION_OPEN

    @property
    def not_open(self) -> str:
        if self.is_session:
            return "A video can be added once the session is booked and paid for, and before it is finished."
        return "This question has been answered, so a video can't be added to it. Please send a new question."

    def live_filter(self) -> dict:
        """Matches only while it can still take a clip (a write guarded by this
        loses to a cancel or an answer that landed meanwhile)."""
        if self.is_session:
            return {"id": self.id, sessions.FLAG: True, "status": "approved"}
        return {"id": self.id, "type": QUESTION_TYPE, "status": {"$in": list(QUESTION_OPEN)}}

    def allow_client(self, user: dict) -> None:
        if user.get("role") != "client" or self.client_id != user.get("client_id"):
            raise HTTPException(status_code=403, detail="Not allowed")

    def fields(self, **values) -> dict:
        return {f"{self.prefix}{k}": v for k, v in values.items()}


async def owner(g: dict, kind: str, owner_id: str) -> Owner:
    if kind == "session":
        return Owner("session", await sessions.get(g, owner_id))
    row = await g["db"].help_requests.find_one({"id": owner_id, "type": QUESTION_TYPE}, {"_id": 0})
    if not row:
        raise HTTPException(status_code=404, detail="That question wasn't found.")
    return Owner("question", row)


async def _reload(g: dict, own: Owner) -> dict:
    return (await owner(g, own.kind, own.id)).doc


# ───────────────────────────────────────────── uploading, in pieces

async def start(g: dict, kind: str, owner_id: str, user: dict, *, filename: str, size_bytes: int, mime: str) -> dict:
    own = await owner(g, kind, owner_id)
    own.allow_client(user)
    if not own.is_open():
        raise HTTPException(status_code=409, detail=own.not_open)
    mime = str(mime or "").lower().strip()
    if mime not in MIME_EXT:
        raise HTTPException(status_code=400, detail="Please pick a video file (MP4, MOV, WebM or 3GP).")
    size = int(size_bytes or 0)
    if size <= 0:
        raise HTTPException(status_code=400, detail="That video file is empty. Please pick it again.")
    if size > MAX_BYTES:
        raise HTTPException(status_code=400, detail=f"That clip is too large ({_mb(size)}). Keep it under {_mb(MAX_BYTES)}: "
                                                    "a few minutes of video.")
    await prune(g)
    base = root(g)
    base.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(base).free < size + SPARE_BYTES:
        raise HTTPException(status_code=507, detail="We can't take a video right now. Please message us and we'll sort it out.")
    upload_id = uuid.uuid4().hex
    folder = _incoming(g, upload_id)
    folder.mkdir(parents=True, exist_ok=True)
    meta = {"upload_id": upload_id, "owner_kind": own.kind, "owner_id": own.id, "client_id": own.client_id,
            "filename": (str(filename or "").strip() or "clip")[:140], "size_bytes": size, "mime": mime,
            "created_at": g["now_iso"]()}
    (folder / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    return {"upload_id": upload_id, "chunk_bytes": CHUNK_BYTES}


def _meta(g: dict, kind: str, owner_id: str, upload_id: str, user: dict) -> tuple:
    folder = _incoming(g, upload_id)
    try:
        meta = json.loads((folder / "meta.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        raise HTTPException(status_code=404, detail="Upload not found. Please start it again.")
    wrong_thing = (meta.get("owner_kind"), meta.get("owner_id")) != (kind, owner_id)
    if wrong_thing or meta.get("client_id") != user.get("client_id") or user.get("role") != "client":
        raise HTTPException(status_code=403, detail="Not allowed")
    return folder, meta


def put_chunk(g: dict, kind: str, owner_id: str, upload_id: str, offset: int, data: bytes, user: dict) -> dict:
    """One piece, stored as its own file named by where it starts."""
    folder, meta = _meta(g, kind, owner_id, upload_id, user)
    if not data or len(data) > MAX_CHUNK_BYTES:
        raise HTTPException(status_code=400, detail="That piece of the video is the wrong size. Please try the upload again.")
    if offset < 0 or offset + len(data) > int(meta["size_bytes"]):
        raise HTTPException(status_code=400, detail="That piece falls outside the video. Please try the upload again.")
    final = folder / f"{offset:015d}.chunk"
    temp = folder / f"{offset:015d}.{uuid.uuid4().hex[:8]}.tmp"
    temp.write_bytes(data)
    os.replace(temp, final)
    return {"ok": True, "offset": offset, "bytes": len(data)}


def abort(g: dict, kind: str, owner_id: str, upload_id: str, user: dict) -> dict:
    folder, _meta_ = _meta(g, kind, owner_id, upload_id, user)
    shutil.rmtree(folder, ignore_errors=True)
    return {"ok": True}


async def finish(g: dict, kind: str, owner_id: str, upload_id: str, user: dict) -> dict:
    """Put the pieces together into one file and attach it. Returns the
    session or question as it now is."""
    folder, meta = _meta(g, kind, owner_id, upload_id, user)
    own = await owner(g, kind, owner_id)
    own.allow_client(user)
    if not own.is_open():
        shutil.rmtree(folder, ignore_errors=True)
        raise HTTPException(status_code=409, detail="This changed while the video was uploading, so it wasn't added.")
    size = int(meta["size_bytes"])
    pieces = sorted((int(p.name.split(".", 1)[0]), p) for p in folder.iterdir() if p.name.endswith(".chunk"))
    expected = 0
    for begins, piece in pieces:
        if begins != expected:
            raise HTTPException(status_code=409, detail="Some of the video didn't arrive. Please try the upload again.",
                                headers={"X-Expected-Offset": str(expected)})
        expected += piece.stat().st_size
    if expected != size:
        raise HTTPException(status_code=409, detail="The video didn't finish uploading. Please try again.",
                            headers={"X-Expected-Offset": str(expected)})
    media_id = str(uuid.uuid4())
    final = root(g) / f"{media_id}{MIME_EXT[meta['mime']]}"
    temp = root(g) / f"{media_id}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        with open(temp, "wb") as out:
            for _begins, piece in pieces:
                with open(piece, "rb") as src:
                    shutil.copyfileobj(src, out, 1024 * 1024)
        os.replace(temp, final)
    finally:
        if temp.exists():
            temp.unlink(missing_ok=True)
        shutil.rmtree(folder, ignore_errors=True)
    db, now = g["db"], g["now_iso"]()
    try:
        await db.homework_media.insert_one({
            "id": media_id, "homework_id": None, own.marker: own.id, "kind": "video",
            "filename": meta["filename"], "mime": meta["mime"], "size_bytes": size,
            "storage_path": str(final), "storage_backend": "filesystem",
            "uploaded_at": now, "uploaded_by": user.get("id"),
            "client_id": own.client_id, "dog_id": own.dog_id,
        })
        old = own.media_id
        res = await db[own.collection].update_one(
            own.live_filter(),
            {"$set": own.fields(clip_media_id=media_id, clip_filename=meta["filename"], clip_size_bytes=size, clip_uploaded_at=now)})
    except Exception:
        final.unlink(missing_ok=True)
        raise
    if res.matched_count != 1:   # it closed while the file was being put together: keep nothing
        await _drop(g, media_id)
        raise HTTPException(status_code=409, detail="This just changed. Refresh and try again.")
    if old and old != media_id:
        await _drop(g, old)      # one clip each: the new one replaces it
    return await _reload(g, own)


async def remove(g: dict, kind: str, owner_id: str, user: dict) -> dict:
    own = await owner(g, kind, owner_id)
    own.allow_client(user)
    await _detach(g, own)
    return await _reload(g, own)


async def _detach(g: dict, own: Owner) -> None:
    old = own.media_id
    if not old:
        return
    await g["db"][own.collection].update_one(
        {"id": own.id, f"{own.prefix}clip_media_id": old},
        {"$unset": own.fields(clip_media_id="", clip_filename="", clip_size_bytes="", clip_uploaded_at="")})
    await _drop(g, old)


# ───────────────────────────────────────────── watching

async def watch_link(g: dict, kind: str, owner_id: str, user: dict) -> dict:
    """Facts about the clip and a short-lived link that plays it, for the
    client who sent it or staff who run bookings."""
    own = await owner(g, kind, owner_id)
    is_owner = user.get("role") == "client" and own.client_id == user.get("client_id")
    is_staff = user.get("role") in ("admin", "employee") and bool(g["_perms_for"](user).get("booking_edit"))
    if not is_owner and not is_staff:
        raise HTTPException(status_code=403, detail="Not allowed")
    row = await g["db"].homework_media.find_one({"id": own.media_id, own.marker: own.id}, {"_id": 0}) if own.media_id else None
    if not row:
        raise HTTPException(status_code=404, detail="There is no video on this.")
    if not _safe_file(g, row):
        raise HTTPException(status_code=404, detail="This video's file is no longer on the server. Ask the client to send it again.")
    expires = datetime.now(timezone.utc) + timedelta(minutes=LINK_MINUTES)

    def link(**extra) -> str:
        token = g["jwt"].encode({"kind": _TOKEN_KIND, "mid": row["id"], "exp": int(expires.timestamp()), **extra},
                                g["JWT_SECRET"], algorithm=g["JWT_ALG"])
        return f"/video-sessions/clip-stream/{token}"

    out = {"id": row["id"], "kind": "video", "filename": row.get("filename") or "clip", "mime": row.get("mime") or "video/mp4",
           "size_bytes": int(row.get("size_bytes") or 0), "uploaded_at": row.get("uploaded_at") or "",
           "stream_path": link(),
           "keep_days": keep_days(await g["get_settings"]())}
    if is_staff:
        # A second link that SAVES the file instead of playing it. Videos are
        # not in the backups and are deleted after the keep time, so this is
        # how staff hold on to one that matters.
        out["download_path"] = link(dl=1)
    return out


def _byte_range(header: Optional[str], size: int) -> Optional[tuple]:
    """(start, end) for a "bytes=a-b" header; None when there is no usable
    range (send it all); (-1, -1) when the range can't be satisfied."""
    if not header or not header.strip().lower().startswith("bytes="):
        return None
    spec = header.split("=", 1)[1].split(",", 1)[0].strip()
    first, _, last = spec.partition("-")
    try:
        if first == "":
            length = int(last)
            if length <= 0:
                return (-1, -1)
            return (max(0, size - length), size - 1)
        start = int(first)
        end = int(last) if last else size - 1
    except ValueError:
        return None
    if start >= size or start > end:
        return (-1, -1)
    return (start, min(end, size - 1))


async def stream(g: dict, token: str, range_header: Optional[str]):
    """Play a clip from its signed link. No login: the link is the permission,
    names one clip and expires. Only a file inside the clips folder is ever
    served, so a link can never reach other media."""
    try:
        claims = g["jwt"].decode(token, g["JWT_SECRET"], algorithms=[g["JWT_ALG"]])
    except Exception:
        raise HTTPException(status_code=403, detail="This link has expired. Open the video again.")
    if claims.get("kind") != _TOKEN_KIND or not claims.get("mid"):
        raise HTTPException(status_code=403, detail="This link has expired. Open the video again.")
    row = await g["db"].homework_media.find_one({"id": claims["mid"]}, {"_id": 0})
    path = _safe_file(g, row)
    if not path:
        raise HTTPException(status_code=404, detail="This video is no longer on the server.")
    mime = row.get("mime") if row.get("mime") in MIME_EXT else "application/octet-stream"
    size = path.stat().st_size
    disposition = "inline"
    if claims.get("dl"):   # the staff "Save a copy" link: download under its own name
        ext = MIME_EXT.get(row.get("mime"), "")
        stem = re.sub(r"[^A-Za-z0-9 ._-]+", "_", str(row.get("filename") or "client-video")).strip(" .") or "client-video"
        if ext and not stem.lower().endswith(ext):
            stem = f"{stem.rsplit('.', 1)[0] if '.' in stem else stem}{ext}"
        disposition = f'attachment; filename="{stem[:120]}"'
    headers = {"Accept-Ranges": "bytes", "X-Content-Type-Options": "nosniff", "Content-Disposition": disposition,
               "Cache-Control": "private, no-store"}
    wanted = _byte_range(range_header, size)
    if wanted == (-1, -1):
        return Response(status_code=416, headers={**headers, "Content-Range": f"bytes */{size}"})
    start, end = wanted if wanted else (0, size - 1)
    length = end - start + 1
    headers["Content-Length"] = str(length)
    if wanted:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"

    def body():
        left = length
        with open(path, "rb") as fh:
            fh.seek(start)
            while left > 0:
                block = fh.read(min(256 * 1024, left))
                if not block:
                    break
                left -= len(block)
                yield block

    return StreamingResponse(body(), status_code=206 if wanted else 200, media_type=mime, headers=headers)


# ───────────────────────────────────────────── keeping the disk from filling

def keep_days(settings: Optional[dict]) -> int:
    """How long a finished session's (or answered question's) video is
    kept: the owner's choice in Setup, CLIP_KEEP_DAYS until they make one."""
    return sessions.config(settings)["clip_keep_days"]


async def prune(g: dict) -> dict:
    """Clear uploads nobody finished, and clips whose session ended (or whose
    question was answered) longer ago than the owner keeps them. Cheap, and
    safe to run any number of times. Runs once a day from the scheduler, and
    whenever staff open Video Sessions."""
    out = {"stale_uploads": 0, "old_clips": 0}
    incoming = root(g) / "_incoming"
    if incoming.is_dir():
        cutoff = time.time() - STALE_UPLOAD_HOURS * 3600
        for folder in incoming.iterdir():
            try:
                if folder.is_dir() and folder.stat().st_mtime < cutoff:
                    shutil.rmtree(folder, ignore_errors=True)
                    out["stale_uploads"] += 1
            except OSError:
                pass
    db = g["db"]
    keep = keep_days(await g["get_settings"]())
    before_day = (g["business_today"]() - timedelta(days=keep)).isoformat()
    old_sessions = await db.bookings.find(
        {sessions.FLAG: True, "video.clip_media_id": {"$type": "string"}, "status": {"$ne": "approved"}, "date": {"$lt": before_day}},
        {"_id": 0}).to_list(200)
    before_time = (datetime.now(timezone.utc) - timedelta(days=keep)).isoformat()
    old_questions = await db.help_requests.find(
        {"type": QUESTION_TYPE, "clip_media_id": {"$type": "string"}, "status": {"$nin": list(QUESTION_OPEN)},
         "updated_at": {"$lt": before_time}}, {"_id": 0}).to_list(200)
    for kind, rows in (("session", old_sessions), ("question", old_questions)):
        for row in rows:
            await _detach(g, Owner(kind, row))
            out["old_clips"] += 1
    return out
