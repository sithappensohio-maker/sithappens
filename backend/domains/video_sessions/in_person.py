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
  * the money is income the day it is taken: a `retail_sales` row, written
    like the online payment's row (a payment toward a service, never taxed,
    never merchandise) and carrying the session it paid for, which is what
    files it under Finance → "Video Sessions" and into End of Day by how it
    was paid (cash counts toward the drawer);
  * the amount is never typed in: it is the price saved on the booking;
  * the booking still carries no money of its own (see sessions.py), so
    "Session done" adds nothing and it is counted once.

Unlike a tab payment it does NOT touch the client's account balance: this
is a sale paid on the spot, not money toward a tab.

More than one way of paying (a "split"). The price may be made up of up to
four parts — part cash, part card, say. The parts must add up to exactly
the price. Each part gets its own income row, so End of Day puts each part
under the way it was really paid; together they are the one payment.

The card reader ("stripe_terminal"). The screen charges the reader with the
Register's own routes (`/pos/terminal/charges`), so by the time `pay` runs
the card HAS been charged. So `pay` first proves each charge with Stripe and
claims it (the same check a dog's checkout uses,
`_verify_and_claim_booking_stripe_terminal_charge`: it succeeded, for this
amount, and has not been used for anything else), and from then on any
refusal sends the charge straight back to the card: a session can never be
left unpaid with the client's card charged. For the same reason a session
is BOOKED before the reader is charged (`hold`), never the other way round.
This is one extra caller of the reader, not a second way of charging it.
A reader part also gets a `payments` row, which is what Stripe's own later
messages (its fee, a dispute) look for to tie themselves to something here.

The receipt. A desk payment has a receipt like an account payment's (what
was paid, how, change given): `receipt_payload`. It is served through the
existing "tab_payment" receipt (view, email, the front-desk printer), keyed
by the payment's own `receipt_id`, so nothing about printing is new.

