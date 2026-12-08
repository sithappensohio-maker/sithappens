"""A photography session's fee.

A session of a photography service that has session-type fields (a `photo`
block) has ONE fee for the whole session: the service's price, plus the
extra-pet fee for each pet past the included number (service_fields.fee_for).

The fee is paid apart from the visit, the way a Video Help Session is:

  * the bookings carry no money. Money on a booking before check-out locks it
    (no check-in, no cancel, no move), and check-out would count it again;
  * the fee and whether it is settled live on the session
    (`photo_sessions.fee`), so a multi-dog session has one fee, not one per dog;
  * each payment is its own income row (`retail_sales`, source_kind
    `photo_session_fee`), written the day the money arrives. That is what
    files it under Finance -> Photography Sessions, and counts it once;
  * check-out charges $0 for the session itself (`at_checkout`), and refuses
    while the fee is still owed. Add-ons are charged there as on any visit.

Paying:

  * online (fee_online.py, a Shop basket line) by the client, or
  * at the desk (`pay`): cash, check, Venmo, the card reader, or a split.
    The desk's rules for taking money are the ones Video Sessions already use
    (video_sessions/in_person.py); they are imported, not copied;
  * or staff waive it (`waive`), which needs the pricing permission.

A session type is "pay online to book" or "pay at the session":

  * pay online to book: a client's booking is saved confirmed but unpaid,
    holding its time for HOLD_MINUTES. Paying keeps it. A hold that runs out
    stops holding the time at once (bookings/time_pool.py) and is deleted
    (`release_lapsed`);
  * pay at the session: nothing is held; the fee is taken when they arrive.

Cancelling the whole session gives the money back (`after_closed`): to the
card for an online or card-reader payment; anything else is shown to staff as
money to hand back. There is no cancellation charge.
"""
from __future__ import annotations

import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from fastapi import HTTPException
from pymongo.errors import DuplicateKeyError

from domains.backup import deletion_log
from domains.bookings import time_pool
from domains.bookings.blocks import BookingBlocked, pretty_date, pretty_time
from domains.photography import change_rules, service_fields, sessions, studio_settings
from domains.photography.change_rules import kept_of
from domains.video_sessions import in_person as desk   # the desk's one set of rules for taking money

_log = logging.getLogger(__name__)

FLAG = "photo_fee_session"            # on every booking row of a session that has a fee
HOLD = time_pool.PHOTO_HOLD           # on every row while a client's unpaid session holds its time
HOLD_MINUTES = 15
HOLD_PAST_CARD_PAGE_SECONDS = 600
INCOME_KIND = "photo_session_fee"     # retail_sales.source_kind of a fee payment
PAYMENT_KIND = "photo_session_payment"   # `source.kind` on a card-reader part's `payments` row
READER = desk.READER
# A session whose fee is not settled and whose hold is still on the row.
UNPAID_HOLD = {FLAG: True, HOLD: {"$type": "string"}, "status": "approved"}


def utc_in(seconds: int) -> str:
    return (datetime.now(timezone.utc) + timedelta(seconds=int(seconds))).isoformat()


def _who(user: Optional[dict]) -> str:
    u = user or {}
    return u.get("display_name") or u.get("name") or u.get("email") or ""


def _usd(amount: float) -> str:
    return f"${float(amount or 0):.2f}"


def applies(service: Optional[dict]) -> bool:
    """Whether sessions of this service carry a fee of their own."""
    return bool(service) and service.get("service_type") == "photography" and bool(service_fields.of(service))


def is_fee_session(booking: Optional[dict]) -> bool:
    return bool((booking or {}).get(FLAG))


# "Your session", not "your studio session": some session types are outdoors.
STANDARD_NOTICE = ("The session fee covers your session, the photographer's time, editing and a private online "
                   "gallery. Digital images, prints and other products are not included: you choose and buy those "
                   "from your gallery afterwards.")


def describe(service: Optional[dict]) -> Optional[dict]:
    """What a booking screen says about a session type's fee, or None when the
    service has no fee of its own. One answer for every screen: how it is
    priced, when it is paid, and what the fee does and does not include."""
    if not applies(service):
        return None
    photo = service_fields.of(service)
    online = service_fields.pay_when(service) == service_fields.PAY_ONLINE and service_fields.fee_for(service, 1) > 0.005
    includes = str(photo.get("fee_includes") or "").strip()
    notice = STANDARD_NOTICE if not includes else (
        f"The session fee includes {includes}. Anything else (more digital images, prints and other products) "
        "is not included: you choose and buy it from your gallery afterwards.")
    return {
        "base_price": round(float((service or {}).get("base_price") or 0), 2),
        "included_pets": int(photo.get("included_pets") or 1), "max_pets": service_fields.max_pets(service) or 1,
        "extra_pet_fee": round(float(photo.get("extra_pet_fee") or 0), 2),
        "pay_when": service_fields.PAY_ONLINE if online else service_fields.PAY_AT_SESSION,
        "hold_minutes": HOLD_MINUTES if online else 0,
        "notice": notice,
        "cancellation_policy": str(photo.get("cancellation_policy") or "").strip(),
        "prep_instructions": str(photo.get("prep_instructions") or "").strip(),
        "location": str(photo.get("location") or "").strip(),
        "gallery_delivery_days": photo.get("gallery_delivery_days"),
        # A seasonal session type: the days a client can book it on ("" = always).
        "available_from": service_fields.window(service)[0], "available_until": service_fields.window(service)[1],
        "available_words": service_fields.window_words(service),
        # Changing a booked session (change_rules.py): the notice a free change needs, the share
        # of the fee that comes back when it is cancelled later, and a client's own online moves.
        "change_terms": service_fields.change_terms(service),
        # Who may book it online: "" for anyone, or the sentence for a training-graduates session type.
        "eligibility": service_fields.GRADUATES if service_fields.graduates_only(service) else service_fields.ANYONE,
        "eligibility_note": service_fields.GRADUATES_NOTE if service_fields.graduates_only(service) else "",
        # Whether one photo session credit pays for it, and how much of the fee that is
        # (the session with the pets its price covers; extra pets still pay their fee).
        "accepts_credit": service_fields.accepts_credit(service),
        "credit_covers": service_fields.credit_cover(service) if service_fields.accepts_credit(service) else 0.0,
        # The same shape as domains/payment_timing.describe, so a screen that reads `payment` needs no new case.
        "payment": ({"timing": "pay_online", "short": "Pay online to book",
                     "detail": "The session fee is paid online when you book. Your time is held for a few minutes while you pay.",
                     "enforced": True, "collects_payment_during_booking": True}
                    if online else
                    {"timing": "at_dropoff", "short": "Pay at your session",
                     "detail": "Nothing to pay now. The session fee is paid when you arrive.",
                     "enforced": False, "collects_payment_during_booking": False}),
    }


