""""I need help": a client asks a dog-training question (stage 3 of the plan).

A client describes a problem from their portal, optionally with a video of
it. Staff answer in writing, or book them a video session. Nothing here is a
new channel:

  * a question is a row in `help_requests`, the collection the portal's
    "Need Help?" button already writes (feedback, problems, booking help).
    It has its own `type` ("training"), so the app-support notes and the
    training questions sit in one place but are told apart. Because it is
    that collection, a new question already emails staff, already counts in
    Action Required, and is already in every backup;
  * what is new is that staff can REPLY (the old channel deliberately had no
    replies): the answer is kept on the question, shown in the client's
    portal and emailed to them once;
  * the optional video is a clip, exactly like the one sent before a session
    (clips.py);
  * a question is offered only where video sessions are (a call link saved,
    booking switched on), so nothing new appears for clients until the owner
    has set video sessions up.

Statuses are the collection's own: "new" (unanswered), "reviewed" (seen, not
answered yet), "resolved" (answered, or closed without an answer).
"""
from __future__ import annotations

import logging
import uuid
from typing import List, Optional

from fastapi import HTTPException

from domains.video_sessions import clips, sessions

_log = logging.getLogger(__name__)

TYPE = clips.QUESTION_TYPE
MESSAGE_MAX = 4000
CLIENT_LIST_LIMIT = 10
OPEN = clips.QUESTION_OPEN


def view(row: dict, *, staff: bool) -> dict:
    out = {
        "id": row.get("id"), "dog_id": row.get("dog_id"), "dog_name": row.get("dog_name") or "",
        "message": row.get("message") or "", "status": row.get("status"),
        "answered": bool(row.get("reply")) or bool(row.get("session_id")),
        "open": row.get("status") in OPEN,
        "created_at": row.get("created_at") or "",
        "reply": row.get("reply") or "", "replied_at": row.get("replied_at") or "",
        "suggest_session": bool(row.get("suggest_session")),   # the answer invites them to book a session
        "session_id": row.get("session_id") or "",             # a session staff booked for them from this
        "has_clip": bool(row.get("clip_media_id")), "clip_filename": row.get("clip_filename") or "",
        "clip_size_bytes": int(row.get("clip_size_bytes") or 0),
    }
    if staff:
        out.update({"client_id": row.get("client_id"), "client_name": row.get("client_name") or "",
                    "replied_by_name": row.get("replied_by_name") or "", "closed_without_reply": bool(row.get("closed_without_reply"))})
    return out


async def _get(g: dict, question_id: str) -> dict:
    row = await g["db"].help_requests.find_one({"id": question_id, "type": TYPE}, {"_id": 0})
    if not row:
        raise HTTPException(status_code=404, detail="That question wasn't found.")
    return row


async def ask(g: dict, user: dict, *, dog_id: str, message: str) -> dict:
    """A client sends a question about one of their own dogs."""
    client_id = user.get("client_id")
    if user.get("role") != "client" or not client_id:
        raise HTTPException(status_code=403, detail="Client account required")
    cfg, svc = sessions.config(await g["get_settings"]()), await sessions.service(g)
    if not sessions.open_to_clients(cfg, svc):
        raise HTTPException(status_code=409, detail="Questions can't be sent here right now. Please message us instead.")
    message = str(message or "").strip()[:MESSAGE_MAX]
    if len(message) < 10:
        raise HTTPException(status_code=400, detail="Please tell us a little more about what's going on, so we can help.")
    db = g["db"]
    client = await db.clients.find_one({"id": client_id}, {"_id": 0})
    dog = await db.dogs.find_one({"id": dog_id}, {"_id": 0, "id": 1, "name": 1, "owner_id": 1}) if dog_id else None
    if not client or not dog or dog.get("owner_id") != client_id:
        raise HTTPException(status_code=404, detail="That dog wasn't found on your account.")
    now = g["now_iso"]()
    row = {
        "id": str(uuid.uuid4()), "client_id": client_id, "client_name": client.get("name", ""),
        "client_email": client.get("email", ""), "type": TYPE,
        "subject": f"Help with {dog.get('name') or 'my dog'}"[:140], "message": message,
        "dog_id": dog["id"], "dog_name": dog.get("name") or "",
        "status": "new", "created_at": now, "updated_at": now,
    }
    await db.help_requests.insert_one(dict(row))
    try:   # the same alert the "Need Help?" button sends; never fails the question
        await g["notify_admin_help_request"](client, row)
    except Exception as exc:
        _log.warning("help question alert failed for %s: %s", row["id"], exc)
    return row


