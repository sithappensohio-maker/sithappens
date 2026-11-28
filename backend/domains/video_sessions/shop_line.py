"""A video session, paid for online — as a Shop basket line.

A client books a Video Help Session and pays for it in one go. There is no
second payment path: the payment rides the Shop's one checkout as a line
`kind`, the way a gift card or a booking's add-ons do
(domains/shop/booking_addons.py), so it has the same idempotency claim, the
same Stripe page, the same refund screen.

Rules:

  * the price is never taken from the screen. The line names the booking;
    the amount is the price saved on THAT booking when it was made;
  * the booking must be the buyer's own, still booked, and not yet settled;
  * never discounted, never taxed (the Shop does both to `product` lines
    only; a session is a service);
  * income is counted once, the day the card payment arrives (the order's
    own income row). The booking itself never carries money, so "Session
    done" has nothing to add;
  * starting the card page stretches the booking's hold to outlast that
    page, so the time is not given away while the client is typing a card;
  * if the payment lands on a booking that is gone, cancelled, already paid
    another way, or whose time was taken after its hold ran out, nothing is
    changed and the order goes to "needs attention" for a person to refund;
  * an automatic refund is allowed until the session is done. Refunding
    cancels the session and frees its time;
  * cancelling a paid session sends the money back to the card by itself
    (`refund_cancelled`), through the Shop's one refund path. Only when that
    can't be done (card payments switched off, Stripe unreachable) is the
    order put in front of a person to refund, as it always used to be.

Every write is safe to repeat: the Shop re-drives fulfilment on a replayed
webhook and from "Retry Fulfillment".
"""
from __future__ import annotations

from typing import List, Optional

from fastapi import HTTPException

from domains.bookings import time_pool
from domains.bookings.blocks import pretty_date, pretty_time
from domains.video_sessions import sessions

KIND = "video_session"
PREFIX = "vs:"

_g: Optional[dict] = None  # server module globals, resolved live


def configure(*, server_globals: dict) -> None:
    global _g
    _g = server_globals


def ref_id_for(booking_id: str) -> str:
    return f"{PREFIX}{booking_id}"


def booking_id_for(ref_id: str) -> str:
    ref = str(ref_id or "")
    return ref[len(PREFIX):] if ref.startswith(PREFIX) else ""


def _paid_ref(order_id: str, item_id: str) -> str:
    return f"shop_order:{order_id}:item:{item_id}"


def _when(booking: dict) -> str:
    return f"{pretty_date(booking.get('date'))} at {pretty_time(booking.get('time') or '')}"


async def price_line(client_id: Optional[str], ref_id: str, quantity: int) -> dict:
    """What the line costs: the price saved on the booking it names.
    Returns {unit_price, name, booking_id}. Also stretches the booking's hold
    past the card page's own expiry."""
    db = _g["db"]
    if not client_id:
        raise HTTPException(status_code=403, detail="Please sign in to pay for a video session.")
    if int(quantity) != 1:
        raise HTTPException(status_code=422, detail="A video session is paid for once.")
    booking_id = booking_id_for(ref_id)
    booking = await db.bookings.find_one({"id": booking_id, sessions.FLAG: True}, {"_id": 0}) if booking_id else None
    if not booking or booking.get("client_id") != client_id:
        raise HTTPException(status_code=404, detail="That video session wasn't found on your account. Please pick a time again.")
    if booking.get("status") != "approved":
        raise HTTPException(status_code=409, detail="That video session is no longer booked. Please pick a time again.")
    if sessions.confirmed(booking):
        raise HTTPException(status_code=409, detail="That video session is already paid for.")
    if time_pool.video_hold_lapsed(booking):
        raise HTTPException(status_code=409, detail="That time was held for a few minutes and the hold has run out. Please pick a time again.")
    amount = round(float((booking.get("video") or {}).get("price") or 0), 2)
    if amount <= 0.005:
        raise HTTPException(status_code=409, detail="There is nothing to pay for that video session.")
    hold = sessions.utc_in(int(_g["STRIPE_CHECKOUT_EXPIRES_SECONDS"]) + sessions.HOLD_PAST_CARD_PAGE_SECONDS)
    await db.bookings.update_one(   # only ever later, and only while still unpaid
        {"id": booking_id, "status": "approved", **sessions.UNPAID, "video.hold_until": {"$lt": hold}},
        {"$set": {"video.hold_until": hold}})
    name = f"{booking.get('service_name') or sessions.NAME} for {booking.get('dog_name') or 'your dog'}: {_when(booking)}"
    return {"unit_price": amount, "name": name[:140], "booking_id": booking_id}