def settled(fee: Optional[dict]) -> bool:
    return bool((fee or {}).get("paid") or (fee or {}).get("waived"))


def credit_of(fee: Optional[dict]) -> dict:
    """The photo session credit standing against this fee ({} when there is none,
    or it was given back). session_credit.py puts it there and takes it off."""
    credit = (fee or {}).get("credit")
    return credit if isinstance(credit, dict) and not credit.get("returned_at") else {}


def credit_value(fee: Optional[dict]) -> float:
    """How much of the fee that credit pays. `fee.price` is always what is left to pay in money."""
    return round(float(credit_of(fee).get("value") or 0), 2)


def stamp_new_booking(doc: dict, service: Optional[dict], *, is_staff: bool) -> None:
    """Called while a booking row is being built, before it is saved. A fee
    session's row carries no money, and a client's pay-to-book row starts
    confirmed with a hold on its time."""
    if not applies(service):
        return
    doc[FLAG] = True
    doc.update({"estimated_price": 0.0, "unit_price": 0.0, "list_unit_price": 0.0, "cost": 0,
                "credit_units_required": 0, "price_source": "photo_session_fee",
                "price_label": "Session fee paid separately", "preferred_rate_applied": False, "price_override_id": None})
    snapshot = doc.get("pricing_snapshot")
    if isinstance(snapshot, dict):
        snapshot.update({"unit_price": 0.0, "list_unit_price": 0.0, "price_source": "photo_session_fee",
                         "price_label": "Session fee paid separately", "preferred_rate_applied": False,
                         "price_override_id": None})
    if not is_staff and service_fields.pay_when(service) == service_fields.PAY_ONLINE and service_fields.fee_for(service, 1) > 0.005:
        doc["status"] = "approved"        # confirmed by paying, not by staff approval
        doc[HOLD] = utc_in(HOLD_MINUTES * 60)


def _when(booking: dict) -> str:
    return f"{pretty_date(booking.get('date'))} at {pretty_time(booking.get('time') or '')}"


def _dogs(bookings: List[dict]) -> str:
    names = [b.get("dog_name") for b in (sessions.live_of(bookings) or bookings) if b.get("dog_name")]
    return ", ".join(names) or "dog"


def payer_of(bookings: List[dict]) -> dict:
    """Who the income is recorded against: a friends & family group's payer, else the lead booking's client."""
    lead = sessions.lead_of(bookings)
    payer_id = lead.get("bill_to_client_id") or lead.get("client_id")
    name = lead.get("bill_to_client_name") if lead.get("bill_to_client_id") else lead.get("client_name")
    return {"client_id": payer_id, "client_name": name or ""}


# ───────────────────────────────────────────── the fee record

async def _service(g: dict, bookings: List[dict]) -> Optional[dict]:
    db = g["db"]
    service_id = sessions.lead_of(bookings).get("service_id")
    return await db.services.find_one({"id": service_id}, {"_id": 0}) if service_id else None


async def _fee_row(g: dict, key: str) -> dict:
    db = g["db"]
    row = await db.photo_sessions.find_one({"session_key": key}, {"_id": 0, "fee": 1}) or {}
    return row.get("fee") if isinstance(row.get("fee"), dict) else {}


async def ensure(g: dict, bookings: List[dict]) -> dict:
    """The session's fee, opened or re-priced as needed. While it is unpaid
    the price follows the session (a dog added or cancelled); once it is
    settled it never changes. {} for a session that has no fee."""
    db = g["db"]
    if not any(is_fee_session(b) for b in bookings):
        return {}
    key = sessions.key_of(bookings[0])
    fee = await _fee_row(g, key)
    live = sessions.live_of(bookings)
    if settled(fee) or (fee and not live):
        return fee
    service = await _service(g, bookings)
    pets = max(1, len(live))
    # A photo session credit on the fee pays its share; the price is what is left to pay in money.
    covered = credit_value(fee)
    price = round(max(0.0, service_fields.fee_for(service, pets) - covered), 2)
    if fee and abs(float(fee.get("price") or 0) - price) < 0.005 and fee.get("pets") == pets:
        return fee
    now = g["now_iso"]()
    changes: Dict[str, Any] = {"fee.price": price, "fee.pets": pets, "fee.service_id": (service or {}).get("id"),
                               "fee.pay_when": service_fields.pay_when(service), "updated_at": now}
    by_credit = price <= 0.005 and covered > 0.005
    if by_credit:
        # A pet left the session and the credit now covers all of it: it is paid, by the credit.
        changes.update({"fee.paid": True, "fee.paid_at": now, "fee.paid_amount": 0.0, "fee.paid_how": "credit"})
    elif price <= 0.005:
        changes.update({"fee.waived": True, "fee.waived_reason": "No charge", "fee.waived_at": now})
    if not fee:
        # First opened: the session keeps the change terms it was booked under (change_rules.py).
        changes["fee.terms"] = service_fields.change_terms(service)
    cfg = await studio_settings.live_config(g)
    try:
        await db.photo_sessions.update_one(
            {"session_key": key, "fee.paid": {"$ne": True}, "fee.waived": {"$ne": True}},
            {"$set": changes,
             "$setOnInsert": {"id": str(uuid.uuid4()), "created_at": now, "checklist": sessions.default_checklist(cfg),
                              "fee.opened_at": now}},
            upsert=True)
    except DuplicateKeyError:
        pass   # settled, or opened, by another request in the same moment: read what is there
    if by_credit:   # settled, so it stops being an unpaid hold (release_lapsed deletes those)
        await db.bookings.update_many({"id": {"$in": [b["id"] for b in bookings]}}, {"$unset": {HOLD: ""}})
    return await _fee_row(g, key)


