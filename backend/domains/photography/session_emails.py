"""What a customer is emailed about a photography session.

Four emails, each about the session as a whole. A two-dog session is one
session, so it gets one email, never one per dog:

    confirmed   the session is really booked
    reminder    it is coming up (the lead time of every appointment reminder)
    moved       staff gave it a new day or time
    cancelled   it is off, and what happens to the fee

Only studio sessions that have a session fee (`fee.is_fee_session`). A Photo
Special booking keeps its own emails, and an older photography service with
no fee of its own keeps the general booking emails.

The rules, in one place:

  * A session is "on" when every live booking row is confirmed and nobody is
    still paying for it (`is_on`). An unpaid hold is not a booking yet: it
    gets no email at all, booked or cancelled.
  * Each email goes once. The key (`notification_log`, and the outbox row
    while it waits) names the session, the customer and, where it matters,
    the day: a session that moves is reminded for its new day.
  * A session shared by two families sends each family its own email, with
    only their own pets on it. The fee is only mentioned to whoever pays it.
  * Sending goes through the app's one email path (email_service): held in
    Quiet Hours, retried from the outbox, and dropped if it stops being true
    while it waits (`email_service._photo_session_email_still_true`).
  * Nothing here ever fails the booking, the payment, the move or the cancel
    that caused it.
"""
from __future__ import annotations

import logging
import uuid
from datetime import timedelta
from typing import Any, Dict, List, Optional

from domains.bookings.blocks import pretty_date, pretty_time
from domains.photography import fee as fees, service_fields, sessions, studio_settings

_log = logging.getLogger(__name__)

CONFIRMED, REMINDER = "photo_session_confirmed", "photo_session_reminder"
MOVED, CANCELLED = "photo_session_rescheduled", "photo_session_cancelled"
# What the session's timeline says when each one goes.
EVENTS = {CONFIRMED: "session_confirmation_emailed", REMINDER: "session_reminder_emailed",
          MOVED: "session_move_emailed", CANCELLED: "session_cancellation_emailed"}


def ours(bookings: List[dict]) -> bool:
    """A studio session with a fee of its own (never a Photo Special booking)."""
    return bool(bookings) and any(fees.is_fee_session(b) for b in bookings) \
        and not any(b.get("photo_special_id") for b in bookings)


def is_on(bookings: List[dict]) -> bool:
    """Really booked: every live row confirmed, and no unpaid hold on it."""
    live = sessions.live_of(bookings)
    return bool(live) and all(b.get("status") == "approved" for b in live) and not any(b.get(fees.HOLD) for b in live)


def whole(bookings: List[dict]) -> bool:
    """Every live row is at the same day and time (a group moved one dog at a time is not, in between)."""
    live = sessions.live_of(bookings)
    return len({(b.get("date"), b.get("time") or "") for b in live}) == 1


def _names(names: List[str]) -> str:
    names = [n for n in names if n]
    if len(names) <= 1:
        return names[0] if names else ""
    return ", ".join(names[:-1]) + " and " + names[-1]


def _usd(amount: Any) -> str:
    return f"${float(amount or 0):.2f}"


def when_words(day: Optional[str], time: Optional[str]) -> str:
    return pretty_date(day) + (f" at {pretty_time(time)}" if (time or "").strip() else "")


def fee_words(fee: Optional[dict]) -> str:
    """How the fee stands, in a customer's words ("" for a session with none)."""
    if not fee:
        return ""
    state, price = fees.state_of(fee), fee.get("price")
    if state == "paid":
        return f"{_usd(fee.get('paid_amount') or price)}, paid"
    if state == "waived":
        return "No charge"
    if state == "refunded":
        return ""
    if (fee.get("pay_when") or "") == service_fields.PAY_AT_SESSION:
        return f"{_usd(price)}, paid when you arrive"
    return f"{_usd(price)}, not paid yet. You can pay online in your portal, or when you arrive."


