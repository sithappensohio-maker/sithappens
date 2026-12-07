"""Changing a booked photography session: cancelling it late, and a client
moving it online.

Each session type says how (service_fields.change_terms):

    notice_hours     how much notice a free change needs
    late_refund_pct  the share of a paid fee that comes back when the session
                     is cancelled with less notice than that (100 = all of it)
    client_moves     how many times a client may move the session online

A session keeps the terms it was booked under. They are copied onto its fee
the first time the fee is opened (`photo_sessions.fee.terms`, fee.ensure), so
editing a session type never changes what an existing booking was promised.
A session booked before these rules existed has no copy and reads as the old
behaviour: a full refund whenever it is cancelled, and no online moves.

Cancelling:

  * with `notice_hours` or more to go, the whole fee comes back;
  * with less, `late_refund_pct` of it comes back and the rest is kept. That
    happens by itself when a client cancels. Staff choose: the kept share, or
    a full refund (the studio is the one cancelling, or is being kind);
  * a client is always shown the amounts first, and the cancel is refused
    until they have said yes to them;
  * a fee that was never paid owes nothing: there is no charge to collect;
  * a request the studio declines always gets everything back.

Moving (a client, online):

  * only a session whose terms include a move, only as many times as they
    include, and only with `notice_hours` or more to go;
  * to a time a client could book it at: the studio's hours, its notice and
    how-far-ahead rules, a seasonal type's dates, and what is free;
  * staff moving a session (Photography Studio, Calendar) is not counted and
    is never limited.

Everything here is worked out from the session and a clock. Nothing here
writes; fee.py keeps the money, moving.py moves the booking.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any, List, Optional

from domains.photography import sessions

OLD = {"notice_hours": 24, "late_refund_pct": 100, "client_moves": 0}
MESSAGE_US = "Message us and we'll help."


def _whole(raw: Any, default: int, low: int, high: int) -> int:
    try:
        return max(low, min(high, int(raw)))
    except (TypeError, ValueError):
        return default


def terms(fee: Optional[dict]) -> dict:
    """The terms this session was booked under (OLD when it carries none)."""
    saved = (fee or {}).get("terms")
    if not isinstance(saved, dict):
        return dict(OLD)
    return {"notice_hours": _whole(saved.get("notice_hours"), 24, 1, 720),
            "late_refund_pct": _whole(saved.get("late_refund_pct"), 100, 0, 100),
            "client_moves": _whole(saved.get("client_moves"), 0, 0, 5)}


def start_of(bookings: List[dict], tz) -> Optional[datetime]:
    """When the session starts, in the business time zone (None: no usable day or time)."""
    lead = sessions.lead_of(bookings)
    try:
        day = date.fromisoformat(str(lead.get("date") or "")[:10])
        hh, mm = str(lead.get("time") or "").strip().split(":")[:2]
        return datetime(day.year, day.month, day.day, int(hh), int(mm), tzinfo=tz)
    except (ValueError, TypeError):
        return None


def _hours_left(bookings: List[dict], now: datetime, tz) -> Optional[float]:
    start = start_of(bookings, tz)
    return (start - now).total_seconds() / 3600.0 if start else None


def paid_of(fee: Optional[dict]) -> float:
    """What was paid for the fee and has not gone back (0 for an unpaid, waived or refunded one)."""
    fee = fee or {}
    if not fee.get("paid") or fee.get("waived") or fee.get("refunded"):
        return 0.0
    return round(float(fee.get("paid_amount") or fee.get("price") or 0), 2)


def kept_of(fee: Optional[dict]) -> float:
    """What was kept of a paid fee when its session was cancelled late (0 when nothing was)."""
    late = (fee or {}).get("late_cancel")
    return round(float(late.get("kept") or 0), 2) if isinstance(late, dict) else 0.0


def cancel_terms(bookings: List[dict], fee: Optional[dict], *, now: datetime, tz) -> dict:
    """What cancelling this session right now does to its fee.

    `rule`  the session has a late-cancellation rule at all
    `late`  it applies now (less than `notice_hours` to go)
    `refund` / `kept`  of what was `paid`, if the rule is applied
    `started`  its time has come: a client can no longer cancel it online"""
    t = terms(fee)
    start, left = start_of(bookings, tz), _hours_left(bookings, now, tz)
    rule = t["late_refund_pct"] < 100
    late = bool(rule and left is not None and left < t["notice_hours"])
    paid = paid_of(fee)
    refund = round(paid * t["late_refund_pct"] / 100.0, 2) if late else paid
    return {"rule": rule, "late": late, "notice_hours": t["notice_hours"],
            "refund_pct": t["late_refund_pct"] if late else 100,
            "paid": paid, "refund": refund, "kept": round(paid - refund, 2),
            "started": bool(left is not None and left <= 0),
            "free_until": (start - timedelta(hours=t["notice_hours"])).isoformat() if rule and start else None}


def _usd(amount: Any) -> str:
    return f"${float(amount or 0):.2f}"


def late_words(found: dict, *, done: bool = False) -> str:
    """The amounts of a late cancellation, in a customer's words ("" when nothing is kept).
    `done` says it as something that happened; otherwise as what will happen."""
    if not found.get("late") or float(found.get("kept") or 0) <= 0.005:
        return ""
    why = f"the session {'was' if done else 'is'} less than {found['notice_hours']} hours away"
    if float(found.get("refund") or 0) <= 0.005:
        return (f"Your {_usd(found['paid'])} session fee {'was not' if done else 'is not'} refunded, because {why}.")
    return (f"{_usd(found['refund'])} of your {_usd(found['paid'])} session fee {'was' if done else 'is'} refunded and "
            f"{_usd(found['kept'])} {'was' if done else 'is'} kept, because {why}.")


def _times(n: int) -> str:
    return "once" if n == 1 else f"{n} times"


def move_terms(bookings: List[dict], row: Optional[dict], *, now: datetime, tz, own_all: bool = True) -> dict:
    """Whether a client may move this session online right now.
    {"can", "why" (a sentence when they can't), "included", "left", "until"}"""
    row = row or {}
    fee = row.get("fee") if isinstance(row.get("fee"), dict) else {}
    t = terms(fee)
    included = t["client_moves"]
    left_moves = max(0, included - _whole(row.get("client_moves"), 0, 0, 99))
    start, left = start_of(bookings, tz), _hours_left(bookings, now, tz)
    why = ""
    if included <= 0:
        why = "To move this session to another time, message us and we'll find you one."
    elif left_moves <= 0:
        why = f"This session has already been moved {_times(included)}, which is what it includes. {MESSAGE_US}"
    elif left is None or left < t["notice_hours"]:
        why = f"A session can be moved online until {t['notice_hours']} hours before it starts. {MESSAGE_US}"
    elif not own_all:
        why = f"This session is shared with another family, so it can't be moved online. {MESSAGE_US}"
    return {"can": not why, "why": why, "included": included, "left": left_moves,
            "until": (start - timedelta(hours=t["notice_hours"])).isoformat() if included and start else None}
