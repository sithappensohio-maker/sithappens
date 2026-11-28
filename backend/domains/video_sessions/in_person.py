"""A video session paid for in person: cash, a check, Venmo, and so on.

Was a gap (told to the owner 2026-11-28): a paid session could only be paid
for online, by the client. Now staff who take payments can schedule one and
take the money at the desk, or take it for one a client booked and hasn't
paid for yet.

It follows the rules every other payment taken in person here follows
(server `apply_tab_payment` is the model):

  * taking payments is its own permission (`take_payments`);
  * the day's register must be open, and cash also needs the drawer opened,
    with the cash handed over recorded so the change is known;
  * the money is income the day it is taken: one `retail_sales` row, written
    like the online payment's row (a payment toward a service, never taxed,
    never merchandise) and carrying the session it paid for, which is what
    files it under Finance → "Video Sessions" and into End of Day by how it
    was paid (cash counts toward the drawer);
  * the amount is never typed in: it is the price saved on the booking;
  * the booking still carries no money of its own (see sessions.py), so
    "Session done" adds nothing and it is counted once.

Unlike a tab payment it does NOT touch the client's account balance: this
is a sale paid on the spot, not money toward a tab.

Giving the money back. A session paid online is refunded to the card by
itself (shop_line.refund_cancelled). Cash can't be sent back by the app, so
a cancelled session that was paid in person is shown to staff as "money to
give back"; when they have handed it back they press "Money given back",
which records the reversal (income comes down that day, and cash comes out
of the drawer's expected total).

Not here: the card reader. A card in person is recorded the way "Card" is
on the Take Payment screen (the money was taken some other way); charging
the reader from this screen would mean a second card-reader payment path
beside the Register's, and is left for the Register to gain a "video
session" line instead.
"""
from __future__ import annotations

import logging
import uuid
from typing import Optional

from fastapi import HTTPException

from domains.backup import deletion_log
from domains.bookings.blocks import pretty_date, pretty_time
from domains.video_sessions import sessions

_log = logging.getLogger(__name__)

METHODS = ("cash", "card", "check", "venmo", "paypal", "other")
LABELS = {"cash": "cash", "card": "card", "check": "check", "venmo": "Venmo", "paypal": "PayPal", "other": "another way"}


def _when(booking: dict) -> str:
    return f"{pretty_date(booking.get('date'))} at {pretty_time(booking.get('time') or '')}"


def income_ref(booking_id: str) -> str:
    return f"video_in_person:{booking_id}"


def refund_ref(booking_id: str) -> str:
    return f"video_in_person_refund:{booking_id}"


async def _ready_to_take(g: dict, *, method: str, amount: float, tendered_amount: Optional[float]) -> Optional[float]:
    """The checks before any money in person changes hands. Returns the
    change to give (cash only)."""
    if method not in METHODS:
        raise HTTPException(status_code=400, detail="Please choose how they paid.")
    change = None
    if method == "cash":
        if tendered_amount is None:
            raise HTTPException(status_code=400, detail="Please enter how much cash they handed over.")
        if float(tendered_amount) < amount - 0.005:
            raise HTTPException(status_code=400, detail="The cash handed over can't be less than the amount due.")
        change = round(float(tendered_amount) - amount, 2)
    elif tendered_amount is not None:
        raise HTTPException(status_code=400, detail="Cash handed over only applies to a cash payment.")
    today = g["business_today"]().isoformat()
    await g["_require_register_day_open"](today)
    if method == "cash" and not await g["db"].cash_drawer_sessions.find_one({"date": today}, {"_id": 1}):
        raise HTTPException(status_code=400, detail="Open the register before taking cash.")
    return change


async def check_can_take(g: dict, *, method: str, tendered_amount: Optional[float]) -> None:
    """Run before a session is even booked, so a closed register refuses the
    payment before a time is taken."""
    await _ready_to_take(g, method=method, amount=sessions.price_of(await sessions.service(g)), tendered_amount=tendered_amount)


