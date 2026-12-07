"""A photography session fee, paid online: a Shop basket line.

The same shape as a Video Help Session's online payment
(video_sessions/shop_line.py): there is no second payment path. The fee rides
the Shop's one checkout as a line `kind`, so it has the same idempotency
claim, the same Stripe page and the same refund screen.

Rules:

  * the price is never taken from the screen. The line names the session;
    the amount is the fee saved on THAT session (fee.ensure);
  * the session must be the buyer's own, still booked, and not yet settled;
  * never discounted, never taxed (the Shop does both to `product` lines only);
  * income is counted once, the day the card payment arrives (the order's own
    income row, source_kind `photo_session_fee`); the bookings never carry money;
  * starting the card page stretches the hold to outlast that page;
  * if the payment lands on a session that is gone, cancelled, already settled
    another way, or whose time was taken after its hold ran out, nothing is
    changed and the order goes to "needs attention" for a person to refund;
  * an automatic refund is allowed until the photographs have been taken.
    Refunding cancels the session and frees its time;
  * cancelling a paid session sends the money back to the card by itself
    (`refund_cancelled`), through the Shop's one refund path.

Every write is safe to repeat: the Shop re-drives fulfilment on a replayed
webhook and from "Retry Fulfillment".
"""
from __future__ import annotations

from typing import List, Optional

from fastapi import HTTPException

from domains.bookings import time_pool
from domains.photography import fee as fees, sessions

KIND = "photo_session"
PREFIX = "ps:"
REFUND_REASON = "Photography session cancelled"   # fixed wording: the Shop's refund compares it on a retry

_g: Optional[dict] = None  # server module globals, resolved live


def configure(*, server_globals: dict) -> None:
    global _g
    _g = server_globals


def ref_id_for(key: str) -> str:
    return f"{PREFIX}{key}"


def key_for(ref_id: str) -> str:
    ref = str(ref_id or "")
    return ref[len(PREFIX):] if ref.startswith(PREFIX) else ""


def _paid_ref(order_id: str, item_id: str) -> str:
    return f"shop_order:{order_id}:item:{item_id}"


async def _session(key: str) -> List[dict]:
    return (await sessions.bookings_by_key(_g, [key])).get(key) or [] if key else []


async def price_line(client_id: Optional[str], ref_id: str, quantity: int) -> dict:
    """What the line costs: the fee saved on the session it names. Returns
    {unit_price, name, booking_id, session_key}. Also stretches the hold past
    the card page's own expiry."""
    db = _g["db"]
    if not client_id:
        raise HTTPException(status_code=403, detail="Please sign in to pay for a photography session.")
    if int(quantity) != 1:
        raise HTTPException(status_code=422, detail="A photography session is paid for once.")
    key = key_for(ref_id)
    bookings = await _session(key)
    if not bookings or client_id not in [b.get("client_id") for b in bookings] + [b.get("bill_to_client_id") for b in bookings]:
        raise HTTPException(status_code=404, detail="That photography session wasn't found on your account. Please book it again.")
    live = sessions.live_of(bookings)
    if not live or any(b.get("status") != "approved" for b in live):
        raise HTTPException(status_code=409, detail="That photography session is no longer booked. Please pick a time again.")
    fee = await fees.ensure(_g, bookings)
    if not fee:
        raise HTTPException(status_code=409, detail="That session has no session fee to pay online.")
    if fees.settled(fee):
        raise HTTPException(status_code=409, detail="That photography session is already paid for.")
    if any(fees.hold_lapsed(b) for b in live):
        raise HTTPException(status_code=409, detail="That time was held for a few minutes and the hold has run out. Please pick a time again.")
    amount = round(float(fee.get("price") or 0), 2)
    if amount <= 0.005:
        raise HTTPException(status_code=409, detail="There is nothing to pay for that photography session.")
    hold = fees.utc_in(int(_g["STRIPE_CHECKOUT_EXPIRES_SECONDS"]) + fees.HOLD_PAST_CARD_PAGE_SECONDS)
    await db.bookings.update_many(   # only ever later, and only on rows that are holding
        {"id": {"$in": [b["id"] for b in live]}, "status": "approved", fees.HOLD: {"$type": "string", "$lt": hold}},
        {"$set": {fees.HOLD: hold}})
    lead = sessions.lead_of(bookings)
    name = f"{lead.get('service_name') or 'Photography session'} for {fees._dogs(bookings)}: {fees._when(lead)}"
    return {"unit_price": amount, "name": name[:140], "booking_id": lead["id"], "session_key": key}


async def _time_still_free(bookings: List[dict]) -> bool:
    """Whether the session's time (with its setup and cleanup) is still free of other appointments."""
    lead = sessions.lead_of(bookings)
    settings = await _g["get_settings"]()
    start = time_pool._hhmm(lead.get("time"))
    minutes = int(lead.get("duration_minutes") or 0)
    if start is None or minutes <= 0:
        return False
    before, after = time_pool.buffer_minutes(lead.get("buffer_before_minutes")), time_pool.buffer_minutes(lead.get("buffer_after_minutes"))
    mine = {b["id"] for b in bookings}
    taken = [b for b in await time_pool.appointments(_g["db"], lead["date"], settings=settings,
                                                     default_minutes=_g["_get_default_duration"]) if b["id"] not in mine]
    return not any(_g["_slot_overlaps"](start - before, minutes + before + after, b["start"], b["minutes"]) for b in taken)