async def load(g: dict, booking_id: str) -> tuple:
    """(the session's booking rows, its fee)."""
    bookings = await sessions.session_bookings(g, booking_id)
    return bookings, await ensure(g, bookings)


def state_of(fee: dict) -> str:
    """none | unpaid | paid | waived | refunded"""
    return sessions.fee_state(fee)


def owed_back(fee: dict, bookings: List[dict]) -> float:
    """What a person still has to hand back for a cancelled session paid at the desk."""
    stamp, refund = fee.get("paid_in_person") or {}, fee.get("refund") or {}
    if not stamp or fee.get("refunded") or sessions.live_of(bookings) or refund.get("state") != "manual":
        return 0.0
    return round(float(refund.get("amount") if refund.get("amount") is not None else stamp.get("amount") or 0), 2)


def view(fee: dict, bookings: List[dict], *, staff: bool) -> dict:
    """The fee as a screen shows it. Payment status only: it says nothing
    about how far the photos have got (sessions.status_of does that)."""
    if not fee:
        return {"applies": False, "state": "none"}
    hold = next((b.get(HOLD) for b in bookings if b.get(HOLD)), None)
    stamp = fee.get("paid_in_person") or {}
    key = sessions.key_of(bookings[0])
    out = {
        "applies": True, "state": state_of(fee), "price": round(float(fee.get("price") or 0), 2),
        "pets": int(fee.get("pets") or 1), "pay_when": fee.get("pay_when") or service_fields.PAY_ONLINE,
        "paid_at": fee.get("paid_at"), "paid_amount": round(float(fee.get("paid_amount") or 0), 2),
        "paid_how": stamp.get("method") or ("credit" if fee.get("paid_how") == "credit" else "online" if fee.get("paid") else ""),
        # A photo session credit used on it: what it pays, and the whole fee before it
        # (`price` is what is left to pay in money). `returned` once the session was cancelled.
        "credit_value": credit_value(fee), "full_price": round(float(fee.get("price") or 0) + credit_value(fee), 2),
        "credit_returned": bool(isinstance(fee.get("credit"), dict) and fee["credit"].get("returned_at")),
        "hold_until": hold if not settled(fee) else None,
        "refund_state": "sent" if fee.get("refunded") else str((fee.get("refund") or {}).get("state") or ""),
        "refund_amount": round(float((fee.get("refund") or {}).get("amount") or 0), 2),
        # Kept when the session was cancelled late (0 when nothing was), and the notice that was missed.
        "kept_amount": kept_of(fee), "kept_notice_hours": int((fee.get("late_cancel") or {}).get("notice_hours") or 0),
        # What the Shop checkout needs to take this fee online.
        "pay": ({"kind": "photo_session", "ref_id": f"ps:{key}", "amount": round(float(fee.get("price") or 0), 2)}
                if not settled(fee) and sessions.live_of(bookings) else None),
    }
    if staff:
        out.update({
            "paid_parts": [{"method": p.get("method"), "amount": round(float(p.get("amount") or 0), 2)}
                           for p in (stamp.get("tenders") or [])],
            "receipt_id": stamp.get("receipt_id") or "", "paid_by_name": stamp.get("by_name") or "",
            "waived_reason": fee.get("waived_reason") or "", "waived_by_name": fee.get("waived_by_name") or "",
            "owed_back": owed_back(fee, bookings),
            "dispute_status": str((fee.get("dispute") or {}).get("status") or ""),
        })
    return out


async def _settle(g: dict, bookings: List[dict], fields: dict, kind: str, user: Optional[dict], detail: dict) -> bool:
    """The one write that settles a fee (paid, or waived). True for the write
    that did it; False when it was settled already. Lets go of the hold."""
    db, now = g["db"], g["now_iso"]()
    res = await db.photo_sessions.update_one(
        {"session_key": sessions.key_of(bookings[0]), "fee.price": {"$exists": True},
         "fee.paid": {"$ne": True}, "fee.waived": {"$ne": True}},
        {"$set": {**{f"fee.{k}": v for k, v in fields.items()}, "updated_at": now},
         "$push": {"timeline": {"$each": [sessions._event(g, user, kind, detail)], "$slice": -sessions.TIMELINE_KEEP}}})
    if res.matched_count != 1:
        return False
    await db.bookings.update_many({"id": {"$in": [b["id"] for b in bookings]}}, {"$unset": {HOLD: ""}})
    return True


async def confirm(g: dict, bookings: List[dict], *, was_held: bool) -> None:
    """The fee is settled, so the session is really booked: tell the client,
    and (for one a client booked and has just paid for) tell the owner, who
    was not told while it was only a hold. Never fails the payment."""
    db = g["db"]
    from domains.photography import session_emails   # late: it imports this module
    await session_emails.confirmed(g, bookings)       # once per session; never raises
    try:
        lead = sessions.lead_of(bookings)
        client = await db.clients.find_one({"id": lead.get("client_id")}, {"_id": 0})
        if client and was_held:
            await g["notify_admin_new_booking"](lead, client)
    except Exception as exc:
        _log.warning("photography session %s: confirmation not sent: %s", sessions.key_of(bookings[0]), exc)


async def waive(g: dict, booking_id: str, user: dict, reason: str) -> dict:
    """Staff decide this session has no fee (a gift, a reshoot). The caller
    has checked the pricing permission."""
    bookings, fee = await load(g, booking_id)
    if not fee:
        raise HTTPException(status_code=409, detail="This session has no session fee.")
    if not sessions.live_of(bookings):
        raise HTTPException(status_code=409, detail="This session was cancelled, so there is nothing to waive.")
    reason = str(reason or "").strip()[:300]
    if not reason:
        raise HTTPException(status_code=400, detail="Say why the fee is being waived.")
    was_held = any(b.get(HOLD) for b in bookings)
    if not await _settle(g, bookings, {"waived": True, "waived_reason": reason, "waived_by": user.get("id"),
                                       "waived_by_name": _who(user), "waived_at": g["now_iso"]()},
                         "fee_waived", user, {"amount": fee.get("price"), "reason": reason}):
        raise HTTPException(status_code=409, detail="This session's fee is already paid or waived.")
    bookings = await sessions.session_bookings(g, booking_id)
    await confirm(g, bookings, was_held=was_held)
    return await _fee_row(g, sessions.key_of(bookings[0]))