Giving the money back.
  * paid online → refunded to the card by itself (shop_line.refund_cancelled);
  * a part paid on the card reader → refunded to that card by itself, here;
  * any other part (cash, a check…) can't be sent back by the app, so the
    cancelled session is shown to staff as "money to give back"; when they
    have handed it back they press "Money given back", which records the
    reversal (income comes down that day, and cash comes out of the
    drawer's expected total).
Each amount that goes back is one entry in `video.refund_parts` and one
reversal row; the session is "refunded" once they add up to what was paid.
"""
from __future__ import annotations

import logging
import uuid
from typing import List, Optional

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
RECEIPT_WORDS = {"cash": "Cash", READER: "Card reader", "card": "Card", "check": "Check", "venmo": "Venmo",
                 "paypal": "PayPal", "other": "Other"}
MAX_PARTS = 4
PAYMENT_KIND = "video_session_payment"   # `source.kind` on a reader part's `payments` row


def _when(booking: dict) -> str:
    return f"{pretty_date(booking.get('date'))} at {pretty_time(booking.get('time') or '')}"


def _who(user: dict) -> str:
    return user.get("display_name") or user.get("name") or user.get("email") or ""


def _usd(amount: float) -> str:
    return f"${float(amount or 0):.2f}"


def income_ref(booking_id: str) -> str:
    return f"video_in_person:{booking_id}"


def refund_ref(booking_id: str) -> str:
    return f"video_in_person_refund:{booking_id}"


def parts_of(stamp: dict) -> List[dict]:
    """The parts a desk payment was made of. One paid a single way (and any
    saved before splits existed) is one part."""
    if stamp.get("tenders"):
        return list(stamp["tenders"])
    if not stamp:
        return []
    return [{k: stamp.get(k) for k in ("method", "amount", "tendered_amount", "change_given", "provider_ref") if stamp.get(k) is not None}]


# ───────────────────────────────────────────── taking it

async def _clean_parts(g: dict, tenders: List[dict], price: float) -> List[dict]:
    """Check the ways of paying against the price and the desk's cash rules.
    Returns the parts as they will be saved. Changes nothing."""
    if not tenders:
        raise HTTPException(status_code=400, detail="Please choose how they paid.")
    if len(tenders) > MAX_PARTS:
        raise HTTPException(status_code=400, detail=f"A payment can be split at most {MAX_PARTS} ways.")
    single = len(tenders) == 1
    parts, refs = [], set()
    for t in tenders:
        method = str(t.get("method") or "")
        if method not in METHODS:
            raise HTTPException(status_code=400, detail="Please choose how they paid.")
        raw = t.get("amount")
        amount = price if (single and raw is None) else round(float(raw or 0), 2)
        if amount <= 0.005:
            raise HTTPException(status_code=400, detail="Each way of paying needs an amount above zero.")
        part = {"method": method, "amount": amount}
        handed = t.get("tendered_amount")
        if method == "cash":
            if handed is None:
                if single:
                    raise HTTPException(status_code=400, detail="Please enter how much cash they handed over.")
                handed = amount   # in a split, the cash part is the cash kept
            if float(handed) < amount - 0.005:
                raise HTTPException(status_code=400, detail="The cash handed over can't be less than the amount due.")
            part.update(tendered_amount=round(float(handed), 2), change_given=round(float(handed) - amount, 2))
        elif handed is not None:
            raise HTTPException(status_code=400, detail="Cash handed over only applies to a cash payment.")
        if method == READER:
            ref = str(t.get("provider_ref") or "").strip()
            if ref in refs:
                raise HTTPException(status_code=400, detail="The same card charge was listed twice.")
            refs.add(ref)
            part["provider_ref"] = ref   # checked with Stripe when it is claimed
        parts.append(part)
    if sum(1 for p in parts if p["method"] == "cash") > 1:
        raise HTTPException(status_code=400, detail="Put all the cash in one part.")
    total = round(sum(p["amount"] for p in parts), 2)
    if abs(total - price) > 0.005:
        raise HTTPException(status_code=400, detail=f"The ways of paying add up to {_usd(total)}, but the session is {_usd(price)}.")
    return parts


async def _desk_open(g: dict, parts: List[dict]) -> None:
    today = g["business_today"]().isoformat()
    await g["_require_register_day_open"](today)
    if any(p["method"] == "cash" for p in parts) and not await g["db"].cash_drawer_sessions.find_one({"date": today}, {"_id": 1}):
        raise HTTPException(status_code=400, detail="Open the register before taking cash.")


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


async def pay(g: dict, booking_id: str, user: dict, *, tenders: Optional[List[dict]] = None, method: Optional[str] = None,
              tendered_amount: Optional[float] = None, provider_ref: Optional[str] = None,
              workstation_id: Optional[str] = None) -> dict:
    """Take the session's price in person and confirm it. Pass `tenders`
    (the parts of a split), or `method` (+ cash handed over / the reader's
    charge) for the whole price one way. Safe to press twice: only the first
    press takes anything. Returns
    {"booking", "amount", "change", "open_drawer_token", "print_receipt_token", "receipt_id"}."""
    db = g["db"]
    if not tenders:
        tenders = [{"method": method, "tendered_amount": tendered_amount, "provider_ref": provider_ref}]
    booking = await db.bookings.find_one({"id": booking_id, sessions.FLAG: True}, {"_id": 0})
    v = (booking or {}).get("video") or {}
    settled = (v.get("paid_in_person") or {}) if booking else {}
    asked_refs = {str(t.get("provider_ref") or "") for t in tenders if t.get("method") == READER}
    had_refs = {p.get("provider_ref") for p in parts_of(settled) if p.get("method") == READER}
    # The same press arriving twice changes nothing. With the reader that means the
    # SAME charge(s): a different charge against a session already paid is a second
    # card payment, which must go on to be refused and refunded below.
    if settled.get("ref") == income_ref(booking_id) and (not asked_refs or asked_refs == had_refs):
        return {"booking": booking, "amount": round(float(v.get("paid_amount") or 0), 2), "change": None,
                "open_drawer_token": None, "print_receipt_token": None, "receipt_id": settled.get("receipt_id")}
    price = round(float(v.get("price") or 0), 2) if booking else sessions.price_of(await sessions.service(g))
    parts = await _clean_parts(g, tenders, price)
    claimed: List[dict] = []   # reader parts proven with Stripe and claimed for this session

    async def undo_cards(detail: str, status: int) -> HTTPException:
        """Refused after a card was charged: the money goes straight back."""
        if not claimed:
            return HTTPException(status_code=status, detail=detail)
        failed = [p["provider_ref"] for p in claimed
                  if not await _send_reader_charge_back(g, p["provider_ref"], p["amount"], key=f"video-pay-undo-{p['provider_ref']}")]
        tail = ("The card charge has been refunded." if not failed else
                f"THE CARD WAS CHARGED and could not be refunded automatically: refund payment {', '.join(failed)} in Stripe.")
        return HTTPException(status_code=status, detail=f"{detail} {tail}")

    try:
        for part in parts:
            if part["method"] == READER:
                # The card has already been charged at the reader. Prove it with Stripe and
                # claim it for this session BEFORE anything below can refuse, so every
                # refusal knows there is a real charge to send back.
                await g["_verify_and_claim_booking_stripe_terminal_charge"](
                    booking_id=booking_id, provider_ref=part["provider_ref"], amount=part["amount"])
                claimed.append(part)
        if not booking:
            raise HTTPException(status_code=404, detail="That video session wasn't found (the hold on its time may have run out).")
        if booking.get("status") != "approved":
            raise HTTPException(status_code=409, detail="This video session is no longer booked, so there is nothing to pay for.")
        if sessions.confirmed(booking):
            raise HTTPException(status_code=409, detail="This video session is already paid for (or free).")
        if price <= 0.005:
            raise HTTPException(status_code=409, detail="There is nothing to pay for this video session.")
        await _desk_open(g, parts)

        now, today = g["now_iso"](), g["business_today"]().isoformat()
        receipt_id = str(uuid.uuid4())
        one = parts[0] if len(parts) == 1 else {}
        stamp = {"ref": income_ref(booking_id), "receipt_id": receipt_id, "amount": price, "at": now, "date": today,
                 "method": one.get("method") or "split", "tenders": parts,
                 "by": user.get("id"), "by_name": _who(user),
                 # A payment made one way keeps its details at the top too, as it always has.
                 **{k: one[k] for k in ("tendered_amount", "change_given", "provider_ref") if k in one}}
        # Whoever marks it paid is the one who writes the income: a second press,
        # or the client paying online at the same moment, finds it already settled.
        res = await db.bookings.update_one(
            {"id": booking_id, sessions.FLAG: True, "status": "approved", **sessions.UNPAID},
            {"$set": {"video.paid": True, "video.paid_at": now, "video.paid_amount": price, "video.paid_in_person": stamp},
             "$unset": {"video.hold_until": ""}})
        if res.matched_count != 1:
            raise HTTPException(status_code=409, detail="This video session just changed. Refresh and check whether it is already paid.")
        try:
            for n, part in enumerate(parts):
                how, reader = part["method"], part["method"] == READER
                await db.retail_sales.insert_one({
                    "id": str(uuid.uuid4()), "date": today,
                    "description": f"Video Help Session paid in person · {booking.get('dog_name') or 'dog'} · {_when(booking)}",
                    "amount": part["amount"], "pre_tax_amount": part["amount"], "tax_amount": 0.0, "tax_rate_pct": 0.0,
                    "category": "Video Help Session", "notes": f"Paid by {LABELS[how]}" + ("" if one else f" (part of {_usd(price)})"),
                    "payment_method": how, "client_id": booking.get("client_id"), "client_name": booking.get("client_name") or "",
                    "source_kind": "tab_payment", "video_booking_id": booking_id,
                    "video_income_ref": income_ref(booking_id) if one else f"{income_ref(booking_id)}:{n}",
                    "video_receipt_id": receipt_id,
                    **({"processor": "stripe_terminal", "processor_payment_id": part["provider_ref"]} if reader else {}),
                    "created_at": now, "created_by": user.get("id"), "logged_by": _who(user) or "staff",
                })
        except Exception as exc:
            # No income row means no record of the money: take the "paid" back so nothing is half done.
            # Through the deletion log, like every hard delete of a backed-up record: a backup taken in
            # the moment between a split's first row and this must not bring that row back as income.
            await deletion_log.delete_many(db, "retail_sales", {"video_booking_id": booking_id, "video_receipt_id": receipt_id})
            await db.bookings.update_one(
                {"id": booking_id, "video.paid_in_person.ref": income_ref(booking_id)},
                {"$set": {"video.paid": False}, "$unset": {"video.paid_at": "", "video.paid_amount": "", "video.paid_in_person": ""}})
            _log.error("video session %s: in-person payment not recorded: %s", booking_id, exc)
            raise HTTPException(status_code=503, detail="The payment couldn't be recorded, so the session is not marked paid. Please try again.")
    except HTTPException as exc:
        raise await undo_cards(str(exc.detail), exc.status_code)
    except Exception as exc:   # anything unforeseen, after a card was charged, still sends the card back
        _log.exception("video session %s: in-person payment failed: %s", booking_id, exc)
        raise await undo_cards("Something went wrong recording the payment, so the session is not marked paid.", 500)

    for part in claimed:
        # What Stripe's own later messages (its fee, a dispute) look for. The payment
        # already stands, so a failure here is logged, not raised.
        try:
            await db.payments.insert_one({
                "id": str(uuid.uuid4()), "client_id": booking.get("client_id"), "invoice_id": None,
                "amount": part["amount"], "method": READER, "status": "completed", "date": today, "created_at": now,
                "processor": "stripe_terminal", "processor_payment_id": part["provider_ref"],
                "source": {"kind": PAYMENT_KIND, "stripe_payment_intent_id": part["provider_ref"], "video_booking_id": booking_id},
                "notes": f"Video Help Session · {booking.get('dog_name') or 'dog'} · {_when(booking)}",
                "created_by": user.get("id"),
            })
        except Exception as exc:
            _log.warning("video session %s: no payment record for card charge %s (a dispute on it won't be linked): %s",
                         booking_id, part["provider_ref"], exc)

    change = next((p.get("change_given") for p in parts if p["method"] == "cash"), None)
    drawer_token = print_token = None
    try:   # the desk's hardware, where a register computer is set up; never undoes the payment
        if change is not None:
            drawer_token = await g["_issue_pos_token"](action="open_drawer", workstation_id=workstation_id)
        if (await g["get_receipt_settings"]()).get("auto_print_receipts"):
            print_token = await g["_issue_pos_token"](action="print_receipt", workstation_id=workstation_id, ledger_id=receipt_id)
    except Exception as exc:
        _log.warning("video session %s: hardware tokens not issued: %s", booking_id, exc)
    try:   # the receipt by email, when Settings → Receipts says to send them; at most once
        await g["_maybe_auto_email_receipt"]("tab_payment", receipt_id, booking.get("client_id"))
    except Exception as exc:
        _log.warning("video session %s: receipt email not sent: %s", booking_id, exc)
    after = await sessions.send_confirmation(g, await sessions.get(g, booking_id))
    return {"booking": after, "amount": price, "change": change, "open_drawer_token": drawer_token,
            "print_receipt_token": print_token, "receipt_id": receipt_id}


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
                           tenders: List[dict], workstation_id: Optional[str]) -> dict:
    """Staff book a paid session and take the money for it in one step. If
    the money can't be taken (the register is closed, say) no time is taken
    either."""
    if any(t.get("method") == READER for t in tenders):
        raise HTTPException(status_code=400, detail="For the card reader, book the session first (it holds the time), then "
                                                    "charge the reader for it with Take payment.")
    await _desk_open(g, await _clean_parts(g, tenders, sessions.price_of(await sessions.service(g))))
    booking = await hold(g, user, client_id=client_id, dog_id=dog_id, day=day, when=when, notes=notes)
    try:
        return await pay(g, booking["id"], user, tenders=tenders, workstation_id=workstation_id)
    except Exception:
        await deletion_log.delete_one(g["db"], "bookings", {"id": booking["id"], sessions.FLAG: True, **sessions.UNPAID})
        raise


# ───────────────────────────────────────────── the receipt

async def _paid_at_desk(g: dict, receipt_id: str) -> Optional[dict]:
    if not receipt_id:
        return None
    return await g["db"].bookings.find_one({sessions.FLAG: True, "video.paid_in_person.receipt_id": receipt_id}, {"_id": 0})


async def receipt_owner(g: dict, receipt_id: str) -> Optional[dict]:
    """{"client_id"} for a desk payment's receipt; None when `receipt_id`
    isn't one (the caller then says "not found")."""
    booking = await _paid_at_desk(g, receipt_id)
    return {"client_id": booking.get("client_id")} if booking else None


async def receipt_payload(g: dict, receipt_id: str) -> Optional[dict]:
    """The receipt for a video session paid at the desk, in the same shape
    as an account payment's (server `_build_tab_payment_receipt_payload`),
    so the receipt screens and the front-desk printer show it without being
    taught anything new. None when `receipt_id` isn't a desk payment."""
    booking = await _paid_at_desk(g, receipt_id)
    if not booking:
        return None
    v = booking.get("video") or {}
    stamp = v.get("paid_in_person") or {}
    parts = parts_of(stamp)
    amount = round(float(stamp.get("amount") or 0), 2)
    cash = next((p for p in parts if p.get("method") == "cash"), {})
    how = (RECEIPT_WORDS.get(parts[0]["method"], "Other") if len(parts) == 1 else
           " + ".join(f"{RECEIPT_WORDS.get(p['method'], 'Other')} {_usd(p['amount'])}" for p in parts))
    lines = [{"description": f"Video Help Session - {booking.get('dog_name') or 'dog'} - {_when(booking)}", "qty": 1, "amount": amount}]
    back = round(sum(float(p.get("amount") or 0) for p in v.get("refund_parts") or []), 2)
    if back > 0.005:
        lines.append({"description": "Refunded", "qty": 1, "amount": -back})
    rs = await g["get_receipt_settings"]()
    payload = {
        "kind": "tab_payment", "receipt_number": receipt_id[:8].upper(), "date_time": stamp.get("at"),
        "client_name": booking.get("client_name") or "", "staff_name": stamp.get("by_name") or "",
        "line_items": lines, "payment_amount": amount, "payment_method": how,
        "tendered_amount": cash.get("tendered_amount"), "change_given": cash.get("change_given"),
        "remaining_prepaid_visits": None, "public_price_note": None,
    }
    return g["_apply_receipt_settings_visibility"](g["_apply_receipt_settings_branding"](payload, rs), rs)


async def print_token(g: dict, booking_id: str, *, workstation_id: Optional[str] = None) -> dict:
    """A fresh "print this receipt" token for the front-desk printer (a reprint). Moves no money."""
    booking = await sessions.get(g, booking_id)
    receipt_id = ((booking.get("video") or {}).get("paid_in_person") or {}).get("receipt_id")
    if not receipt_id:
        raise HTTPException(status_code=404, detail="This session has no desk receipt (it wasn't paid for in person).")
    return {"print_receipt_token": await g["_issue_pos_token"](action="print_receipt", workstation_id=workstation_id, ledger_id=receipt_id),
            "receipt_id": receipt_id}


# ───────────────────────────────────────────── giving it back

def _back_so_far(v: dict) -> float:
    return round(sum(float(p.get("amount") or 0) for p in v.get("refund_parts") or []), 2)


async def _record_part_back(g: dict, booking: dict, *, key: str, amount: float, method: str, user: Optional[dict], note: str,
                            stripe_refund_id: Optional[str] = None) -> bool:
    """One amount has gone back to the client: note it on the session and
    write its reversal, once per `key`. False when it was already recorded."""
    db, booking_id = g["db"], booking["id"]
    today, now = g["business_today"]().isoformat(), g["now_iso"]()
    who = _who(user or {})
    part = {"key": key, "amount": amount, "method": method, "at": now, "by": (user or {}).get("id"), "by_name": who,
            **({"stripe_refund_id": stripe_refund_id} if stripe_refund_id else {})}
    res = await db.bookings.update_one(
        {"id": booking_id, sessions.FLAG: True, "status": "cancelled", "video.refunded": {"$exists": False},
         "video.refund_parts.key": {"$ne": key}},
        {"$push": {"video.refund_parts": part}})
    if res.matched_count != 1:
        return False
    try:
        await db.retail_sales.insert_one({
            "id": str(uuid.uuid4()), "date": today,
            "description": f"Video Help Session refund · {booking.get('dog_name') or 'dog'} · {_when(booking)}",
            "amount": -amount, "tax_amount": 0.0, "category": "Refund", "notes": note,
            "payment_method": method, "client_id": booking.get("client_id"), "client_name": booking.get("client_name") or "",
            "source_kind": "refund", "video_booking_id": booking_id, "video_income_ref": f"{refund_ref(booking_id)}:{key}",
            **({"processor": "stripe_terminal", "processor_refund_id": stripe_refund_id} if stripe_refund_id else {}),
            "created_at": now, "created_by": (user or {}).get("id"), "logged_by": who or "staff",
        })
    except Exception as exc:
        await db.bookings.update_one({"id": booking_id}, {"$pull": {"video.refund_parts": {"key": key}}})
        _log.error("video session %s: money given back not recorded: %s", booking_id, exc)
        raise HTTPException(status_code=503, detail="That couldn't be recorded. Please try again.")
    return True


async def _settle_refund(g: dict, booking_id: str) -> dict:
    """Where the money stands after some of it has gone back: all of it
    ("sent"), or what a person still has to hand over ("manual")."""
    db = g["db"]
    booking = await sessions.get(g, booking_id)
    v = booking.get("video") or {}
    stamp = v.get("paid_in_person") or {}
    paid, back = round(float(stamp.get("amount") or 0), 2), _back_so_far(v)
    facts = {"in_person": True, "method": stamp.get("method")}
    if v.get("refunded") or back >= paid - 0.005:
        if not v.get("refunded"):
            await db.bookings.update_one(
                {"id": booking_id, "video.refunded": {"$exists": False}},
                {"$set": {"video.refunded": refund_ref(booking_id),
                          "video.refund": {"state": "sent", "amount": paid, "at": g["now_iso"](), **facts}}})
        return {"state": "sent", "amount": paid, **facts}
    owed = round(paid - back, 2)
    await db.bookings.update_one(
        {"id": booking_id, "video.refunded": {"$exists": False}},
        {"$set": {"video.refund": {"state": "manual", "amount": owed, "at": g["now_iso"](), **facts}}})
    return {"state": "manual", "amount": owed, **facts}


async def on_cancelled(g: dict, booking: dict, user: Optional[dict] = None) -> dict:
    """A session paid in person was cancelled. Any part paid on the card
    reader is refunded to that card here. The rest the app can't hand back,
    so it notes that a person must. Returns what the screen says. Never
    raises: the cancel has already happened and must stand."""
    v = booking.get("video") or {}
    stamp = v.get("paid_in_person") or {}
    done = {p.get("key") for p in v.get("refund_parts") or []}
    for part in parts_of(stamp):
        ref = part.get("provider_ref")
        if part.get("method") != READER or not ref or f"reader:{ref}" in done or v.get("refunded"):
            continue
        try:
            amount = round(float(part.get("amount") or 0), 2)
            refund_id = await _send_reader_charge_back(g, ref, amount, key=f"video-refund-{booking['id']}-{ref}")
            if not refund_id:
                continue   # stays owed: it becomes money a person gives back
            if await _record_part_back(g, booking, key=f"reader:{ref}", amount=amount, method=READER, user=user,
                                       note="Refunded to the card it was paid with", stripe_refund_id=refund_id):
                await g["db"].payments.update_one(
                    {"source.kind": PAYMENT_KIND, "source.stripe_payment_intent_id": ref},
                    {"$set": {"refunded_amount": amount, "updated_at": g["now_iso"]()}})
        except Exception as exc:   # not automatic this time; nothing is lost
            _log.error("video session %s: card-reader refund not completed: %s", booking.get("id"), exc)
    try:
        return await _settle_refund(g, booking["id"])
    except Exception as exc:
        _log.error("video session %s: refund state not saved: %s", booking.get("id"), exc)
        return {"state": "manual", "amount": round(float(stamp.get("amount") or 0), 2), "in_person": True, "method": stamp.get("method")}


async def give_back(g: dict, booking_id: str, user: dict, *, method: str, workstation_id: Optional[str] = None) -> dict:
    """"Money given back": staff have handed back what the app could not
    send back itself, for a cancelled session. Records the reversal, once."""
    db = g["db"]
    booking = await sessions.get(g, booking_id)
    v = booking.get("video") or {}
    stamp = v.get("paid_in_person") or {}
    if not stamp:
        raise HTTPException(status_code=409, detail="This session wasn't paid for in person. An online payment is refunded to the card.")
    if v.get("refunded"):
        return {"booking": booking, "amount": 0.0, "open_drawer_token": None}
    if booking.get("status") != "cancelled":
        raise HTTPException(status_code=409, detail="Cancel the session first; then record the money given back.")
    if (v.get("refund") or {}).get("state") != "manual":
        # Forfeited (the payment is kept) or closed as missed: nothing is owed
        # back unless the owner chooses Refund, which is what sets this.
        raise HTTPException(status_code=409, detail="No money is owed back for this session. If you've decided to return it, use Refund first.")
    if method not in GIVE_BACK_METHODS:
        raise HTTPException(status_code=400, detail="Please choose how you gave the money back.")
    owed = round(float(stamp.get("amount") or 0) - _back_so_far(v), 2)
    today = g["business_today"]().isoformat()
    await g["_require_register_day_open"](today)
    if method == "cash" and not await db.cash_drawer_sessions.find_one({"date": today}, {"_id": 1}):
        raise HTTPException(status_code=400, detail="Open the register before giving cash back.")
    if not await _record_part_back(g, booking, key="desk", amount=owed, method=method, user=user, note=f"Given back by {LABELS[method]}"):
        raise HTTPException(status_code=409, detail="This video session just changed. Refresh and check whether it was already recorded.")
    await _settle_refund(g, booking_id)
    token = None
    if method == "cash":
        try:
            token = await g["_issue_pos_token"](action="open_drawer", workstation_id=workstation_id)
        except Exception as exc:
            _log.warning("video session %s: drawer token not issued: %s", booking_id, exc)
    return {"booking": await sessions.get(g, booking_id), "amount": owed, "open_drawer_token": token}