async def pay(g: dict, booking_id: str, user: dict, *, method: str, tendered_amount: Optional[float] = None,
              workstation_id: Optional[str] = None) -> dict:
    """Take the session's price in person and confirm it. Safe to press
    twice: only the first press takes anything. Returns
    {"booking", "amount", "change", "open_drawer_token"}."""
    db = g["db"]
    booking = await sessions.get(g, booking_id)
    v = booking.get("video") or {}
    if booking.get("status") != "approved":
        raise HTTPException(status_code=409, detail="This video session is no longer booked, so there is nothing to pay for.")
    if (v.get("paid_in_person") or {}).get("ref") == income_ref(booking_id):
        return {"booking": booking, "amount": round(float(v.get("paid_amount") or 0), 2), "change": None, "open_drawer_token": None}
    if sessions.confirmed(booking):
        raise HTTPException(status_code=409, detail="This video session is already paid for (or free).")
    amount = round(float(v.get("price") or 0), 2)
    if amount <= 0.005:
        raise HTTPException(status_code=409, detail="There is nothing to pay for this video session.")
    change = await _ready_to_take(g, method=method, amount=amount, tendered_amount=tendered_amount)

    now, today = g["now_iso"](), g["business_today"]().isoformat()
    who = user.get("display_name") or user.get("name") or user.get("email") or ""
    stamp = {"ref": income_ref(booking_id), "method": method, "amount": amount, "at": now, "date": today,
             "by": user.get("id"), "by_name": who}
    if method == "cash":
        stamp.update({"tendered_amount": round(float(tendered_amount), 2), "change_given": change})
    # Whoever marks it paid is the one who writes the income: a second press,
    # or the client paying online at the same moment, finds it already settled.
    res = await db.bookings.update_one(
        {"id": booking_id, sessions.FLAG: True, "status": "approved", **sessions.UNPAID},
        {"$set": {"video.paid": True, "video.paid_at": now, "video.paid_amount": amount, "video.paid_in_person": stamp},
         "$unset": {"video.hold_until": ""}})
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="This video session just changed. Refresh and check whether it is already paid.")
    try:
        await db.retail_sales.insert_one({
            "id": str(uuid.uuid4()), "date": today,
            "description": f"Video Help Session paid in person · {booking.get('dog_name') or 'dog'} · {_when(booking)}",
            "amount": amount, "pre_tax_amount": amount, "tax_amount": 0.0, "tax_rate_pct": 0.0,
            "category": "Video Help Session", "notes": f"Paid by {LABELS[method]}",
            "payment_method": method, "client_id": booking.get("client_id"), "client_name": booking.get("client_name") or "",
            "source_kind": "tab_payment", "video_booking_id": booking_id, "video_income_ref": income_ref(booking_id),
            "created_at": now, "created_by": user.get("id"), "logged_by": who or "staff",
        })
    except Exception as exc:
        # No income row means no record of the money: take the "paid" back so nothing is half done.
        await db.bookings.update_one(
            {"id": booking_id, "video.paid_in_person.ref": income_ref(booking_id)},
            {"$set": {"video.paid": False}, "$unset": {"video.paid_at": "", "video.paid_amount": "", "video.paid_in_person": ""}})
        _log.error("video session %s: in-person payment not recorded: %s", booking_id, exc)
        raise HTTPException(status_code=503, detail="The payment couldn't be recorded, so the session is not marked paid. Please try again.")

    token = None
    if method == "cash":
        try:   # opens the cash drawer where a register computer is set up; never undoes the payment
            token = await g["_issue_pos_token"](action="open_drawer", workstation_id=workstation_id)
        except Exception as exc:
            _log.warning("video session %s: drawer token not issued: %s", booking_id, exc)
    after = await sessions.send_confirmation(g, await sessions.get(g, booking_id))
    return {"booking": after, "amount": amount, "change": change, "open_drawer_token": token}


async def schedule_and_pay(g: dict, user: dict, *, client_id: str, dog_id: str, day: str, when: str, notes: str,
                           method: str, tendered_amount: Optional[float], workstation_id: Optional[str]) -> dict:
    """Staff book a paid session and take the money for it in one step. If
    the money can't be taken (the register is closed, say) no time is taken
    either."""
    await check_can_take(g, method=method, tendered_amount=tendered_amount)
    who = user.get("display_name") or user.get("name") or user.get("email") or ""
    booking = await sessions.create(
        g, client_id=client_id, dog_id=dog_id, day=day, when=when, notes=notes, staff=True,
        video={"booked_by": "staff", "scheduled_by": user.get("id"), "scheduled_by_name": who,
               "hold_until": sessions.utc_in(sessions.HOLD_MINUTES * 60)})
    try:
        return await pay(g, booking["id"], user, method=method, tendered_amount=tendered_amount, workstation_id=workstation_id)
    except Exception:
        await deletion_log.delete_one(g["db"], "bookings", {"id": booking["id"], sessions.FLAG: True, **sessions.UNPAID})
        raise