# ───────────────────────────────────────────── check-out

async def at_checkout(g: dict, booking: dict) -> bool:
    """Called by check-out. False for a booking with no session fee. For a fee
    session: refuses while the fee is owed, else True (the caller then charges
    $0 for the session itself)."""
    if not is_fee_session(booking):
        return False
    bookings, fee = await load(g, booking["id"])
    if not settled(fee):
        raise HTTPException(status_code=409, detail=(
            f"The {_usd(fee.get('price'))} session fee hasn't been paid yet. Take payment for it on the photography "
            "session (or waive it), then check out."))
    return True


# ───────────────────────────────────────────── holds that ran out

def hold_lapsed(booking: dict, now_iso: Optional[str] = None) -> bool:
    return time_pool.photo_hold_lapsed(booking, now_iso)


async def release_lapsed(g: dict) -> int:
    """Delete sessions a client booked to pay online, never paid for, and
    whose hold ran out. They stopped holding their time already; this takes
    them off the lists. A payment that lands afterwards finds no session and
    sends its order to "needs attention" for a refund."""
    db = g["db"]
    now = datetime.now(timezone.utc).isoformat()
    lapsed = await db.bookings.find({**UNPAID_HOLD, HOLD: {"$type": "string", "$lte": now}},
                                    {"_id": 0, "id": 1, "group_id": 1}).to_list(500)
    if not lapsed:
        return 0
    keys = list({sessions.key_of(b) for b in lapsed})
    # A photo session credit was put on one of them, but the rest of its fee was never paid:
    # the credit goes back BEFORE the session is deleted. One that could not be given back
    # this time is left alone and tried again on the next pass, so a credit is never lost.
    from domains.photography import session_credit   # late: it imports this module
    stuck = set()
    async for row in db.photo_sessions.find({"session_key": {"$in": keys}, "fee.credit": {"$exists": True}},
                                            {"_id": 0, "session_key": 1, "fee": 1}):
        fee_row = row.get("fee") if isinstance(row.get("fee"), dict) else {}
        if credit_of(fee_row) and not await session_credit.give_back(
                g, row["session_key"], fee_row, None, "Its time was not kept: the rest of the fee was not paid in time"):
            stuck.add(row["session_key"])
    if stuck:
        lapsed = [b for b in lapsed if sessions.key_of(b) not in stuck]
        keys = [k for k in keys if k not in stuck]
        if not lapsed:
            return 0
    # Through the deletion log, like every hard delete of a backed-up row.
    gone = await deletion_log.delete_many(db, "bookings", {**UNPAID_HOLD, HOLD: {"$type": "string", "$lte": now},
                                                           "id": {"$in": [b["id"] for b in lapsed]}})
    still = await sessions.bookings_by_key(g, keys)
    empty = [k for k in keys if not still.get(k)]
    if empty:
        await deletion_log.delete_many(db, "photo_sessions", {"session_key": {"$in": empty}, "fee.paid": {"$ne": True},
                                                              "fee.waived": {"$ne": True}})
    return gone


# ───────────────────────────────────────────── taking it at the desk

def income_ref(key: str) -> str:
    return f"photo_in_person:{key}"


def refund_ref(key: str) -> str:
    return f"photo_in_person_refund:{key}"


