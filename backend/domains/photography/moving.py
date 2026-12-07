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
from datetime import datetime
from types import SimpleNamespace
from typing import List

from fastapi import HTTPException

from domains.bookings.blocks import BookingBlocked
from domains.photography import change_rules, fee as fees, service_fields, session_emails, sessions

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


async def _refuse_time_for_client(g: dict, booking_id: str, lead: dict, service: dict, day: str, time: str, user: dict) -> None:
    """A client may only move to a time they could have booked: open hours,
    the notice and how-far-ahead rules, a seasonal type's dates, and a time
    that is free. The same rules, read from the same places, as a new booking."""
    settings = await g["get_settings"]()
    now = datetime.now(g["BUSINESS_TZ"])
    body = SimpleNamespace(date=day, time=time, dropoff_time="", service_type=sessions.PHOTO, service_id=lead.get("service_id"))
    start = g["_booking_start_local"](body, settings)   # refuses a closed day or a time outside the studio's hours
    if start.date() < now.date():
        raise BookingBlocked(400, "That date has already passed. Please pick today or a later date.", code="date_in_past", action="pick_date")
    rules = g["_booking_flow_rules_for"](settings, sessions.PHOTO, lead.get("service_id"))
    refusal = (g["_timed_booking_refusal"](start, now, rules, service, sessions.PHOTO)
               or g["booking_guards"].day_to_day_time_refusal(settings, rules, start, now))
    if refusal:
        raise BookingBlocked(400, refusal[1], code=refusal[0], action=refusal[2])
    grid = await g["list_time_slots"](date_str=day, service_type=sessions.PHOTO, duration=None, service_id=lead.get("service_id"),
                                      user=user, moving_booking_id=booking_id)
    slot = next((s for s in grid.get("slots") or [] if s.get("time") == time), None)
    if not slot:
        raise BookingBlocked(400, "Please pick one of the times shown for that day.", code="invalid_time", action="pick_time")
    if not slot.get("available"):
        raise BookingBlocked(409, "That time isn't free any more. Please pick another one.", code="time_taken", action="pick_time")


async def client_move(g: dict, booking_id: str, day: str, time: str, user: dict) -> None:
    """A client moves their own session online (change_rules.move_terms says
    whether they may). It uses up one of the moves the session includes; a
    move that is refused, or fails, uses up nothing."""
    db = g["db"]
    client_id = user.get("client_id")
    bookings, row, service, _cfg = await sessions._load(g, booking_id)
    theirs = lambda b: client_id in (b.get("client_id"), b.get("bill_to_client_id"))   # noqa: E731
    if not client_id or not any(theirs(b) for b in bookings):
        raise HTTPException(status_code=404, detail="Photography session not found.")
    live = sessions.live_of(bookings)
    if not live or not any(fees.is_fee_session(b) for b in bookings) or any(b.get("photo_special_id") for b in bookings):
        raise HTTPException(status_code=409, detail=f"This session can't be moved online. {change_rules.MESSAGE_US}")
    tz = g["BUSINESS_TZ"]
    found = change_rules.move_terms(bookings, row, now=datetime.now(tz), tz=tz, own_all=all(theirs(b) for b in live))
    if not found["can"]:
        raise HTTPException(status_code=409, detail=found["why"])
    if not service or service.get("active") is False or service_fields.is_private(service):
        raise HTTPException(status_code=409, detail=f"This kind of session isn't being booked online right now. {change_rules.MESSAGE_US}")
    day = sessions._day(day, "The new day")
    time = str(time or "").strip()
    if not _TIME.match(time):
        raise HTTPException(status_code=400, detail="Pick a time, like 2:30 PM.")
    await _refuse_time_for_client(g, booking_id, sessions.lead_of(bookings), service, day, time, user)

    # Take one of the included moves first, in one step, so two requests at once can't both use the last one.
    key = sessions.key_of(bookings[0])
    took = await db.photo_sessions.update_one(
        {"session_key": key, "$or": [{"client_moves": {"$exists": False}}, {"client_moves": {"$lt": found["included"]}}]},
        {"$inc": {"client_moves": 1}})
    if took.matched_count != 1:
        raise HTTPException(status_code=409, detail="This session has just been moved. Refresh to see its new time.")
    try:
        await move(g, booking_id, day, time, user)
    except Exception:
        await db.photo_sessions.update_one({"session_key": key, "client_moves": {"$gt": 0}}, {"$inc": {"client_moves": -1}})
        raise