async def client_list(g: dict, client_id: str) -> List[dict]:
    rows = await g["db"].help_requests.find({"type": TYPE, "client_id": client_id}, {"_id": 0}) \
        .sort("created_at", -1).to_list(CLIENT_LIST_LIMIT)
    return [view(r, staff=False) for r in rows]


async def staff_list(g: dict) -> List[dict]:
    """Every question still open, oldest first, then the last few answered."""
    db = g["db"]
    waiting = await db.help_requests.find({"type": TYPE, "status": {"$in": list(OPEN)}}, {"_id": 0}).sort("created_at", 1).to_list(None)
    done = await db.help_requests.find({"type": TYPE, "status": {"$nin": list(OPEN)}}, {"_id": 0}).sort("updated_at", -1).to_list(10)
    return [view(r, staff=True) for r in [*waiting, *done]]


async def reply(g: dict, question_id: str, user: dict, *, text: str, suggest_session: bool) -> dict:
    """Answer a question in writing. The client sees it in their portal and
    gets it by email, the first time."""
    row = await _get(g, question_id)
    text = str(text or "").strip()[:MESSAGE_MAX]
    if not text:
        raise HTTPException(status_code=400, detail="Please write an answer first.")
    who = user.get("display_name") or user.get("name") or user.get("email") or ""
    now = g["now_iso"]()
    await g["db"].help_requests.update_one(
        {"id": question_id, "type": TYPE},
        {"$set": {"reply": text, "replied_at": now, "replied_by": user.get("id"), "replied_by_name": who,
                  "suggest_session": bool(suggest_session), "status": "resolved", "updated_at": now},
         "$unset": {"closed_without_reply": ""}})
    after = await _get(g, question_id)
    if not row.get("reply_emailed_at"):
        await _email_reply(g, after)
    return after


async def _email_reply(g: dict, row: dict) -> None:
    try:
        client = await g["db"].clients.find_one({"id": row.get("client_id")}, {"_id": 0})
        if not client or not client.get("email"):
            return
        if await g["email_service"].notify_client_help_question_answered(row, client):
            await g["db"].help_requests.update_one({"id": row["id"]}, {"$set": {"reply_emailed_at": g["now_iso"]()}})
    except Exception as exc:
        _log.warning("help question reply email failed for %s: %s", row.get("id"), exc)


async def close(g: dict, question_id: str, user: dict) -> dict:
    """Close a question without a written answer (it was dealt with another
    way: a phone call, in person)."""
    row = await _get(g, question_id)
    if row.get("status") not in OPEN:
        return row
    now = g["now_iso"]()
    await g["db"].help_requests.update_one(
        {"id": question_id, "type": TYPE, "status": {"$in": list(OPEN)}},
        {"$set": {"status": "resolved", "updated_at": now, "closed_without_reply": not row.get("reply"),
                  "closed_by": user.get("id")}})
    return await _get(g, question_id)


async def link_session(g: dict, question_id: str, booking_id: str, user: dict) -> dict:
    """Staff booked the client a video session because of this question:
    remember which, and the question is answered."""
    row = await _get(g, question_id)
    booking = await sessions.get(g, booking_id)
    if booking.get("client_id") != row.get("client_id"):
        raise HTTPException(status_code=400, detail="That session is for a different client than this question.")
    now = g["now_iso"]()
    await g["db"].help_requests.update_one(
        {"id": question_id, "type": TYPE},
        {"$set": {"session_id": booking_id, "status": "resolved", "updated_at": now, "closed_by": user.get("id")},
         "$unset": {"closed_without_reply": ""}})
    return await _get(g, question_id)


async def open_count(g: dict) -> int:
    return await g["db"].help_requests.count_documents({"type": TYPE, "status": {"$in": list(OPEN)}})


def session_summary(booking: Optional[dict]) -> Optional[dict]:
    """The little the client needs about a session booked from their question."""
    if not booking:
        return None
    from domains.bookings.blocks import pretty_date, pretty_time
    return {"id": booking.get("id"), "date_label": pretty_date(booking.get("date")),
            "time_label": pretty_time(booking.get("time") or ""), "status": booking.get("status")}