async def pay(g: dict, booking_id: str, user: dict, *, tenders: Optional[List[dict]] = None, method: Optional[str] = None,
              tendered_amount: Optional[float] = None, provider_ref: Optional[str] = None,
              workstation_id: Optional[str] = None) -> dict:
    """Take the session fee in person. Pass `tenders` (the parts of a split)
    or `method` (+ cash handed over / the reader's charge) for all of it one
    way. Safe to press twice: only the first press takes anything. Returns
    {"fee", "amount", "change", "open_drawer_token", "print_receipt_token", "receipt_id"}."""
    db = g["db"]
    if not tenders:
        tenders = [{"method": method, "tendered_amount": tendered_amount, "provider_ref": provider_ref}]
    try:
        bookings, fee = await load(g, booking_id)
    except HTTPException:
        bookings, fee = [], {}
    key = sessions.key_of(bookings[0]) if bookings else str(booking_id)
    lead = sessions.lead_of(bookings) if bookings else {}
    done = fee.get("paid_in_person") or {}
    asked_refs = {str(t.get("provider_ref") or "") for t in tenders if t.get("method") == READER}
    had_refs = {p.get("provider_ref") for p in desk.parts_of(done) if p.get("method") == READER}
    # The same press arriving twice changes nothing. With the reader that means the
    # SAME charge(s): a different charge against a paid session is a second card
    # payment, which goes on to be refused and refunded below.
    if done.get("ref") == income_ref(key) and (not asked_refs or asked_refs == had_refs):
        return {"fee": fee, "amount": round(float(fee.get("paid_amount") or 0), 2), "change": None,
                "open_drawer_token": None, "print_receipt_token": None, "receipt_id": done.get("receipt_id")}
    if bookings and fee:
        price = round(float(fee.get("price") or 0), 2)
    else:
        nothing = (HTTPException(status_code=404, detail="That photography session wasn't found (the hold on its time may have run out).")
                   if not bookings else
                   HTTPException(status_code=409, detail="This session has no session fee. It is paid for at check-out."))
        # Nothing to pay for. If a card was charged at the reader it has to go back: the parts
        # are let through (at the amounts sent) so the charge can be proved and refunded below.
        price = round(sum(float(t.get("amount") or 0) for t in tenders), 2)
        if not asked_refs:
            raise nothing
        if price <= 0.005:
            raise HTTPException(status_code=nothing.status_code, detail=(
                f"{nothing.detail} THE CARD WAS CHARGED and could not be refunded automatically: "
                f"refund payment {', '.join(sorted(asked_refs))} in Stripe."))
    parts = await desk._clean_parts(g, tenders, price)
    claimed: List[dict] = []   # reader parts proven with Stripe and claimed for this session

    async def undo_cards(detail: str, status: int) -> HTTPException:
        """Refused after a card was charged: the money goes straight back."""
        if not claimed:
            return HTTPException(status_code=status, detail=detail)
        failed = [p["provider_ref"] for p in claimed
                  if not await desk._send_reader_charge_back(g, p["provider_ref"], p["amount"], key=f"photo-pay-undo-{p['provider_ref']}")]
        tail = ("The card charge has been refunded." if not failed else
                f"THE CARD WAS CHARGED and could not be refunded automatically: refund payment {', '.join(failed)} in Stripe.")
        return HTTPException(status_code=status, detail=f"{detail} {tail}")

    try:
        for part in parts:
            if part["method"] == READER:
                # The card has already been charged at the reader. Prove it with Stripe and claim it
                # BEFORE anything below can refuse, so every refusal knows there is a charge to send back.
                await g["_verify_and_claim_booking_stripe_terminal_charge"](
                    booking_id=lead.get("id") or booking_id, provider_ref=part["provider_ref"], amount=part["amount"])
                claimed.append(part)
        if not bookings:
            raise HTTPException(status_code=404, detail="That photography session wasn't found (the hold on its time may have run out).")
        if not fee:
            raise HTTPException(status_code=409, detail="This session has no session fee. It is paid for at check-out.")
        if not sessions.live_of(bookings):
            raise HTTPException(status_code=409, detail="This session was cancelled, so there is nothing to pay for.")
        if settled(fee):
            raise HTTPException(status_code=409, detail="This session's fee is already paid (or waived).")
        if price <= 0.005:
            raise HTTPException(status_code=409, detail="There is nothing to pay for this session.")
        await desk._desk_open(g, parts)

        now, today = g["now_iso"](), g["business_today"]().isoformat()
        receipt_id = str(uuid.uuid4())
        one = parts[0] if len(parts) == 1 else {}
        stamp = {"ref": income_ref(key), "receipt_id": receipt_id, "amount": price, "at": now, "date": today,
                 "method": one.get("method") or "split", "tenders": parts, "by": user.get("id"), "by_name": _who(user),
                 **{k: one[k] for k in ("tendered_amount", "change_given", "provider_ref") if k in one}}
        was_held = any(b.get(HOLD) for b in bookings)
        # Whoever settles it is the one who writes the income: a second press, or
        # the client paying online at the same moment, finds it already settled.
        if not await _settle(g, bookings, {"paid": True, "paid_at": now, "paid_amount": price, "paid_how": "in_person",
                                           "paid_in_person": stamp},
                             "fee_paid", user, {"amount": price, "how": stamp["method"]}):
            raise HTTPException(status_code=409, detail="This session just changed. Refresh and check whether it is already paid.")
        who = payer_of(bookings)
        try:
            for n, part in enumerate(parts):
                how, reader = part["method"], part["method"] == READER
                await db.retail_sales.insert_one({
                    "id": str(uuid.uuid4()), "date": today,
                    "description": f"Photography session fee · {_dogs(bookings)} · {_when(lead)}",
                    "amount": part["amount"], "pre_tax_amount": part["amount"], "tax_amount": 0.0, "tax_rate_pct": 0.0,
                    "category": "Photography session",
                    "notes": f"Paid by {desk.LABELS[how]}" + ("" if one else f" (part of {_usd(price)})"),
                    "payment_method": how, "client_id": who["client_id"], "client_name": who["client_name"],
                    "source_kind": INCOME_KIND, "photo_session_key": key, "photo_booking_id": lead["id"],
                    "photo_income_ref": income_ref(key) if one else f"{income_ref(key)}:{n}",
                    "photo_receipt_id": receipt_id,
                    **({"processor": "stripe_terminal", "processor_payment_id": part["provider_ref"]} if reader else {}),
                    "created_at": now, "created_by": user.get("id"), "logged_by": _who(user) or "staff",
                })
        except Exception as exc:
            # No income row means no record of the money: take the "paid" back so nothing is half done.
            await deletion_log.delete_many(db, "retail_sales", {"photo_session_key": key, "photo_receipt_id": receipt_id})
            await db.photo_sessions.update_one(
                {"session_key": key, "fee.paid_in_person.receipt_id": receipt_id},
                {"$set": {"fee.paid": False}, "$unset": {"fee.paid_at": "", "fee.paid_amount": "", "fee.paid_how": "",
                                                         "fee.paid_in_person": ""}})
            _log.error("photography session %s: in-person payment not recorded: %s", key, exc)
            raise HTTPException(status_code=503, detail="The payment couldn't be recorded, so the fee is not marked paid. Please try again.")
    except HTTPException as exc:
        raise await undo_cards(str(exc.detail), exc.status_code)
    except Exception as exc:   # anything unforeseen, after a card was charged, still sends the card back
        _log.exception("photography session %s: in-person payment failed: %s", key, exc)
        raise await undo_cards("Something went wrong recording the payment, so the fee is not marked paid.", 500)

    for part in claimed:
        # What Stripe's own later messages (its fee, a dispute) look for. The payment
        # already stands, so a failure here is logged, not raised.
        try:
            await db.payments.insert_one({
                "id": str(uuid.uuid4()), "client_id": who["client_id"], "invoice_id": None,
                "amount": part["amount"], "method": READER, "status": "completed", "date": today, "created_at": now,
                "processor": "stripe_terminal", "processor_payment_id": part["provider_ref"],
                "source": {"kind": PAYMENT_KIND, "stripe_payment_intent_id": part["provider_ref"], "photo_session_key": key},
                "notes": f"Photography session fee · {_dogs(bookings)} · {_when(lead)}", "created_by": user.get("id"),
            })
        except Exception as exc:
            _log.warning("photography session %s: no payment record for card charge %s: %s", key, part["provider_ref"], exc)

    change = next((p.get("change_given") for p in parts if p["method"] == "cash"), None)
    drawer_token = print_token = None
    try:   # the desk's hardware, where a register computer is set up; never undoes the payment
        if change is not None:
            drawer_token = await g["_issue_pos_token"](action="open_drawer", workstation_id=workstation_id)
        if (await g["get_receipt_settings"]()).get("auto_print_receipts"):
            print_token = await g["_issue_pos_token"](action="print_receipt", workstation_id=workstation_id, ledger_id=receipt_id)
    except Exception as exc:
        _log.warning("photography session %s: hardware tokens not issued: %s", key, exc)
    try:   # the receipt by email, when Settings -> Receipts says to send them; at most once
        await g["_maybe_auto_email_receipt"]("tab_payment", receipt_id, who["client_id"])
    except Exception as exc:
        _log.warning("photography session %s: receipt email not sent: %s", key, exc)
    await confirm(g, await sessions.session_bookings(g, lead["id"]), was_held=was_held)
    return {"fee": await _fee_row(g, key), "amount": price, "change": change, "open_drawer_token": drawer_token,
            "print_receipt_token": print_token, "receipt_id": receipt_id}