def refund_words(fee: Optional[dict]) -> str:
    """What happens to the fee of a cancelled session, in a customer's words."""
    if not fee or fee.get("waived"):
        return ""
    if not fee.get("paid"):
        return "Nothing had been paid, so there is nothing to refund."
    refund = fee.get("refund") or {}
    paid = fee.get("paid_amount") or fee.get("price")
    # Cancelled late: part (or all) of the fee was kept, under the terms the session was booked with.
    late, kept = fee.get("late_cancel") or {}, fees.kept_of(fee)
    why = f"because the session was cancelled less than {int(late.get('notice_hours') or 24)} hours before it started"
    if kept > 0.005 and str(refund.get("state") or "") == "kept":
        return f"Your {_usd(paid)} session fee is not refunded, {why}."
    kept_words = f" {_usd(kept)} of your {_usd(paid)} session fee was kept, {why}." if kept > 0.005 else ""
    amount = _usd(refund.get("amount") or (fees._due_back(fee, paid) if kept > 0.005 else paid))
    desk = bool(fee.get("paid_in_person"))
    state = "sent" if fee.get("refunded") else str(refund.get("state") or "")
    if state == "sent":
        return (f"{amount} has been refunded." if desk else
                f"{amount} has been refunded to the card you paid with. It can take a few business days to show.") + kept_words
    if state == "pending":
        return f"Your {amount} refund is on its way to the card you paid with. It can take a few business days to show." + kept_words
    return f"We owe you {amount} back and will be in touch to return it." + kept_words


async def _customers(g: dict, bookings: List[dict]) -> List[dict]:
    """Each customer with a pet in these rows who is still on file and has an email address."""
    db = g["db"]
    ids = list(dict.fromkeys(b.get("client_id") for b in bookings if b.get("client_id")))
    if not ids:
        return []
    found = {c["id"]: c async for c in db.clients.find(
        {"id": {"$in": ids}, "deleted_at": {"$in": [None, ""]}}, {"_id": 0, "id": 1, "name": 1, "email": 1})}
    return [found[i] for i in ids if i in found and (found[i].get("email") or "").strip()]


async def _facts(g: dict, bookings: List[dict], rows: List[dict], customer_id: str) -> Dict[str, Any]:
    """What an email says about the session to ONE customer: their own pets,
    and the fee only if they are the one paying it. `rows` are the booking
    rows the email is about (the live ones, or all of a cancelled session)."""
    mine = [b for b in rows if b.get("client_id") == customer_id]
    lead = (mine or rows)[0]
    service = await fees._service(g, bookings)
    about = fees.describe(service) or {}
    key = sessions.key_of(bookings[0])
    fee = await fees._fee_row(g, key)
    pays = fees.payer_of(bookings)["client_id"] == customer_id
    days = about.get("gallery_delivery_days") or (await studio_settings.live_config(g))["default_delivery_days"]
    return {
        "session_key": key, "booking_id": lead.get("id"),
        "service_name": (service or {}).get("name") or lead.get("service_name") or "Photography session",
        "date": lead.get("date") or "", "time": lead.get("time") or "",
        "date_words": pretty_date(lead.get("date")), "time_words": pretty_time(lead.get("time") or "") if lead.get("time") else "",
        "pets": _names([b.get("dog_name") or "" for b in mine]),
        "location": about.get("location") or "", "prep": about.get("prep_instructions") or "",
        "policy": about.get("cancellation_policy") or "", "notice": about.get("notice") or "",
        "gallery_days": int(days or 0),
        "fee_words": fee_words(fee) if pays else "", "refund_words": refund_words(fee) if pays else "",
    }


async def _taken(g: dict, key: str) -> bool:
    """Already sent, or already waiting to be."""
    db = g["db"]
    return bool(await db.notification_log.find_one({"key": key}, {"_id": 1})
                or await db.email_outbox.find_one({"key": key}, {"_id": 1}))


