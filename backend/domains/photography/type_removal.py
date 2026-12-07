"""Deleting a photography session type.

A session type is a row in `services`, and a session that is not finished
still reads it:

  * a fee that is not settled is priced from it (fee.ensure). With the type
    gone the price works out to $0 and the fee is written off as "No charge";
  * a session priced at check-out looks its price up there.

So a type can't be deleted while a session of it is still open, or while a
session that was held still owes its fee. The owner is told which, and how to
stop new bookings in the meantime (untick "Offered now").

Sessions that are finished and settled, or cancelled, lose nothing: a booking
keeps the name it was booked under (`service_name`), and its income, gallery
and history never read the service again.
"""
from __future__ import annotations

from typing import Optional

from domains.bookings.blocks import pretty_date
from domains.photography import sessions

CODE = "photo_type_in_use"
_FINISHED = (*sessions._DEAD, "completed")


def _count(n: int, one: str, many: str) -> str:
    return f"{n} {one if n == 1 else many}"


async def refusal(g: dict, service: dict) -> Optional[str]:
    """Why this session type can't be deleted yet, in a sentence; None when it can."""
    db = g["db"]
    service_id = service["id"]
    name = f'"{service.get("name") or "This session type"}"'

    open_rows = await db.bookings.find(
        {"service_id": service_id, "status": {"$nin": list(_FINISHED)}},
        {"_id": 0, "id": 1, "group_id": 1, "date": 1}).to_list(5000)
    if open_rows:
        count = len({sessions.key_of(b) for b in open_rows})
        first = min(str(b.get("date") or "") for b in open_rows)
        return (f"{_count(count, 'session', 'sessions')} of {name} {'is' if count == 1 else 'are'} still booked"
                f"{f' (the earliest is {pretty_date(first)})' if first else ''}. You can delete it once "
                f"{'that session is' if count == 1 else 'those sessions are'} finished or cancelled. "
                'To stop new bookings now, edit it and untick "Offered now".')

    owing = await db.photo_sessions.find(
        {"fee.service_id": service_id, "fee.paid": {"$ne": True}, "fee.waived": {"$ne": True}, "fee.price": {"$gt": 0.005}},
        {"_id": 0, "session_key": 1}).to_list(5000)
    if owing:
        by_key = await sessions.bookings_by_key(g, [row["session_key"] for row in owing])
        count = sum(1 for rows in by_key.values() if sessions.live_of(rows))   # a cancelled session owes nothing
        if count:
            return (f"{_count(count, 'finished session', 'finished sessions')} of {name} still "
                    f"{'owes its' if count == 1 else 'owe their'} session fee. Take the payment or waive the fee first "
                    "(Photography Studio, Sessions), then delete it.")
    return None