async def _time_still_free(booking: dict) -> bool:
    settings = await _g["get_settings"]()
    start = time_pool._hhmm(booking.get("time"))
    minutes = int(booking.get("duration_minutes") or sessions.MINUTES)
    if start is None:
        return False
    taken = await time_pool.appointments(_g["db"], booking["date"], settings=settings,
                                         default_minutes=_g["_get_default_duration"], exclude_id=booking["id"])
    return not any(_g["_slot_overlaps"](start, minutes, b["start"], b["minutes"]) for b in taken)


async def fulfill_line(order: dict, line: dict) -> None:
    """The card payment landed: mark the session paid and send the
    confirmation. Raises (→ the order needs attention) when the booking can
    no longer take it, because then the money needs a person."""
    db = _g["db"]
    booking_id = line.get("video_booking_id") or booking_id_for(line.get("ref_id"))
    ref = _paid_ref(order["id"], line["item_id"])
    booking = await db.bookings.find_one({"id": booking_id, sessions.FLAG: True}, {"_id": 0}) if booking_id else None
    paid_amount = round(float(line.get("line_total") if line.get("line_total") is not None else line.get("unit_price") or 0), 2)

    def stuck(why: str) -> HTTPException:
        return HTTPException(status_code=409, detail=f"A video session was paid for online (${paid_amount:.2f}) but {why}. "
                                                     "Refund this line, or book the client a new time.")

    if not booking:
        raise stuck("its booking is gone (the hold on its time ran out before the payment arrived)")
    v = booking.get("video") or {}
    if v.get("paid_ref") == ref:
        return   # a replay: already done
    when = f"{booking.get('dog_name') or 'the dog'}'s session on {_when(booking)}"
    if booking.get("status") != "approved":
        raise stuck(f"{when} was cancelled or finished meanwhile")
    if v.get("paid") or v.get("free"):
        raise stuck(f"{when} was already settled another way")
    lapsed = time_pool.video_hold_lapsed(booking)
    async with time_pool.lease(booking["date"], _g["_acquire_capacity_locks"], _g["_release_capacity_locks"]):
        if lapsed and not await _time_still_free(booking):
            raise stuck(f"{when} lost its time: the hold ran out and someone else booked it")
        res = await db.bookings.update_one(
            {"id": booking_id, sessions.FLAG: True, "status": "approved", **sessions.UNPAID},
            {"$set": {"video.paid": True, "video.paid_ref": ref, "video.paid_order_id": order["id"],
                      "video.paid_item_id": line["item_id"], "video.paid_amount": paid_amount,
                      "video.paid_at": _g["now_iso"]()},
             "$unset": {"video.hold_until": ""}})
    if res.matched_count != 1:
        again = await db.bookings.find_one({"id": booking_id}, {"_id": 0, "video": 1})
        if ((again or {}).get("video") or {}).get("paid_ref") == ref:
            return
        raise stuck(f"{when} changed while the payment was being recorded")
    await sessions.send_confirmation(_g, {**booking, "video": {**v, "paid": True}})


async def _bookings_paid_by(order_id: str) -> List[dict]:
    return await _g["db"].bookings.find({sessions.FLAG: True, "video.paid_order_id": order_id}, {"_id": 0}).to_list(None)


async def assert_refundable(order: dict, line: dict) -> None:
    """Before an in-app Shop refund: the session must not have happened."""
    for booking in await _bookings_paid_by(order["id"]):
        if booking.get("status") == "completed":
            raise HTTPException(
                status_code=409,
                detail=(f"{booking.get('dog_name') or 'This dog'}'s video session on {_when(booking)} is already done, "
                        "so it can't be refunded automatically."))


async def revoke_line(order: dict, line: dict, attempt_id: str) -> None:
    """After Stripe confirms the refund: the session is no longer paid for,
    so it is cancelled and its time freed. Marks the line refunded so a
    Retry Fulfillment never marks it paid again."""
    db = _g["db"]
    for booking in await _bookings_paid_by(order["id"]):
        if booking.get("status") == "approved":
            await db.bookings.update_one(
                {"id": booking["id"], "status": "approved"},
                {"$set": {"status": "cancelled", "cancelled_at": _g["now_iso"](), "video.refunded": attempt_id,
                          "video.cancelled_by_role": "refund"}})
        else:
            await db.bookings.update_one({"id": booking["id"]}, {"$set": {"video.refunded": attempt_id}})
    await db.shop_orders.update_one(
        {"id": order["id"], "lines.item_id": line.get("item_id")},
        {"$set": {"lines.$.fulfillment_status": "refunded"}})