async def _note(g: dict, bookings: List[dict], kind: str, key: str, user: Optional[dict], detail: Dict[str, Any]) -> None:
    """Put the email on the session's timeline: sent, or waiting to be sent."""
    db = g["db"]
    went = await db.notification_log.find_one({"key": key}, {"_id": 1}) is not None
    waiting = None if went else await db.email_outbox.find_one({"key": key}, {"_id": 0, "status": 1})
    if not went and not waiting:
        _log.warning("photography session %s: %s email neither sent nor queued", sessions.key_of(bookings[0]), kind)
        return
    went = went or waiting.get("status") != "pending"   # delivered, its stamp still to be written
    await sessions._write(g, bookings, {}, sessions._event(g, user, EVENTS[kind], {**detail, "waiting": not went}),
                          await studio_settings.live_config(g))


async def _send(g: dict, kind: str, bookings: List[dict], rows: List[dict], *, key_tail: str = "",
                user: Optional[dict] = None, extra: Optional[Dict[str, Any]] = None) -> int:
    """Send one kind of email to each customer of the session who hasn't had it. Returns how many went (or queued)."""
    mail = g["email_service"]
    sender = {CONFIRMED: mail.send_photo_session_confirmed, REMINDER: mail.send_photo_session_reminder,
              MOVED: mail.send_photo_session_rescheduled, CANCELLED: mail.send_photo_session_cancelled}[kind]
    session_key, done = sessions.key_of(bookings[0]), 0
    for customer in await _customers(g, rows):
        key = f"{kind}:{session_key}:{customer['id']}{key_tail}"
        if await _taken(g, key):
            continue
        facts = {**await _facts(g, bookings, rows, customer["id"]), **(extra or {})}
        await sender(customer, facts, delivery_key=key)
        await _note(g, bookings, kind, key, user, {"to": customer.get("name") or "", **(extra or {})})
        done += 1
    return done


# ───────────────────────────────────────────── booked

async def confirmed(g: dict, bookings: List[dict], user: Optional[dict] = None) -> None:
    """The session may have just become really booked (made by staff, booked
    to pay at the session, approved, or its fee settled). Tells each customer
    once. Called from every one of those places; the key makes the second
    call do nothing. Never raises."""
    try:
        if not ours(bookings) or not is_on(bookings):
            return
        live = sessions.live_of(bookings)
        if str(live[0].get("date") or "") < g["business_today"]().isoformat():
            return   # entered after the fact: there is nothing to look forward to
        await _send(g, CONFIRMED, bookings, live, user=user)
    except Exception as exc:
        _log.warning("photography session of booking %s: confirmation not sent: %s", (bookings or [{}])[0].get("id"), exc)


async def confirmed_for(g: dict, booking_id: str, user: Optional[dict] = None) -> None:
    try:
        await confirmed(g, await sessions.session_bookings(g, booking_id), user)
    except Exception as exc:
        _log.warning("photography session of booking %s: confirmation not sent: %s", booking_id, exc)


# ───────────────────────────────────────────── coming up

async def run_reminders(g: dict) -> Dict[str, Any]:
    """Daily: one reminder per session that is on, for the day the app's
    appointment reminders look ahead to (Settings -> Email Timing; the same
    switch turns both off). The general reminder job leaves these sessions to
    this one (daily_jobs.run_appointment_reminder_job), so nobody gets two."""
    db = g["db"]
    comms = ((await g["get_settings"]()).get("day_to_day") or {}).get("comms") or {}
    if not comms.get("appointment_reminder_enabled", True):
        return {"sent": 0, "disabled": True}
    days_ahead = max(1, round(float(comms.get("reminder_email_hours_before") or 24) / 24))
    day = (g["business_today"]() + timedelta(days=days_ahead)).isoformat()
    rows = await db.bookings.find(
        {"service_type": sessions.PHOTO, fees.FLAG: True, "date": day, "status": "approved"}, {"_id": 0}).to_list(2000)
    by_key = await sessions.bookings_by_key(g, [sessions.key_of(b) for b in rows])
    sent = 0
    for key, bookings in by_key.items():
        try:
            live = sessions.live_of(bookings)
            if not ours(bookings) or not is_on(bookings) or not (live[0].get("time") or "").strip():
                continue
            # A session the general job already reminded (before this job existed) is not reminded again.
            if await db.notification_log.find_one({"key": {"$in": [f"appointment_reminder:{b['id']}" for b in live]}}, {"_id": 1}):
                continue
            sent += await _send(g, REMINDER, bookings, [b for b in live if b.get("date") == day], key_tail=f":{day}")
        except Exception as exc:   # one bad session never stops the rest
            _log.warning("photography session %s: reminder not sent: %s", key, exc)
    return {"sent": sent, "day": day}