async def fulfill_line(order: dict, line: dict) -> None:
    """The card payment landed: settle the fee and confirm the session. Raises
    (-> the order needs attention) when the session can no longer take it,
    because then the money needs a person."""
    key = line.get("photo_session_key") or key_for(line.get("ref_id"))
    ref = _paid_ref(order["id"], line["item_id"])
    paid_amount = round(float(line.get("line_total") if line.get("line_total") is not None else line.get("unit_price") or 0), 2)

    def stuck(why: str) -> HTTPException:
        return HTTPException(status_code=409, detail=f"A photography session was paid for online (${paid_amount:.2f}) but {why}. "
                                                     "Refund this line, or book the client a new time.")

    bookings = await _session(key)
    if not bookings:
        raise stuck("its booking is gone (the hold on its time ran out before the payment arrived)")
    fee = await fees._fee_row(_g, key)
    if fee.get("paid_ref") == ref:
        return   # a replay: already done
    lead = sessions.lead_of(bookings)
    when = f"{fees._dogs(bookings)}'s session on {fees._when(lead)}"
    live = sessions.live_of(bookings)
    if not live or any(b.get("status") != "approved" for b in live):
        raise stuck(f"{when} was cancelled or finished meanwhile")
    if fees.settled(fee):
        raise stuck(f"{when} was already settled another way")
    fee = await fees.ensure(_g, bookings)
    lapsed = any(fees.hold_lapsed(b) for b in live)
    was_held = any(b.get(fees.HOLD) for b in live)
    async with time_pool.lease(lead["date"], _g["_acquire_capacity_locks"], _g["_release_capacity_locks"]):
        if lapsed and not await _time_still_free(bookings):
            raise stuck(f"{when} lost its time: the hold ran out and someone else booked it")
        did = await fees._settle(_g, bookings, {
            "paid": True, "paid_ref": ref, "paid_order_id": order["id"], "paid_item_id": line["item_id"],
            "paid_amount": paid_amount, "paid_at": _g["now_iso"](), "paid_how": "online"},
            "fee_paid", None, {"amount": paid_amount, "how": "online"})
    if not did:
        if (await fees._fee_row(_g, key)).get("paid_ref") == ref:
            return
        raise stuck(f"{when} changed while the payment was being recorded")
    await fees.confirm(_g, await _session(key), was_held=was_held)


async def _sessions_paid_by(order_id: str, line: Optional[dict] = None) -> List[dict]:
    """The sessions an order paid for. With `line`, only the session THAT line
    paid for: an order holding two sessions' fees must not have both cancelled
    when one line is refunded. (A line that names no session, or one that
    matches nothing, falls back to every session of the order, as before: a
    refund that went through must never leave its session marked paid.)"""
    db = _g["db"]
    rows = await db.photo_sessions.find({"fee.paid_order_id": order_id}, {"_id": 0, "session_key": 1, "fee": 1}).to_list(None)
    key = (line or {}).get("photo_session_key") or key_for((line or {}).get("ref_id"))
    mine = [r for r in rows if r["session_key"] == key] if key else []
    return mine or rows


async def assert_refundable(order: dict, line: dict) -> None:
    """Before an in-app Shop refund: the photographs must not have been taken."""
    for row in await _sessions_paid_by(order["id"], line):
        bookings = await _session(row["session_key"])
        if any(b.get("status") == "completed" for b in bookings):
            lead = sessions.lead_of(bookings)
            raise HTTPException(status_code=409, detail=(
                f"{fees._dogs(bookings)}'s photography session on {fees._when(lead)} has already happened, "
                "so its fee can't be refunded automatically."))


async def line_refund_amount(order: dict, line: dict, amount: float) -> float:
    """What the Shop refunds for a photography session's line: `amount` (what
    is left of the line), less what a late cancellation keeps. Read from the
    session, never from a request, so the Shop's refund screen and the cancel
    itself can only ever send back the same figure."""
    key = line.get("photo_session_key") or key_for(line.get("ref_id"))
    if not key:
        return amount
    kept = fees.kept_of(await fees._fee_row(_g, key))
    return round(max(0.0, float(amount or 0) - kept), 2) if kept > 0.005 else amount


async def revoke_line(order: dict, line: dict, attempt_id: str) -> None:
    """After Stripe confirms the refund: the session is no longer paid for, so
    it is cancelled and its time freed. Marks the line refunded so a Retry
    Fulfillment never settles it again."""
    db = _g["db"]
    for row in await _sessions_paid_by(order["id"], line):
        bookings = await _session(row["session_key"])
        live_ids = [b["id"] for b in sessions.live_of(bookings) if b.get("status") in ("approved", "pending")]
        if live_ids:
            await db.bookings.update_many(
                {"id": {"$in": live_ids}, "status": {"$in": ["approved", "pending"]}},
                {"$set": {"status": "cancelled", "cancelled_at": _g["now_iso"](), "photo_cancelled_by_role": "refund"}})
        await db.photo_sessions.update_one({"session_key": row["session_key"]}, {"$set": {"fee.refunded": attempt_id}})
    await db.shop_orders.update_one(
        {"id": order["id"], "lines.item_id": line.get("item_id")},
        {"$set": {"lines.$.fulfillment_status": "refunded"}})


