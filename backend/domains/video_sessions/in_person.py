"""A video session paid for in person: cash, a check, Venmo, the card reader.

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

The card reader ("stripe_terminal"). The screen charges the reader with the
Register's own routes (`/pos/terminal/charges`), so by the time `pay` runs
the card HAS been charged. So `pay` first proves the charge with Stripe and
claims it (the same check a dog's checkout uses,
`_verify_and_claim_booking_stripe_terminal_charge`: it succeeded, for this
amount, and has not been used for anything else), and from then on any
refusal sends the charge straight back to the card: a session can never be
left unpaid with the client's card charged. For the same reason a session
is BOOKED before the reader is charged (`hold`), never the other way round.
This is one extra caller of the reader, not a second way of charging it.

Giving the money back.
  * paid online → refunded to the card by itself (shop_line.refund_cancelled);
  * paid on the card reader → refunded to that card by itself, here;
  * anything else (cash, a check…) can't be sent back by the app, so the
    cancelled session is shown to staff as "money to give back"; when they
    have handed it back they press "Money given back", which records the
    reversal (income comes down that day, and cash comes out of the
    drawer's expected total).

Not here: a printed receipt, and split payments. Those are the Register's.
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

READER = "stripe_terminal"
METHODS = ("cash", READER, "card", "check", "venmo", "paypal", "other")
# How staff may say they handed money back ("Money given back"): never the
# reader, whose refund the app does itself.
GIVE_BACK_METHODS = tuple(m for m in METHODS if m != READER)
LABELS = {"cash": "cash", READER: "the card reader", "card": "card", "check": "check", "venmo": "Venmo",
          "paypal": "PayPal", "other": "another way"}


def _when(booking: dict) -> str:
    return f"{pretty_date(booking.get('date'))} at {pretty_time(booking.get('time') or '')}"


def _who(user: dict) -> str:
    return user.get("display_name") or user.get("name") or user.get("email") or ""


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


async def _send_reader_charge_back(g: dict, payment_ref: str, amount: float, *, key: str) -> Optional[str]:
    """Refund a card-reader charge to the card. Returns Stripe's refund id,
    or None when Stripe wouldn't do it."""
    try:
        refund = g["stripe"].Refund.create(payment_intent=payment_ref, amount=g["_stripe_amount_cents"](amount),
                                           idempotency_key=key)
        return str(getattr(refund, "id", None) or "refunded")
    except Exception as exc:
        _log.error("video session: card-reader charge %s could not be refunded: %s", payment_ref, exc)
        return None


async def pay(g: dict, booking_id: str, user: dict, *, method: str, tendered_amount: Optional[float] = None,
              provider_ref: Optional[str] = None, workstation_id: Optional[str] = None) -> dict:
    """Take the session's price in person and confirm it. Safe to press
    twice: only the first press takes anything. Returns
    {"booking", "amount", "change", "open_drawer_token"}."""
    db = g["db"]
    booking = await db.bookings.find_one({"id": booking_id, sessions.FLAG: True}, {"_id": 0})
    v = (booking or {}).get("video") or {}
    reader = method == READER
    settled = (v.get("paid_in_person") or {}) if booking else {}
    # The same press arriving twice changes nothing. On the reader that means the
    # SAME charge: a different charge against a session already paid is a second
    # card payment, which must go on to be refused and refunded below.
    if settled.get("ref") == income_ref(booking_id) and (not reader or settled.get("provider_ref") == provider_ref):
        return {"booking": booking, "amount": round(float(v.get("paid_amount") or 0), 2), "change": None, "open_drawer_token": None}
    amount = round(float(v.get("price") or 0), 2) if booking else sessions.price_of(await sessions.service(g))
    if reader:
        # The card has already been charged at the reader. Prove it with Stripe
        # and claim it for this session BEFORE anything can refuse, so that
        # every refusal below knows there is a real charge to send back.
        await g["_verify_and_claim_booking_stripe_terminal_charge"](booking_id=booking_id, provider_ref=provider_ref, amount=amount)
    try:
        if not booking:
            raise HTTPException(status_code=404, detail="That video session wasn't found (the hold on its time may have run out).")
        if booking.get("status") != "approved":
            raise HTTPException(status_code=409, detail="This video session is no longer booked, so there is nothing to pay for.")
        if sessions.confirmed(booking):
            raise HTTPException(status_code=409, detail="This video session is already paid for (or free).")
        if amount <= 0.005:
            raise HTTPException(status_code=409, detail="There is nothing to pay for this video session.")
        change = await _ready_to_take(g, method=method, amount=amount, tendered_amount=tendered_amount)

        now, today = g["now_iso"](), g["business_today"]().isoformat()
        stamp = {"ref": income_ref(booking_id), "method": method, "amount": amount, "at": now, "date": today,
                 "by": user.get("id"), "by_name": _who(user)}
        if method == "cash":
            stamp.update({"tendered_amount": round(float(tendered_amount), 2), "change_given": change})
        if reader:
            stamp["provider_ref"] = provider_ref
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
                **({"processor": "stripe_terminal", "processor_payment_id": provider_ref} if reader else {}),
                "created_at": now, "created_by": user.get("id"), "logged_by": _who(user) or "staff",
            })
        except Exception as exc:
            # No income row means no record of the money: take the "paid" back so nothing is half done.
            await db.bookings.update_one(
                {"id": booking_id, "video.paid_in_person.ref": income_ref(booking_id)},
                {"$set": {"video.paid": False}, "$unset": {"video.paid_at": "", "video.paid_amount": "", "video.paid_in_person": ""}})
            _log.error("video session %s: in-person payment not recorded: %s", booking_id, exc)
            raise HTTPException(status_code=503, detail="The payment couldn't be recorded, so the session is not marked paid. Please try again.")
    except HTTPException as exc:
        if not reader:
            raise
        # Refused after the card was charged: the money goes straight back.
        sent = await _send_reader_charge_back(g, provider_ref, amount, key=f"video-pay-undo-{provider_ref}")
        tail = ("The card charge has been refunded." if sent else
                f"THE CARD WAS CHARGED and could not be refunded automatically: refund payment {provider_ref} in Stripe.")
        raise HTTPException(status_code=exc.status_code, detail=f"{exc.detail} {tail}")

    token = None
    if method == "cash":
        try:   # opens the cash drawer where a register computer is set up; never undoes the payment
            token = await g["_issue_pos_token"](action="open_drawer", workstation_id=workstation_id)
        except Exception as exc:
            _log.warning("video session %s: drawer token not issued: %s", booking_id, exc)
    after = await sessions.send_confirmation(g, await sessions.get(g, booking_id))
    return {"booking": after, "amount": amount, "change": change, "open_drawer_token": token}