# ───────────────────────────────────────────── moved

async def after_move(g: dict, before: dict, user: Optional[dict] = None) -> bool:
    """A booking row of a session was just given a new day or time (`before`
    is the row as it was). Once the whole session is at its new time: note
    the move on the session, mark its rows as rescheduled, and tell each
    customer. True when the session was noted as moved. Never raises."""
    db = g["db"]
    try:
        if not fees.is_fee_session(before):
            return False
        bookings = await sessions.session_bookings(g, before["id"])
        live = sessions.live_of(bookings)
        if not ours(bookings) or not live or not whole(bookings):
            return False   # a group moved one dog at a time: wait for the last one
        day, time = live[0].get("date"), live[0].get("time") or ""
        was_day, was_time = before.get("date"), before.get("time") or ""
        if (day, time) == (was_day, was_time):
            return False
        now = g["now_iso"]()
        await db.bookings.update_many({"id": {"$in": [b["id"] for b in live]}},
                                      {"$set": {"rescheduled_at": now, "rescheduled_from": was_day, "rescheduled_from_time": was_time}})
        detail = {"from_date": was_day, "from_time": was_time, "date": day, "time": time}
        await sessions._write(g, bookings, {}, sessions._event(g, user, "session_moved", detail), await studio_settings.live_config(g))
        if is_on(bookings) and str(day or "") >= g["business_today"]().isoformat():
            # An email about an earlier move that is still waiting would now be wrong: it never goes.
            await db.email_outbox.delete_many({"status": "pending", "on_success.meta.kind": MOVED,
                                               "on_success.meta.session_key": sessions.key_of(bookings[0])})
            await _send(g, MOVED, bookings, live, key_tail=f":{uuid.uuid4().hex[:12]}", user=user,
                        extra={"was_words": when_words(was_day, was_time)})
        return True
    except Exception as exc:
        _log.warning("photography session of booking %s: move not announced: %s", before.get("id"), exc)
        return False


# ───────────────────────────────────────────── cancelled

async def after_cancel(g: dict, booking_id: str, user: Optional[dict] = None) -> None:
    """A booking row was just cancelled. When that was the session's last
    live row, tell each customer once, with what happens to the fee. Not for
    a hold nobody paid for (it was never booked), nor a session already past.
    Call it after the refund has been tried (`fee.after_closed`). Never raises."""
    try:
        bookings = await sessions.session_bookings(g, booking_id)
        if not ours(bookings) or sessions.live_of(bookings):
            return
        if any(b.get("no_show") for b in bookings) or any(b.get("status") == "rejected" for b in bookings):
            return   # a no-show is not a cancellation, and a declined request has its own email
        fee = await fees._fee_row(g, sessions.key_of(bookings[0]))
        if any(b.get(fees.HOLD) for b in bookings) and not fees.settled(fee):
            return
        if str(bookings[0].get("date") or "") < g["business_today"]().isoformat():
            return
        await _send(g, CANCELLED, bookings, bookings, user=user)
    except Exception as exc:
        _log.warning("photography session of booking %s: cancellation not sent: %s", booking_id, exc)
