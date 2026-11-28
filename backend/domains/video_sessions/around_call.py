"""Before and after a Video Help Session (stage 2 of the owner's plan).

Before the call, the client can attach ONE short clip of the problem, so the
trainer has seen it before they talk. After it, the trainer writes up the
session and can assign practice. Nothing here is new storage:

  * the clip is a `homework_media` row (the collection every practice video
    already lives in, so it is backed up and follows a dog merge), marked
    with `video_session_id` instead of a homework. Same type check and the
    same 10 MB ceiling as an ordinary practice video: the bytes sit in one
    Mongo document, which has a 16 MB limit;
  * the write-up is kept on the booking (`video.summary` for the client,
    `video.staff_note` for staff only) and mirrored as ONE entry in the
    client's Communication Log (`client_communications`), which is where
    staff already read a client's and a dog's history;
  * practice is ordinary homework, assigned with the existing screens. The
    session only remembers which homework came out of it.

Reads server helpers at call time through `g`, like sessions.py.
"""
from __future__ import annotations

import logging
import uuid
from typing import List, Optional

from fastapi import HTTPException

from domains.backup import deletion_log
from domains.bookings.blocks import pretty_date, pretty_time
from domains.video_sessions import sessions

_log = logging.getLogger(__name__)

NOTE_MAX = 4000
PAST_LIMIT = 10
OPEN_FOR_A_CLIP = ("confirmed", "needs_new_time")


def _own(booking: dict, user: dict) -> None:
    if user.get("role") != "client" or booking.get("client_id") != user.get("client_id"):
        raise HTTPException(status_code=403, detail="Not allowed")


def _staff(g: dict, user: dict) -> bool:
    return user.get("role") in ("admin", "employee") and bool(g["_perms_for"](user).get("booking_edit"))


def _when(booking: dict) -> str:
    return f"{pretty_date(booking.get('date'))} at {pretty_time(booking.get('time') or '')}"


# ───────────────────────────────────────────── the client's clip

async def _drop_media(g: dict, media_id: Optional[str]) -> None:
    if media_id:
        await deletion_log.delete_one(g["db"], "homework_media", {"id": media_id})


async def save_clip(g: dict, booking_id: str, user: dict, *, data: str, filename: str) -> dict:
    """Attach (or replace) the client's clip. Only for their own session,
    and only while it is booked and settled."""
    booking = await sessions.get(g, booking_id)
    _own(booking, user)
    if sessions.state_of(booking) not in OPEN_FOR_A_CLIP:
        raise HTTPException(status_code=409, detail="A clip can be added once the session is booked and paid for, and before it is finished.")
    g["_checked_video_data_url"](data)   # a real video type, never a web page sent as one
    limit = int(g["GENERIC_DAY_VIDEO_MAX_BYTES"])
    approx = (len(data.split(",", 1)[1]) * 3) // 4 if "," in data else 0
    if approx <= 0:
        raise HTTPException(status_code=400, detail="That video file is empty. Please pick it again.")
    if approx > limit:
        raise HTTPException(status_code=400, detail=f"That clip is too large ({approx // (1024 * 1024)} MB). Keep it under "
                                                    f"{limit // (1024 * 1024)} MB: about 10 to 15 seconds.")
    db = g["db"]
    media_id = str(uuid.uuid4())
    name = (str(filename or "").strip() or "clip")[:140]
    await db.homework_media.insert_one({
        "id": media_id, "homework_id": None, "video_session_id": booking_id, "kind": "video", "filename": name,
        "data": data, "uploaded_at": g["now_iso"](), "uploaded_by": user.get("id"),
        "client_id": booking.get("client_id"), "dog_id": booking.get("dog_id"),
    })
    old = (booking.get("video") or {}).get("clip_media_id")
    res = await db.bookings.update_one(
        {"id": booking_id, sessions.FLAG: True, "status": "approved"},
        {"$set": {"video.clip_media_id": media_id, "video.clip_filename": name, "video.clip_uploaded_at": g["now_iso"]()}})
    if res.matched_count != 1:   # it closed while the file was uploading: keep nothing
        await _drop_media(g, media_id)
        raise HTTPException(status_code=409, detail="This video session just changed. Refresh and try again.")
    if old and old != media_id:
        await _drop_media(g, old)   # one clip per session: the new one replaces it
    return await sessions.get(g, booking_id)


async def remove_clip(g: dict, booking_id: str, user: dict) -> dict:
    booking = await sessions.get(g, booking_id)
    _own(booking, user)
    old = (booking.get("video") or {}).get("clip_media_id")
    if not old:
        return booking
    await g["db"].bookings.update_one(
        {"id": booking_id, "video.clip_media_id": old},
        {"$unset": {"video.clip_media_id": "", "video.clip_filename": "", "video.clip_uploaded_at": ""}})
    await _drop_media(g, old)
    return await sessions.get(g, booking_id)


async def get_clip(g: dict, booking_id: str, user: dict) -> dict:
    """The clip itself, for the client who sent it or staff who run bookings."""
    booking = await sessions.get(g, booking_id)
    is_owner = user.get("role") == "client" and booking.get("client_id") == user.get("client_id")
    if not is_owner and not _staff(g, user):
        raise HTTPException(status_code=403, detail="Not allowed")
    media_id = (booking.get("video") or {}).get("clip_media_id")
    row = await g["db"].homework_media.find_one(
        {"id": media_id, "video_session_id": booking_id}, {"_id": 0}) if media_id else None
    if not row or not row.get("data"):
        raise HTTPException(status_code=404, detail="There is no clip on this video session.")
    return {"id": row["id"], "kind": "video", "filename": row.get("filename") or "clip", "data": row["data"],
            "uploaded_at": row.get("uploaded_at") or ""}


