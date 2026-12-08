"""Paying a photography session's fee with a photo session credit.

A photo session credit is the fourth kind of prepaid credit (daycare,
training, boarding, photography). It is sold, adjusted and audited exactly
like the others: a prepaid pack whose `service_type` is "photography" makes a
`credit_lots` row, and the client's `photography_credits` balance always
equals what is left on those lots.

What is different is where it is SPENT. The other three are spent at
check-out on the visit. A photography session's fee is paid apart from the
visit (fee.py), so this credit is spent there, and nowhere else:

  * check-out never takes it (a photography booking needs 0 credits, and a
    fee session's check-out charges nothing for the session);
  * Log Service refuses it;
  * and a daycare, boarding or training credit can never pay a session fee,
    because lots are only ever taken from their own kind.

The rules:

  * only a session type that says so takes a credit (`photo.accepts_credit`);
  * one credit per session. It pays for the session with the pets its price
    covers. Each pet past that still pays the extra-pet fee, in money, the
    usual ways. So `fee.price` is always "what is left to pay in money", and
    every existing way of taking, refunding and reporting money is unchanged;
  * a credit that covers the whole fee settles it there and then;
  * the credit goes back, whole, when the session is cancelled (however
    late), and when an unpaid hold runs out before the rest was paid. A
    no-show keeps it, as a no-show keeps a paid fee;
  * using a credit writes NO income. The money was counted once, the day the
    pack was sold. Counting the session too would count it twice.

`fee.credit` on the session: {"qty", "value", "client_id", "redemptions",
"at", "by", "by_name", "by_client", "returned_at"}. `redemptions` are the
exact lots the credit came from, so it goes back to the same ones.
"""
from __future__ import annotations

import logging
import math
from typing import List, Optional

from fastapi import HTTPException

from domains.photography import fee as fees, service_fields, sessions

_log = logging.getLogger(__name__)

POOL = "photography"
FIELD = "photography_credits"


def _who(user: Optional[dict]) -> str:
    u = user or {}
    return u.get("display_name") or u.get("name") or u.get("email") or ""


async def balance(g: dict, client_id: Optional[str]) -> int:
    """Whole photo session credits this client can use."""
    if not client_id:
        return 0
    db = g["db"]
    client = await db.clients.find_one({"id": client_id}, {"_id": 0, FIELD: 1}) or {}
    try:
        return max(0, int(math.floor(float(client.get(FIELD) or 0) + 1e-6)))
    except (TypeError, ValueError):
        return 0


def split(service: Optional[dict], pets: int) -> dict:
    """What a credit does to a session of this type with this many pets."""
    full = service_fields.fee_for(service, max(1, int(pets or 1)))
    covers = round(min(full, service_fields.credit_cover(service)), 2)
    return {"full": full, "covers": covers, "remaining": round(max(0.0, full - covers), 2)}


def offer_for(service: Optional[dict], fee: Optional[dict], bookings: List[dict], credits: int) -> Optional[dict]:
    """What a screen offers: {"available", "covers", "remaining"} when a credit
    could be used on this session right now, else None."""
    live = sessions.live_of(bookings)
    if (not fee or not live or credits < 1 or fees.settled(fee) or fees.credit_of(fee)
            or not service_fields.accepts_credit(service)):
        return None
    parts = split(service, len(live))
    if parts["covers"] <= 0.005:
        return None
    return {"available": int(credits), "covers": parts["covers"], "remaining": parts["remaining"]}


async def offer(g: dict, bookings: List[dict], fee: Optional[dict]) -> Optional[dict]:
    if not bookings or not fee:
        return None
    service = await fees._service(g, bookings)
    if not service_fields.accepts_credit(service):
        return None
    return offer_for(service, fee, bookings, await balance(g, fees.payer_of(bookings)["client_id"]))


async def _put_back(g: dict, client_id: str, redemptions: List[dict], why: str) -> None:
    """One credit back on the lots it came from, and on the balance. If those
    lots are gone (a voided or deleted sale), it comes back as a new lot through
    the app's one credit-adjustment service, so lots and balance still agree."""
    db = g["db"]
    restored = float(await g["_restore_credit_lots"](redemptions, 1) or 0)
    if restored > 0.0001:
        await db.clients.update_one({"id": client_id}, {"$inc": {FIELD: round(restored, 2)}})
    missing = round(1 - restored, 2)
    if missing > 0.0001:
        await g["_mutate_client_credits"](client_id, POOL, missing, source="photo_session_credit_returned", reason=why)