# ───────────────────────────────────────────── the desk receipt

async def _paid_at_desk(g: dict, receipt_id: str) -> Optional[dict]:
    db = g["db"]
    if not receipt_id:
        return None
    return await db.photo_sessions.find_one({"fee.paid_in_person.receipt_id": receipt_id}, {"_id": 0, "session_key": 1, "fee": 1})


async def receipt_owner(g: dict, receipt_id: str) -> Optional[dict]:
    """{"client_id"} for a desk payment's receipt; None when `receipt_id` isn't one."""
    row = await _paid_at_desk(g, receipt_id)
    if not row:
        return None
    bookings = (await sessions.bookings_by_key(g, [row["session_key"]])).get(row["session_key"]) or []
    return {"client_id": payer_of(bookings)["client_id"]} if bookings else None


async def receipt_payload(g: dict, receipt_id: str) -> Optional[dict]:
    """The receipt for a session fee paid at the desk, in the shape of an
    account payment's, so the receipt screens and the front-desk printer show
    it without being taught anything new. None when it isn't one."""
    row = await _paid_at_desk(g, receipt_id)
    if not row:
        return None
    fee = row.get("fee") or {}
    bookings = (await sessions.bookings_by_key(g, [row["session_key"]])).get(row["session_key"]) or []
    lead = sessions.lead_of(bookings) if bookings else {}
    stamp = fee.get("paid_in_person") or {}
    parts = desk.parts_of(stamp)
    amount = round(float(stamp.get("amount") or 0), 2)
    cash = next((p for p in parts if p.get("method") == "cash"), {})
    how = (desk.RECEIPT_WORDS.get(parts[0]["method"], "Other") if len(parts) == 1 else
           " + ".join(f"{desk.RECEIPT_WORDS.get(p['method'], 'Other')} {_usd(p['amount'])}" for p in parts))
    lines = [{"description": f"Photography session fee - {_dogs(bookings) if bookings else 'session'} - {_when(lead)}",
              "qty": 1, "amount": amount}]
    back = _back_so_far(fee)
    if back > 0.005:
        lines.append({"description": "Refunded", "qty": 1, "amount": -back})
    rs = await g["get_receipt_settings"]()
    payload = {
        "kind": "tab_payment", "receipt_number": receipt_id[:8].upper(), "date_time": stamp.get("at"),
        "client_name": payer_of(bookings)["client_name"] if bookings else "", "staff_name": stamp.get("by_name") or "",
        "line_items": lines, "payment_amount": amount, "payment_method": how,
        "tendered_amount": cash.get("tendered_amount"), "change_given": cash.get("change_given"),
        "remaining_prepaid_visits": None,
        "public_price_note": "The session fee does not include digital images or prints.",
    }
    return g["_apply_receipt_settings_visibility"](g["_apply_receipt_settings_branding"](payload, rs), rs)


# ───────────────────────────────────────────── giving it back

def _back_so_far(fee: dict) -> float:
    return round(sum(float(p.get("amount") or 0) for p in fee.get("refund_parts") or []), 2)


def _due_back(fee: dict, paid: Any) -> float:
    """What goes back to the client of `paid`: all of it, less what a late cancellation keeps."""
    return round(max(0.0, float(paid or 0) - kept_of(fee)), 2)


async def keep_late_share(g: dict, bookings: List[dict], fee: dict, found: dict, user: Optional[dict]) -> dict:
    """The session was cancelled late and part of its paid fee is kept
    (`found` is change_rules.cancel_terms, worked out before the cancel).
    Written on the fee once, BEFORE any money moves, so every way the money
    goes back reads the same amount. Returns the fee as it now stands."""
    db, now = g["db"], g["now_iso"]()
    key = sessions.key_of(bookings[0])
    paid = change_rules.paid_of(fee)
    kept = round(min(paid, float(found.get("kept") or 0)), 2)
    if kept <= 0.005 or fee.get("late_cancel") or fee.get("refund") or fee.get("refund_parts"):
        return fee
    record = {"kept": kept, "refund": round(paid - kept, 2), "paid": paid, "refund_pct": found.get("refund_pct"),
              "notice_hours": found.get("notice_hours"), "at": now, "by": (user or {}).get("id"), "by_name": _who(user),
              "by_client": (user or {}).get("role") == "client"}
    await db.photo_sessions.update_one(
        {"session_key": key, "fee.paid": True, "fee.late_cancel": {"$exists": False}, "fee.refunded": {"$exists": False}},
        {"$set": {"fee.late_cancel": record, "updated_at": now},
         "$push": {"timeline": {"$each": [sessions._event(g, user, "fee_kept_late", {
             "kept": kept, "refund": record["refund"], "notice_hours": record["notice_hours"]})],
             "$slice": -sessions.TIMELINE_KEEP}}})
    return await _fee_row(g, key)


