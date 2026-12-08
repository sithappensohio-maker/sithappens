"""What a client can do to their own booked session from "My Sessions":
cancel it, and (where its terms include one) move it.

Both only ever touch the client's own booking rows, and both follow the
terms the session was booked under (change_rules.py):

  * `cancel` cancels each of the client's rows through the app's one cancel
    (`cancel_booking`), so every rule a cancel already has still applies. A
    late cancellation that keeps part of the fee is refused until the client
    has been shown the amounts and agreed, and that is checked before the
    first row is touched: a two-dog session is never left half cancelled
    because of it;
  * moving is `moving.client_move`.

`options` is what the screen shows before either: whether each is possible
right now, why not when it isn't, and the money a cancel would move.
"""
from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any, List, Optional

from fastapi import HTTPException

from domains.bookings.blocks import BookingBlocked
from domains.photography import change_rules, fee as fees, sessions

_NONE = {"can_cancel": False, "cancel_blocked": "", "cancel": None, "can_move": False, "move_blocked": "", "moves_left": 0}


def _usd(amount: Any) -> str:
    return f"${float(amount or 0):.2f}"


CREDIT_BACK_WILL = "Your photo session credit goes back on your account."
CREDIT_BACK_DONE = "Your photo session credit is back on your account."


def options(bookings: List[dict], row: Optional[dict], *, client_id: str, open_to_change: bool, now: datetime, tz,
            cutoff_hours: int) -> dict:
    """What "My Sessions" offers for one session. `open_to_change`: it is
    coming up and is booked (or waiting to be confirmed), not being paid for
    and not under way."""
    live = sessions.live_of(bookings)
    own = [b for b in live if b.get("client_id") == client_id]
    if not open_to_change or not own or not any(fees.is_fee_session(b) for b in bookings):
        return dict(_NONE)
    row = row or {}
    fee = row.get("fee") if isinstance(row.get("fee"), dict) else {}
    found = change_rules.cancel_terms(bookings, fee, now=now, tz=tz)
    start = change_rules.start_of(bookings, tz)
    blocked = ""
    if found["rule"]:
        if found["started"]:
            blocked = f"This session's time has already come, so it can't be cancelled here. {change_rules.MESSAGE_US}"
    elif start is not None and start - now < timedelta(hours=cutoff_hours):
        blocked = (f"Online cancellations close {cutoff_hours} hours before a session starts. "
                   "Message us and we'll take care of it.")
    closes = len(own) == len(live)   # cancelling my pets ends the session, so its fee is settled now
    words = ""
    if closes and found["paid"] > 0.005:
        words = change_rules.late_words(found) or f"Your {_usd(found['paid'])} session fee is refunded in full."
    if closes and fees.credit_of(fee):   # a credit always comes back whole, however late
        words = " ".join(x for x in (words, CREDIT_BACK_WILL) if x)
    theirs = lambda b: client_id in (b.get("client_id"), b.get("bill_to_client_id"))   # noqa: E731
    move = change_rules.move_terms(bookings, row, now=now, tz=tz, own_all=all(theirs(b) for b in live))
    return {
        "can_cancel": not blocked, "cancel_blocked": blocked,
        "cancel": {"late": bool(closes and found["late"] and found["kept"] > 0.005), "words": words,
                   "paid": found["paid"] if closes else 0.0, "refund": found["refund"] if closes else 0.0,
                   "kept": found["kept"] if closes else 0.0, "notice_hours": found["notice_hours"],
                   "free_until": found["free_until"]},
        "can_move": move["can"], "move_blocked": move["why"], "moves_left": move["left"], "move_until": move["until"],
    }


def _done_words(refund: Optional[dict], found: dict) -> str:
    """What happened to the money, for the client who just cancelled."""
    refund = refund or {}
    state, amount, kept = refund.get("state") or "none", _usd(refund.get("amount")), float(refund.get("kept") or 0)
    credit = CREDIT_BACK_DONE if refund.get("credits_returned") else ""
    if state == "kept":   # none of the money comes back
        return " ".join(x for x in (change_rules.late_words(found, done=True), credit) if x)
    kept_words = (f"{_usd(kept)} of your {_usd(found['paid'])} session fee was kept, because the session was less than "
                  f"{found['notice_hours']} hours away." if kept > 0.005 else "")
    back = {"sent": f"{amount} has been refunded.",
            "pending": f"Your {amount} refund is on its way back to the card you paid with. It can take a few business days to show.",
            "manual": f"We owe you {amount} back and will be in touch to return it."}.get(state, "")   # "none"/"credit": no money was paid
    return " ".join(x for x in (back, kept_words, credit) if x)


async def cancel(g: dict, booking_id: str, user: dict, agreed: bool) -> dict:
    """Cancel the client's own pets out of the session `booking_id` is part of.
    {"session_cancelled", "refund", "message"}"""
    client_id = user.get("client_id")
    bookings = await sessions.session_bookings(g, booking_id)
    live = sessions.live_of(bookings)
    own = [b for b in live if client_id and b.get("client_id") == client_id]
    if not own:
        raise HTTPException(status_code=404, detail="Photography session not found.")
    if not any(fees.is_fee_session(b) for b in bookings) or any(b.get("photo_special_id") for b in bookings):
        raise HTTPException(status_code=409, detail=f"This session can't be cancelled here. {change_rules.MESSAGE_US}")
    closes = len(own) == len(live)
    tz = g["BUSINESS_TZ"]
    found = change_rules.cancel_terms(bookings, await fees._fee_row(g, sessions.key_of(bookings[0])),
                                      now=datetime.now(tz), tz=tz)
    if closes and found["late"] and found["kept"] > 0.005 and not agreed:
        raise BookingBlocked(409, change_rules.late_words(found), code="photo_late_cancel", action="confirm",
                             refund=found["refund"], kept=found["kept"])
    refund = None
    for b in own:   # the last one is the cancel that ends the session and moves the money
        out = await g["cancel_booking"](b["id"], forfeit=False, user=user, undo_check_in=False, late_cancel=bool(agreed))
        refund = out.get("refund") if isinstance(out, dict) else None
    words = _done_words(refund, found) if closes else ""
    return {"session_cancelled": closes, "refund": refund,
            "message": " ".join(x for x in ("Your session is cancelled." if closes else "Your pets are out of this session.", words) if x)}