async def hold(g: dict, user: dict, *, client_id: str, dog_id: str, day: str, when: str, notes: str) -> dict:
    """Book a session that is about to be paid on the card reader: its time
    is held, unpaid, like a client's own unpaid booking, and "Take payment"
    then charges the reader for it. Booked first, charged second, so a card
    is never charged for a time that turns out to be taken."""
    await g["_require_register_day_open"](g["business_today"]().isoformat())
    return await sessions.create(
        g, client_id=client_id, dog_id=dog_id, day=day, when=when, notes=notes, staff=True,
        video={"booked_by": "staff", "scheduled_by": user.get("id"), "scheduled_by_name": _who(user),
               "hold_until": sessions.utc_in(sessions.HOLD_MINUTES * 60)})


async def schedule_and_pay(g: dict, user: dict, *, client_id: str, dog_id: str, day: str, when: str, notes: str,
                           method: str, tendered_amount: Optional[float], workstation_id: Optional[str]) -> dict:
    """Staff book a paid session and take the money for it in one step. If
    the money can't be taken (the register is closed, say) no time is taken
    either."""
    if method == READER:
        raise HTTPException(status_code=400, detail="For the card reader, book the session first (it holds the time), then "
                                                    "charge the reader for it with Take payment.")
    await _ready_to_take(g, method=method, amount=sessions.price_of(await sessions.service(g)), tendered_amount=tendered_amount)
    booking = await hold(g, user, client_id=client_id, dog_id=dog_id, day=day, when=when, notes=notes)
    try:
        return await pay(g, booking["id"], user, method=method, tendered_amount=tendered_amount, workstation_id=workstation_id)
    except Exception:
        await deletion_log.delete_one(g["db"], "bookings", {"id": booking["id"], sessions.FLAG: True, **sessions.UNPAID})
        raise


# ───────────────────────────────────────────── giving it back