async def _record_part_back(g: dict, bookings: List[dict], *, key: str, part_key: str, amount: float, method: str,
                            user: Optional[dict], note: str, stripe_refund_id: Optional[str] = None) -> bool:
    """One amount has gone back to the client: note it on the fee and write
    its reversal, once per `part_key`. False when it was already recorded."""
    db = g["db"]
    today, now = g["business_today"]().isoformat(), g["now_iso"]()
    who, lead, payer = _who(user), sessions.lead_of(bookings), payer_of(bookings)
    part = {"key": part_key, "amount": amount, "method": method, "at": now, "by": (user or {}).get("id"), "by_name": who,
            **({"stripe_refund_id": stripe_refund_id} if stripe_refund_id else {})}
    res = await db.photo_sessions.update_one(
        {"session_key": key, "fee.refunded": {"$exists": False}, "fee.refund_parts.key": {"$ne": part_key}},
        {"$push": {"fee.refund_parts": part}})
    if res.matched_count != 1:
        return False
    try:
        await db.retail_sales.insert_one({
            "id": str(uuid.uuid4()), "date": today,
            "description": f"Photography session fee refund · {_dogs(bookings)} · {_when(lead)}",
            "amount": -amount, "tax_amount": 0.0, "category": "Refund", "notes": note,
            "payment_method": method, "client_id": payer["client_id"], "client_name": payer["client_name"],
            "source_kind": "refund", "photo_session_key": key, "photo_booking_id": lead.get("id"),
            "photo_income_ref": f"{refund_ref(key)}:{part_key}",
            **({"processor": "stripe_terminal", "processor_refund_id": stripe_refund_id} if stripe_refund_id else {}),
            "created_at": now, "created_by": (user or {}).get("id"), "logged_by": who or "staff",
        })
    except Exception as exc:
        await db.photo_sessions.update_one({"session_key": key}, {"$pull": {"fee.refund_parts": {"key": part_key}}})
        _log.error("photography session %s: money given back not recorded: %s", key, exc)
        raise HTTPException(status_code=503, detail="That couldn't be recorded. Please try again.")
    return True


async def _settle_refund(g: dict, key: str) -> dict:
    """Where the money stands after some of it has gone back: all of it
    ("sent"), or what a person still has to hand over ("manual")."""
    db = g["db"]
    fee = await _fee_row(g, key)
    stamp = fee.get("paid_in_person") or {}
    # What is due back: everything paid, less what a late cancellation keeps.
    paid, back = _due_back(fee, stamp.get("amount")), _back_so_far(fee)
    facts = {"in_person": True, "method": stamp.get("method")}
    if fee.get("refunded") or back >= paid - 0.005:
        if not fee.get("refunded"):
            await db.photo_sessions.update_one(
                {"session_key": key, "fee.refunded": {"$exists": False}},
                {"$set": {"fee.refunded": refund_ref(key),
                          "fee.refund": {"state": "sent", "amount": paid, "at": g["now_iso"](), **facts}}})
        return {"state": "sent", "amount": paid, **facts}
    owed = round(paid - back, 2)
    await db.photo_sessions.update_one(
        {"session_key": key, "fee.refunded": {"$exists": False}},
        {"$set": {"fee.refund": {"state": "manual", "amount": owed, "at": g["now_iso"](), **facts}}})
    return {"state": "manual", "amount": owed, **facts}


async def _desk_money_back(g: dict, bookings: List[dict], fee: dict, user: Optional[dict]) -> dict:
    """A session paid at the desk was cancelled. Any part paid on the card
    reader is refunded to that card here. The rest the app can't hand back,
    so it notes that a person must. Never raises: the cancel must stand."""
    db = g["db"]
    key = sessions.key_of(bookings[0])
    stamp = fee.get("paid_in_person") or {}
    done = {p.get("key") for p in fee.get("refund_parts") or []}
    due, back = _due_back(fee, stamp.get("amount")), _back_so_far(fee)
    for part in desk.parts_of(stamp):
        ref = part.get("provider_ref")
        if part.get("method") != READER or not ref or f"reader:{ref}" in done or fee.get("refunded"):
            continue
        try:
            # Never more than is still due back (a late cancellation keeps part of it).
            amount = round(min(float(part.get("amount") or 0), due - back), 2)
            if amount <= 0.005:
                continue
            refund_id = await desk._send_reader_charge_back(g, ref, amount, key=f"photo-refund-{key}-{ref}")
            if not refund_id:
                continue   # stays owed: it becomes money a person gives back
            back = round(back + amount, 2)
            if await _record_part_back(g, bookings, key=key, part_key=f"reader:{ref}", amount=amount, method=READER, user=user,
                                       note="Refunded to the card it was paid with", stripe_refund_id=refund_id):
                await db.payments.update_one(
                    {"source.kind": PAYMENT_KIND, "source.stripe_payment_intent_id": ref},
                    {"$set": {"refunded_amount": amount, "updated_at": g["now_iso"]()}})
        except Exception as exc:   # not automatic this time; nothing is lost
            _log.error("photography session %s: card-reader refund not completed: %s", key, exc)
    try:
        return await _settle_refund(g, key)
    except Exception as exc:
        _log.error("photography session %s: refund state not saved: %s", key, exc)
        return {"state": "manual", "amount": _due_back(fee, stamp.get("amount")), "in_person": True, "method": stamp.get("method")}


async def money_back(g: dict, bookings: List[dict], fee: dict, user: Optional[dict], why: str = "") -> dict:
    """A paid session was cancelled: get the money back to the client, less
    what a late cancellation keeps (`fee.late_cancel`, keep_late_share).
    Returns {"state": sent|pending|manual|kept|none, "amount", "kept"} for the screen."""
    db = g["db"]
    if not fee.get("paid"):
        return {"state": "none"}
    if fee.get("paid_how") == "credit" and change_rules.paid_of(fee) <= 0.005:
        return {"state": "none"}   # a photo session credit paid all of it: no money was taken, so none goes back
    kept = kept_of(fee)
    if kept > 0.005 and _due_back(fee, fee.get("paid_amount")) <= 0.005 and not fee.get("refunded"):
        # All of it is kept: no money moves, and nothing is owed back.
        try:
            await db.photo_sessions.update_one(
                {"session_key": sessions.key_of(bookings[0]), "fee.refunded": {"$exists": False}},
                {"$set": {"fee.refund": {"state": "kept", "amount": 0.0, "at": g["now_iso"]()}}})
        except Exception as exc:
            _log.error("photography session %s: kept fee not noted: %s", sessions.key_of(bookings[0]), exc)
        return {"state": "kept", "amount": 0.0, "kept": kept}
    if fee.get("paid_in_person"):
        out = await _desk_money_back(g, bookings, fee, user)
    else:
        from domains.photography import fee_online   # late: it imports this module
        out = await fee_online.refund_cancelled(g, bookings, fee, user, why=why)
    return {**out, "kept": kept} if kept > 0.005 else out