async def use(g: dict, booking_id: str, user: dict) -> dict:
    """Put one of the payer's photo session credits on this session's fee.
    Safe to press twice: the second press changes nothing. Returns the fee."""
    db = g["db"]
    bookings, fee = await fees.load(g, booking_id)
    if not fee:
        raise HTTPException(status_code=409, detail="This session has no session fee, so there is nothing for a credit to pay.")
    live = sessions.live_of(bookings)
    if not live:
        raise HTTPException(status_code=409, detail="This session was cancelled, so there is nothing to pay for.")
    key = sessions.key_of(bookings[0])
    if fees.credit_of(fee):
        return fee   # the same press, arriving twice
    if fees.settled(fee):
        raise HTTPException(status_code=409, detail="This session's fee is already paid (or waived).")
    service = await fees._service(g, bookings)
    name = (service or {}).get("name") or "This session type"
    if not service_fields.accepts_credit(service):
        raise HTTPException(status_code=409, detail=f"{name} can't be paid for with a photo session credit.")
    client_id = fees.payer_of(bookings)["client_id"]
    if await balance(g, client_id) < 1:
        raise HTTPException(status_code=409, detail="There is no photo session credit left on this account.")
    parts = split(service, len(live))
    if parts["covers"] <= 0.005:
        raise HTTPException(status_code=409, detail="There is nothing for a credit to pay on this session.")

    lot_value, redemptions, taken = await g["_consume_credit_lots"](client_id, 1, POOL)
    if taken < 0.9999:   # one session is one whole credit; part of one is not enough
        if redemptions:
            await g["_restore_credit_lots"](redemptions, taken)
        raise HTTPException(status_code=409, detail="There is no photo session credit left on this account.")
    spent = await db.clients.update_one({"id": client_id, FIELD: {"$gte": 1}}, {"$inc": {FIELD: -1}})
    if spent.matched_count != 1:
        await g["_restore_credit_lots"](redemptions, 1)
        raise HTTPException(status_code=409, detail="There is no photo session credit left on this account.")

    now = g["now_iso"]()
    record = {"qty": 1, "value": parts["covers"], "lot_value": round(float(lot_value or 0), 2), "client_id": client_id,
              "redemptions": redemptions, "at": now, "by": user.get("id"), "by_name": _who(user),
              "by_client": user.get("role") == "client", "returned_at": None}
    whole = parts["remaining"] <= 0.005
    was_held = any(b.get(fees.HOLD) for b in bookings)
    done = False
    try:
        if whole:
            # The credit pays all of it. The one write that settles a fee decides who settled it.
            done = await fees._settle(g, bookings, {"paid": True, "paid_at": now, "paid_amount": 0.0, "paid_how": "credit",
                                                    "price": 0.0, "credit": record},
                                      "fee_paid_credit", user, {"credits": 1, "covers": parts["covers"]})
        else:
            res = await db.photo_sessions.update_one(
                {"session_key": key, "fee.paid": {"$ne": True}, "fee.waived": {"$ne": True},
                 "$or": [{"fee.credit": {"$exists": False}}, {"fee.credit.returned_at": {"$type": "string"}}]},
                {"$set": {"fee.credit": record, "fee.price": parts["remaining"], "updated_at": now},
                 "$push": {"timeline": {"$each": [sessions._event(g, user, "fee_credit_used", {
                     "credits": 1, "covers": parts["covers"], "remaining": parts["remaining"]})],
                     "$slice": -sessions.TIMELINE_KEEP}}})
            done = res.matched_count == 1
    except Exception as exc:
        _log.error("photography session %s: credit not recorded: %s", key, exc)
    if not done:
        # Someone paid, waived or put a credit on it in the same moment: this credit was never used.
        await _put_back(g, client_id, redemptions, "A photo session credit that was not used after all")
        raise HTTPException(status_code=409, detail="This session just changed. Refresh and check whether it is already paid.")
    if whole:
        await fees.confirm(g, await sessions.session_bookings(g, booking_id), was_held=was_held)
    return await fees._fee_row(g, key)


async def give_back(g: dict, key: str, fee: Optional[dict], user: Optional[dict], why: str) -> bool:
    """The credit on this session's fee goes back to the client, once. True
    when a credit was there and is back; False when there was none, it had
    gone back already, or it could not be given back this time (then it still
    stands on the fee, so a later call tries again). Never raises."""
    db = g["db"]
    credit = fees.credit_of(fee)
    if not credit:
        return False
    try:
        now = g["now_iso"]()
        claimed = await db.photo_sessions.update_one(
            {"session_key": key, "fee.credit.at": credit.get("at"), "fee.credit.returned_at": None},
            {"$set": {"fee.credit.returned_at": now, "fee.credit.returned_why": why, "updated_at": now},
             "$push": {"timeline": {"$each": [sessions._event(g, user, "fee_credit_returned", {"credits": 1, "why": why})],
                                    "$slice": -sessions.TIMELINE_KEEP}}})
        if claimed.matched_count != 1:
            return False   # given back by another request in the same moment
        try:
            await _put_back(g, credit.get("client_id"), credit.get("redemptions") or [], why)
        except Exception:
            # Not back on the account: take the "returned" mark off so it is tried again.
            await db.photo_sessions.update_one({"session_key": key, "fee.credit.at": credit.get("at")},
                                               {"$set": {"fee.credit.returned_at": None}, "$unset": {"fee.credit.returned_why": ""}})
            raise
        return True
    except Exception as exc:
        _log.error("photography session %s: photo session credit not given back: %s", key, exc)
        return False