async def _record_given_back(g: dict, booking: dict, *, method: str, user: Optional[dict], note: str,
                             stripe_refund_id: Optional[str] = None) -> bool:
    """The money has gone back: mark the session refunded and write the
    reversal, once. False when another request recorded it first."""
    db, booking_id = g["db"], booking["id"]
    stamp = (booking.get("video") or {}).get("paid_in_person") or {}
    amount = round(float(stamp.get("amount") or 0), 2)
    today, now = g["business_today"]().isoformat(), g["now_iso"]()
    who = _who(user or {})
    res = await db.bookings.update_one(
        {"id": booking_id, sessions.FLAG: True, "status": "cancelled", "video.refunded": {"$exists": False}},
        {"$set": {"video.refunded": refund_ref(booking_id),
                  "video.refund": {"state": "sent", "amount": amount, "in_person": True, "method": method, "at": now,
                                   "by": (user or {}).get("id"), "by_name": who,
                                   **({"stripe_refund_id": stripe_refund_id} if stripe_refund_id else {})}}})
    if res.matched_count != 1:
        return False
    try:
        await db.retail_sales.insert_one({
            "id": str(uuid.uuid4()), "date": today,
            "description": f"Video Help Session refund · {booking.get('dog_name') or 'dog'} · {_when(booking)}",
            "amount": -amount, "tax_amount": 0.0, "category": "Refund", "notes": note,
            "payment_method": method, "client_id": booking.get("client_id"), "client_name": booking.get("client_name") or "",
            "source_kind": "refund", "video_booking_id": booking_id, "video_income_ref": refund_ref(booking_id),
            **({"processor": "stripe_terminal", "processor_refund_id": stripe_refund_id} if stripe_refund_id else {}),
            "created_at": now, "created_by": (user or {}).get("id"), "logged_by": who or "staff",
        })
    except Exception as exc:
        await db.bookings.update_one(
            {"id": booking_id, "video.refunded": refund_ref(booking_id)},
            {"$unset": {"video.refunded": ""}, "$set": {"video.refund.state": "manual"}})
        _log.error("video session %s: money given back not recorded: %s", booking_id, exc)
        raise HTTPException(status_code=503, detail="That couldn't be recorded. Please try again.")
    return True


async def on_cancelled(g: dict, booking: dict, user: Optional[dict] = None) -> dict:
    """A session paid in person was cancelled. Paid on the card reader: it
    is refunded to that card here. Paid any other way: the app can't hand
    money back, so note that a person must. Returns what the screen says.
    Never raises: the cancel has already happened and must stand."""
    stamp = (booking.get("video") or {}).get("paid_in_person") or {}
    amount = round(float(stamp.get("amount") or 0), 2)
    method = stamp.get("method")
    if (booking.get("video") or {}).get("refunded"):
        return {"state": "sent", "amount": amount, "in_person": True, "method": method}
    if method == READER and stamp.get("provider_ref"):
        try:
            refund_id = await _send_reader_charge_back(g, stamp["provider_ref"], amount, key=f"video-refund-{booking['id']}")
            if refund_id:
                await _record_given_back(g, booking, method=READER, user=user, note="Refunded to the card it was paid with",
                                         stripe_refund_id=refund_id)
                return {"state": "sent", "amount": amount, "in_person": True, "method": method}
        except Exception as exc:   # falls through to "a person must": nothing is lost, it is only not automatic
            _log.error("video session %s: card-reader refund not completed: %s", booking.get("id"), exc)
    await g["db"].bookings.update_one(
        {"id": booking["id"], "video.refunded": {"$exists": False}},
        {"$set": {"video.refund": {"state": "manual", "amount": amount, "in_person": True, "method": method,
                                   "at": g["now_iso"]()}}})
    return {"state": "manual", "amount": amount, "in_person": True, "method": method}


async def give_back(g: dict, booking_id: str, user: dict, *, method: str, workstation_id: Optional[str] = None) -> dict:
    """"Money given back": staff have handed the payment back for a
    cancelled session. Records the reversal, once."""
    db = g["db"]
    booking = await sessions.get(g, booking_id)
    v = booking.get("video") or {}
    stamp = v.get("paid_in_person") or {}
    amount = round(float(stamp.get("amount") or 0), 2)
    if not stamp:
        raise HTTPException(status_code=409, detail="This session wasn't paid for in person. An online payment is refunded to the card.")
    if v.get("refunded"):
        return {"booking": booking, "amount": amount, "open_drawer_token": None}
    if booking.get("status") != "cancelled":
        raise HTTPException(status_code=409, detail="Cancel the session first; then record the money given back.")
    if (v.get("refund") or {}).get("state") != "manual":
        # Forfeited (the payment is kept) or closed as missed: nothing is owed
        # back unless the owner chooses Refund, which is what sets this.
        raise HTTPException(status_code=409, detail="No money is owed back for this session. If you've decided to return it, use Refund first.")
    if method not in GIVE_BACK_METHODS:
        raise HTTPException(status_code=400, detail="Please choose how you gave the money back.")
    today = g["business_today"]().isoformat()
    await g["_require_register_day_open"](today)
    if method == "cash" and not await db.cash_drawer_sessions.find_one({"date": today}, {"_id": 1}):
        raise HTTPException(status_code=400, detail="Open the register before giving cash back.")
    if not await _record_given_back(g, booking, method=method, user=user, note=f"Given back by {LABELS[method]}"):
        raise HTTPException(status_code=409, detail="This video session just changed. Refresh and check whether it was already recorded.")
    token = None
    if method == "cash":
        try:
            token = await g["_issue_pos_token"](action="open_drawer", workstation_id=workstation_id)
        except Exception as exc:
            _log.warning("video session %s: drawer token not issued: %s", booking_id, exc)
    return {"booking": await sessions.get(g, booking_id), "amount": amount, "open_drawer_token": token}