async def client_cancels_by_rule(g: dict, booking: Optional[dict]) -> bool:
    """Whether a client's cancel of this booking follows its session's own
    late-cancellation rule instead of the app's usual online cutoff. True for
    a session booked under such a rule: the client may then cancel it online
    right up to its start (the rule says what comes back), and is refused
    here once its time has come. False: the usual cutoff applies."""
    if not is_fee_session(booking):
        return False
    fee = await _fee_row(g, sessions.key_of(booking))
    if change_rules.terms(fee)["late_refund_pct"] >= 100:
        return False
    tz = g["BUSINESS_TZ"]
    start = change_rules.start_of([booking], tz)
    if start is not None and start <= datetime.now(tz):
        raise BookingBlocked(400, "This session's time has already come, so it can't be cancelled here. "
                                  "Please message us and we'll take care of it.",
                             code="photo_session_started", action="contact_us")
    return True


async def before_cancel(g: dict, booking_id: str, user: Optional[dict], agreed: bool) -> Optional[dict]:
    """Read just before a booking is cancelled. Returns the late-cancellation
    terms to apply once it is (pass them to `after_closed`), or None when
    everything paid goes back.

    Only the cancel that ends the session counts: taking one dog out of a
    two-dog session moves no money. A client's late cancel always follows the
    terms, and is refused until they have been shown the amounts and agreed
    (`agreed`). For staff `agreed` is their choice: keep the late share, or
    (without it) refund in full."""
    db = g["db"]
    row = await db.bookings.find_one({"id": booking_id}, {"_id": 0})
    if not is_fee_session(row):
        return None
    bookings = await sessions.session_bookings(g, booking_id)
    if [b["id"] for b in sessions.live_of(bookings)] != [booking_id]:
        return None
    fee = await _fee_row(g, sessions.key_of(bookings[0]))
    found = change_rules.cancel_terms(bookings, fee, now=datetime.now(g["BUSINESS_TZ"]), tz=g["BUSINESS_TZ"])
    if not found["late"]:
        return None
    if (user or {}).get("role") != "client":
        return found if agreed else None
    if found["kept"] > 0.005 and not agreed:
        raise BookingBlocked(
            409, f"{change_rules.late_words(found)} To go ahead, open Photography and cancel it from My Sessions.",
            code="photo_late_cancel", action="open_photography", refund=found["refund"], kept=found["kept"])
    return found


async def after_closed(g: dict, booking_id: str, user: Optional[dict], late: Optional[dict] = None) -> Optional[dict]:
    """Called after a booking is cancelled or declined. When that was the
    session's last live booking and its fee was paid, the money goes back.
    `late` (change_rules.cancel_terms, read before the cancel) keeps the share
    a late cancellation keeps; without it everything goes back.
    None when there is nothing to say (no fee, or the session goes on).
    Never raises: the cancel has already happened and must stand."""
    try:
        bookings = await sessions.session_bookings(g, booking_id)
        if not any(is_fee_session(b) for b in bookings) or sessions.live_of(bookings):
            return None
        key = sessions.key_of(bookings[0])
        fee = await _fee_row(g, key)
        # A photo session credit used on it always goes back whole, late or not, paid up or not.
        from domains.photography import session_credit   # late: it imports this module
        credit_back = await session_credit.give_back(g, key, fee, user, "The session was cancelled")
        credit_note = {"credits_returned": 1} if credit_back else {}
        if not fee.get("paid") or (credit_back and change_rules.paid_of(fee) <= 0.005):
            # No money was paid (unpaid, or the credit paid all of it): nothing else to give back.
            return {"state": "credit", "amount": 0.0, **credit_note} if credit_back else None
        if late and late.get("late"):
            fee = await keep_late_share(g, bookings, fee, late, user)
        return {**(await money_back(g, bookings, fee, user)), **credit_note}
    except Exception as exc:
        _log.error("photography session of booking %s: refund after cancel not completed: %s", booking_id, exc)
        return {"state": "manual"}


async def give_back(g: dict, booking_id: str, user: dict, *, method: str, workstation_id: Optional[str] = None) -> dict:
    """"Money given back": staff have handed back what the app could not send
    back itself, for a cancelled session. Records the reversal, once."""
    db = g["db"]
    bookings = await sessions.session_bookings(g, booking_id)
    key = sessions.key_of(bookings[0])
    fee = await _fee_row(g, key)
    stamp = fee.get("paid_in_person") or {}
    if not stamp:
        raise HTTPException(status_code=409, detail="This session's fee wasn't paid in person. An online payment is refunded to the card.")
    if fee.get("refunded"):
        return {"fee": fee, "amount": 0.0, "open_drawer_token": None}
    if sessions.live_of(bookings):
        raise HTTPException(status_code=409, detail="Cancel the session first; then record the money given back.")
    if (fee.get("refund") or {}).get("state") != "manual":
        raise HTTPException(status_code=409, detail="No money is owed back for this session.")
    if method not in desk.GIVE_BACK_METHODS:
        raise HTTPException(status_code=400, detail="Please choose how you gave the money back.")
    owed = round(_due_back(fee, stamp.get("amount")) - _back_so_far(fee), 2)
    today = g["business_today"]().isoformat()
    await g["_require_register_day_open"](today)
    if method == "cash" and not await db.cash_drawer_sessions.find_one({"date": today}, {"_id": 1}):
        raise HTTPException(status_code=400, detail="Open the register before giving cash back.")
    if not await _record_part_back(g, bookings, key=key, part_key="desk", amount=owed, method=method, user=user,
                                   note=f"Given back by {desk.LABELS[method]}"):
        raise HTTPException(status_code=409, detail="This session just changed. Refresh and check whether it was already recorded.")
    await _settle_refund(g, key)
    token = None
    if method == "cash":
        try:
            token = await g["_issue_pos_token"](action="open_drawer", workstation_id=workstation_id)
        except Exception as exc:
            _log.warning("photography session %s: drawer token not issued: %s", key, exc)
    return {"fee": await _fee_row(g, key), "amount": owed, "open_drawer_token": token}