async def refund_cancelled(g: dict, bookings: List[dict], fee: dict, user: Optional[dict], why: str = "") -> dict:
    """A session paid for online was cancelled: send the fee back to the card
    it came from. Returns what happened, for the screen to say:

      {"state": "sent",    "amount": 50.0}   Stripe has refunded it
      {"state": "pending", "amount": 50.0}   Stripe accepted it and will finish shortly
      {"state": "manual",  "amount": 50.0}   it couldn't be done here; the order is flagged for a person
      {"state": "none"}                      nothing was paid online

    The refund itself is the Shop's own (`create_shop_stripe_refund`): same
    cap, same income reversal, same "once only" key. Never raises: the cancel
    has already happened and must stand."""
    order_id, item_id = fee.get("paid_order_id"), fee.get("paid_item_id")
    if not order_id:
        return {"state": "none"}
    # What goes back: everything paid, less what a late cancellation keeps. The Shop's
    # refund works the same amount out for itself (line_refund_amount, below).
    amount = fees._due_back(fee, fee.get("paid_amount"))
    db, key = g["db"], sessions.key_of(bookings[0])
    try:
        if fee.get("refunded"):
            return {"state": "sent", "amount": amount}
        if not item_id:
            raise RuntimeError("the order line that paid for it is not recorded")
        # A refund try that failed is replayed, not retried, under the same
        # key, so each new try after a failure gets the next key.
        tried = await db.stripe_refund_attempts.count_documents(
            {"shop_order_id": order_id, "status": "failed", "idempotency_key": {"$regex": f"^photo_refund:{key}:"}})
        body = g["ShopStripeRefundIn"](
            lines=[g["ShopRefundLineIn"](item_id=item_id, quantity=1)], reason=REFUND_REASON, restock_products=False,
            idempotency_key=f"photo_refund:{key}:{tried}")
        out = await g["create_shop_stripe_refund"](order_id, body, user or {"id": None, "role": "admin", "name": "Cancelled session"})
        attempt = out.get("refund_attempt") or {}
        fresh = await db.stripe_refund_attempts.find_one({"id": attempt.get("id")}, {"_id": 0, "status": 1}) or attempt
        if fresh.get("status") == "failed":
            raise RuntimeError("Stripe did not accept the refund")
        state = "sent" if fresh.get("status") == "succeeded" else "pending"
        await db.photo_sessions.update_one({"session_key": key}, {"$set": {
            "fee.refund": {"state": state, "amount": amount, "attempt_id": attempt.get("id"), "at": g["now_iso"]()}}})
        return {"state": state, "amount": amount}
    except Exception as exc:
        detail = getattr(exc, "detail", None) or str(exc)
        g["logger"].warning("photography session %s: automatic refund not done (%s); flagging order %s", key, detail, order_id)
        try:
            await db.photo_sessions.update_one({"session_key": key}, {"$set": {
                "fee.refund": {"state": "manual", "amount": amount, "note": str(detail)[:300], "at": g["now_iso"]()}}})
        except Exception:
            pass
        await flag_order(g, bookings, fee, why=" ".join(x for x in (why, f"(It couldn't be refunded automatically: {detail})") if x))
        return {"state": "manual", "amount": amount}


async def flag_order(g: dict, bookings: List[dict], fee: dict, why: str = "") -> None:
    """The fallback when a cancelled paid session could not be refunded
    automatically: the client is owed that money back, so put the order in
    front of a person. Never blocks the cancel."""
    order_id = fee.get("paid_order_id")
    if not order_id:
        return
    try:
        db = g["db"]
        lead = sessions.lead_of(bookings)
        kept = fees.kept_of(fee)
        reason = (f"{fees._dogs(bookings)}'s photography session on {fees._when(lead)} was cancelled, and "
                  f"${float(fee.get('paid_amount') or 0):.2f} was paid for it online. Refund the photography session on this order."
                  + (f" It was cancelled late, so ${kept:.2f} is kept and ${fees._due_back(fee, fee.get('paid_amount')):.2f} goes back: "
                     "the refund here sends that amount." if kept > 0.005 else "")
                  + (f" {why}" if why else ""))
        res = await db.shop_orders.update_one(
            {"id": order_id, "lines.kind": KIND},
            {"$set": {"fulfillment_status": "needs_attention", "lines.$.fulfillment_error": reason,
                      "updated_at": g["now_iso"]()}})
        if res.matched_count:
            order = await db.shop_orders.find_one({"id": order_id}, {"_id": 0})
            await g["email_service"].queue_admin_shop_order_needs_attention(order)
    except Exception as exc:   # the cancel stands; the flag is retried by nobody, so say so loudly
        g["logger"].warning("could not flag the paid photography session order %s for refund: %s", order_id, exc)