# ───────────────────────────────────────────── the trainer's write-up

def _log_text(booking: dict, summary: str, staff_note: str) -> str:
    parts = [f"Video help session with {booking.get('dog_name') or 'the dog'}, {_when(booking)}."]
    if summary:
        parts.append(f"Sent to the client: {summary}")
    if staff_note:
        parts.append(f"Staff note: {staff_note}")
    return "\n".join(parts)


async def save_notes(g: dict, booking_id: str, user: dict, *, summary: str, staff_note: str) -> dict:
    """Save the write-up. `summary` is for the client (shown in their portal,
    emailed the first time); `staff_note` is never shown to them. Both are
    mirrored as one Communication Log entry on the client's record."""
    booking = await sessions.get(g, booking_id)
    if booking.get("status") not in ("approved", "completed") or not sessions.confirmed(booking):
        raise HTTPException(status_code=409, detail="Notes can be written on a session that is booked or done, not a cancelled or unpaid one.")
    summary, staff_note = str(summary or "").strip()[:NOTE_MAX], str(staff_note or "").strip()[:NOTE_MAX]
    db, v = g["db"], booking.get("video") or {}
    who = user.get("display_name") or user.get("name") or user.get("email") or ""
    now = g["now_iso"]()
    comm_id = v.get("note_comm_id")
    unset = {}
    if summary or staff_note:
        text = _log_text(booking, summary, staff_note)
        if comm_id and await db.client_communications.find_one({"id": comm_id}, {"_id": 1}):
            await db.client_communications.update_one({"id": comm_id}, {"$set": {"summary": text, "updated_at": now}})
        else:
            comm_id = str(uuid.uuid4())
            await db.client_communications.insert_one({
                "id": comm_id, "client_id": booking.get("client_id"), "client_name": booking.get("client_name") or "",
                "dog_id": booking.get("dog_id"), "type": "general", "summary": text,
                "occurred_at": now, "follow_up_required": False, "follow_up_date": None, "created_at": now,
                "created_by_id": user.get("id"), "created_by_name": who, "video_session_id": booking_id,
            })
    elif comm_id:   # both cleared: nothing left to say on the record
        await deletion_log.delete_one(db, "client_communications", {"id": comm_id})
        comm_id, unset = None, {"video.note_comm_id": ""}
    update = {"$set": {"video.summary": summary, "video.staff_note": staff_note, "video.notes_at": now,
                       "video.notes_by": user.get("id"), "video.notes_by_name": who,
                       **({"video.note_comm_id": comm_id} if comm_id else {})}}
    if unset:
        update["$unset"] = unset
    await db.bookings.update_one({"id": booking_id, sessions.FLAG: True}, update)
    after = await sessions.get(g, booking_id)
    if summary and not v.get("summary_emailed_at"):
        await _email_summary(g, after, summary)
    return after


async def _email_summary(g: dict, booking: dict, summary: str) -> None:
    """The client's copy, once. Never fails the save."""
    try:
        client = await g["db"].clients.find_one({"id": booking.get("client_id")}, {"_id": 0})
        if not client or not client.get("email"):
            return
        if await g["email_service"].notify_client_video_session_summary(booking, client, summary):
            await g["db"].bookings.update_one({"id": booking["id"]}, {"$set": {"video.summary_emailed_at": g["now_iso"]()}})
    except Exception as exc:
        _log.warning("video session summary email failed for %s: %s", booking.get("id"), exc)


# ───────────────────────────────────────────── practice that came out of it

async def link_homework(g: dict, booking_id: str, homework_id: str) -> dict:
    """Remember that this homework was assigned from this session."""
    booking = await sessions.get(g, booking_id)
    hw = await g["db"].homework.find_one({"id": homework_id}, {"_id": 0, "id": 1, "dog_id": 1})
    if not hw:
        raise HTTPException(status_code=404, detail="That practice wasn't found.")
    if hw.get("dog_id") != booking.get("dog_id"):
        raise HTTPException(status_code=400, detail=f"That practice is for a different dog than this session ({booking.get('dog_name') or 'the dog'}).")
    await g["db"].bookings.update_one({"id": booking_id, sessions.FLAG: True}, {"$addToSet": {"video.homework_ids": homework_id}})
    return await sessions.get(g, booking_id)


async def homework_titles(g: dict, rows: List[dict]) -> dict:
    """{homework_id: {id, title, status}} for every homework these sessions point at (one read)."""
    ids = sorted({h for b in rows for h in ((b.get("video") or {}).get("homework_ids") or [])})
    if not ids:
        return {}
    found = await g["db"].homework.find({"id": {"$in": ids}}, {"_id": 0, "id": 1, "title": 1, "status": 1}).to_list(None)
    return {h["id"]: h for h in found}


def homework_of(booking: dict, titles: dict) -> List[dict]:
    return [titles[h] for h in ((booking.get("video") or {}).get("homework_ids") or []) if h in titles]


# ───────────────────────────────────────────── the client's finished sessions

async def client_past(g: dict, client_id: str) -> List[dict]:
    """A client's finished sessions, newest first, with what the trainer sent them."""
    rows = await g["db"].bookings.find(
        {sessions.FLAG: True, "client_id": client_id, "status": "completed"}, {"_id": 0},
    ).sort([("date", -1), ("time", -1)]).to_list(PAST_LIMIT)
    titles = await homework_titles(g, rows)
    out = []
    for b in rows:
        s = sessions.view(g, b, join_url="", staff=False)
        s["practice"] = [{"id": h["id"], "title": h.get("title") or "Practice"} for h in homework_of(b, titles)]
        out.append(s)
    return out
