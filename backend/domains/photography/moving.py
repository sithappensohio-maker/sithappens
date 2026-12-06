"""Moving a photography session to a new day or time.

A session with two dogs is two booking rows. Moved one row at a time (the
Calendar's way) the second dog is refused, because the first one is now "in
the way" at the new time. `move` moves every live row together, as the one
unit of studio time the session is, and is all-or-nothing: if any dog can't
move, none does.

The time itself is checked by the booking system's own rule
(`_update_booking_with_capacity`): the shared pool of timed appointments, the
setup and cleanup time around a session, and a dog's other bookings that day.
Nothing about what is free is decided here.

Afterwards `session_emails.after_move` notes the move on the session and
tells the customer. A move made on the Calendar ends in the same call.
"""
from __future__ import annotations

import logging
import re
from typing import List

from fastapi import HTTPException

from domains.photography import fee as fees, session_emails, sessions

_log = logging.getLogger(__name__)
_TIME = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
MOVABLE = ("pending_confirmation", "confirmed")


async def move(g: dict, booking_id: str, day: str, time: str, user: dict) -> None:
    db = g["db"]
    bookings, row, _service, cfg = await sessions._load(g, booking_id)
    status = sessions.status_of(bookings, row, cfg.get("tracking_since") or "")
    if status in sessions.CLOSED:
        what = "was marked a no-show" if status == "no_show" else "was cancelled"
        raise HTTPException(status_code=409, detail=f"This session {what}, so it can't be moved. Book a new one instead.")
    if status not in MOVABLE:
        raise HTTPException(status_code=409, detail="This session has already started, so it can't be moved to another time.")
    live: List[dict] = sessions.live_of(bookings)
    if any(b.get(fees.HOLD) for b in live):
        raise HTTPException(status_code=409, detail="The customer is paying for this session right now. Try again in a few minutes.")
    day = sessions._day(day, "The new day")
    if day < g["business_today"]().isoformat():
        raise HTTPException(status_code=400, detail="Pick today or a later day.")
    time = str(time or "").strip()
    if not _TIME.match(time):
        raise HTTPException(status_code=400, detail="Pick a time, like 2:30 PM.")
    todo = [b for b in live if (b.get("date"), b.get("time") or "") != (day, time)]
    if not todo:
        raise HTTPException(status_code=409, detail="The session is already at that day and time.")
    before = dict(todo[0])

    # The session's own dogs share its time: they never block each other.
    group = sessions.lead_of(bookings).get("group_id")
    token = g["_booking_group_ctx"].set(group) if group else None
    moved: List[dict] = []
    try:
        for b in todo:
            try:
                await g["_update_booking_with_capacity"](b, {"date": day, "time": time})
                moved.append(b)
            except Exception:
                for back in moved:   # all or nothing: the dogs already moved go back
                    try:
                        await db.bookings.update_one({"id": back["id"]}, {"$set": {"date": back.get("date"), "time": back.get("time") or ""}})
                    except Exception as exc:
                        _log.critical("photography session %s: dog %s left at the new time after a failed move: %s",
                                      sessions.key_of(bookings[0]), back.get("id"), exc)
                raise
    finally:
        if token is not None:
            g["_booking_group_ctx"].reset(token)
    await session_emails.after_move(g, before, user)