# ───────────────────────────────────────────── giving it back

async def on_cancelled(g: dict, booking: dict) -> dict:
    """A session paid in person was cancelled: the app can't hand cash
    back, so note that a person must. Returns what the screen says."""
    stamp = (booking.get("video") or {}).get("paid_in_person") or {}
    amount = round(float(stamp.get("amount") or 0), 2)
    await g["db"].bookings.update_one(
        {"id": booking["id"], "video.refunded": {"$exists": False}},
        {"$set": {"video.refund": {"state": "manual", "amount": amount, "in_person": True, "method": stamp.get("method"),
                                   "at": g["now_iso"]()}}})
    return {"state": "manual", "amount": amount, "in_person": True, "method": stamp.get("method")}


async def give_back(g: dict, booking_id: str, user: dict, *, method: str, workstation_id: Optional[str] = None) -> dict:
    """"Money given back": staff have handed the payment back for a
    cancelled session. Records the reversal, once."""
    db = g["db"]
    booking = await sessions.get(g, booking_id)
    v = booking.get("video") or {}
    stamp = v.get("paid_in_person") or {}
    if not stamp:
        raise HTTPException(status_code=409, detail="This session wasn't paid for in person. An online payment is refunded to the card.")
    if v.get("refunded"):
        return {"booking": booking, "amount": round(float(stamp.get("amount") or 0), 2), "open_drawer_token": None}
    if booking.get("status") != "cancelled":
        raise HTTPException(status_code=409, detail="Cancel the session first; then record the money given back.")
    if (v.get("refund") or {}).get("state") != "manual":
        # Forfeited (the payment is kept) or closed as missed: nothing is owed
        # back unless the owner chooses Refund, which is what sets this.
        raise HTTPException(status_code=409, detail="No money is owed back for this session. If you've decided to return it, use Refund first.")
    if method not in METHODS:
        raise HTTPException(status_code=400, detail="Please choose how you gave the money back.")
    amount = round(float(stamp.get("amount") or 0), 2)
    today, now = g["business_today"]().isoformat(), g["now_iso"]()
    await g["_require_register_day_open"](today)
    if method == "cash" and not await db.cash_drawer_sessions.find_one({"date": today}, {"_id": 1}):
        raise HTTPException(status_code=400, detail="Open the register before giving cash back.")
    who = user.get("display_name") or user.get("name") or user.get("email") or ""
    res = await db.bookings.update_one(
        {"id": booking_id, sessions.FLAG: True, "status": "cancelled", "video.refunded": {"$exists": False}},
        {"$set": {"video.refunded": refund_ref(booking_id),
                  "video.refund": {"state": "sent", "amount": amount, "in_person": True, "method": method, "at": now,
                                   "by": user.get("id"), "by_name": who}}})
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="This video session just changed. Refresh and check whether it was already recorded.")
    try:
        await db.retail_sales.insert_one({
            "id": str(uuid.uuid4()), "date": today,
            "description": f"Video Help Session refund · {booking.get('dog_name') or 'dog'} · {_when(booking)}",
            "amount": -amount, "tax_amount": 0.0, "category": "Refund", "notes": f"Given back by {LABELS[method]}",
            "payment_method": method, "client_id": booking.get("client_id"), "client_name": booking.get("client_name") or "",
            "source_kind": "refund", "video_booking_id": booking_id, "video_income_ref": refund_ref(booking_id),
            "created_at": now, "created_by": user.get("id"), "logged_by": who or "staff",
        })
    except Exception as exc:
        await db.bookings.update_one(
            {"id": booking_id, "video.refunded": refund_ref(booking_id)},
            {"$unset": {"video.refunded": ""}, "$set": {"video.refund.state": "manual"}})
        _log.error("video session %s: money given back not recorded: %s", booking_id, exc)
        raise HTTPException(status_code=503, detail="That couldn't be recorded. Please try again.")
    token = None
    if method == "cash":
        try:
            token = await g["_issue_pos_token"](action="open_drawer", workstation_id=workstation_id)
        except Exception as exc:
            _log.warning("video session %s: drawer token not issued: %s", booking_id, exc)
    return {"booking": await sessions.get(g, booking_id), "amount": amount, "open_drawer_token": token}