REFUND_REASON = "Video session cancelled"   # fixed wording: the Shop's refund compares it on a retry


async def refund_cancelled(g: dict, booking: dict, user: dict, why: str = "") -> dict:
    """A session paid for online was cancelled: send the money back to the
    card it came from. Returns what happened, for the screen to say:

      {"state": "sent",    "amount": 50.0}   Stripe has refunded it
      {"state": "pending", "amount": 50.0}   Stripe accepted it and will finish shortly
      {"state": "manual",  "amount": 50.0}   it couldn't be done here; the order is
                                             flagged for a person (the old behaviour)
      {"state": "none"}                      nothing was paid online

    The refund itself is the Shop's own (`create_shop_stripe_refund`): same
    cap, same income reversal, same "once only" key. It can only ever return
    what this session's line cost, to the card that paid. Never raises: the
    cancel has already happened and must stand."""
    v = booking.get("video") or {}
    order_id, item_id = v.get("paid_order_id"), v.get("paid_item_id")
    if not order_id:
        return {"state": "none"}
    amount = round(float(v.get("paid_amount") or 0), 2)
    db = g["db"]
    try:
        if v.get("refunded"):
            return {"state": "sent", "amount": amount}
        if not item_id:
            raise RuntimeError("the order line that paid for it is not recorded")
        # A refund try that failed is replayed, not retried, under the same
        # key — so each new try after a failure gets the next key.
        tried = await db.stripe_refund_attempts.count_documents(
            {"shop_order_id": order_id, "status": "failed", "idempotency_key": {"$regex": f"^video_refund:{booking['id']}:"}})
        body = g["ShopStripeRefundIn"](
            lines=[g["ShopRefundLineIn"](item_id=item_id, quantity=1)], reason=REFUND_REASON, restock_products=False,
            idempotency_key=f"video_refund:{booking['id']}:{tried}")
        out = await g["create_shop_stripe_refund"](order_id, body, user)
        attempt = out.get("refund_attempt") or {}
        fresh = await db.stripe_refund_attempts.find_one({"id": attempt.get("id")}, {"_id": 0, "status": 1}) or attempt
        if fresh.get("status") == "failed":
            raise RuntimeError("Stripe did not accept the refund")
        state = "sent" if fresh.get("status") == "succeeded" else "pending"
        await db.bookings.update_one({"id": booking["id"]}, {"$set": {
            "video.refund": {"state": state, "amount": amount, "attempt_id": attempt.get("id"), "at": g["now_iso"]()}}})
        return {"state": state, "amount": amount}
    except Exception as exc:
        detail = getattr(exc, "detail", None) or str(exc)
        g["logger"].warning("video session %s: automatic refund not done (%s); flagging order %s", booking.get("id"), detail, order_id)
        try:
            await db.bookings.update_one({"id": booking["id"]}, {"$set": {
                "video.refund": {"state": "manual", "amount": amount, "note": str(detail)[:300], "at": g["now_iso"]()}}})
        except Exception:
            pass
        await on_cancelled(g, booking, why=" ".join(x for x in (why, f"(It couldn't be refunded automatically: {detail})") if x))
        return {"state": "manual", "amount": amount}


async def on_cancelled(g: dict, booking: dict, why: str = "") -> None:
    """The fallback when a cancelled paid session could not be refunded
    automatically: the client is owed that money back, so put the order in
    front of a person. Never blocks the cancel."""
    v = booking.get("video") or {}
    order_id = v.get("paid_order_id")
    if not order_id:
        return
    try:
        db = g["db"]
        reason = (f"{booking.get('dog_name') or 'The dog'}'s video session on {_when(booking)} was cancelled, and "
                  f"${float(v.get('paid_amount') or 0):.2f} was paid for it online. Refund the video session on this order."
                  + (f" {why}" if why else ""))
        res = await db.shop_orders.update_one(
            {"id": order_id, "lines.kind": KIND},
            {"$set": {"fulfillment_status": "needs_attention", "lines.$.fulfillment_error": reason,
                      "updated_at": g["now_iso"]()}})
        if res.matched_count:
            order = await db.shop_orders.find_one({"id": order_id}, {"_id": 0})
            await g["email_service"].queue_admin_shop_order_needs_attention(order)
    except Exception as exc:   # the cancel stands; the flag is retried by nobody, so say so loudly
        g["logger"].warning("could not flag the paid video session order %s for refund: %s", order_id, exc)
