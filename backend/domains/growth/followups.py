"""Automatic follow-up emails to people who reached out but never booked.

INQUIRY FOLLOW-UP — someone filled in "Tell us about your dog", got the
"we'll be in touch" acknowledgement, and then nothing happened. A few days
later (settings.growth.inquiry_followup.days_after) they get ONE friendly
email inviting them to a free Meet & Greet, with the owner's offer line if
one is set.

Rules every follow-up keeps:
  * once per person per reason, ever (notification_log key + outbox key);
  * never to anyone who has booked anything since they reached out;
  * never to someone who unsubscribed (client opt-out OR the email-level
    opt-out list for people who were never clients);
  * never to an archived client, or an inquiry staff closed;
  * a catch-up window of a week, so turning this on never emails an old
    backlog: only people who reached out recently are ever considered;
  * marketing email, so it carries an Unsubscribe link, waits out Quiet
    Hours, and is re-checked right before it actually goes.
"""
from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional

import email_service
from domains.growth.settings import growth_settings

logger = logging.getLogger(__name__)

CATCHUP_DAYS = 7
LIVE = {"$in": [None, ""]}


def _parse(raw: Any) -> Optional[datetime]:
    try:
        d = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def in_window(created: Optional[datetime], now: datetime, days_after: int) -> bool:
    """Reached out at least `days_after` days ago, but not more than a week before that."""
    if created is None:
        return False
    return now - timedelta(days=days_after + CATCHUP_DAYS) <= created <= now - timedelta(days=days_after)


async def email_opted_out(db, email: str) -> bool:
    """The email-level opt-out list (people who were never clients unsubscribe here)."""
    e = (email or "").strip().lower()
    return bool(e) and bool(await db.email_optouts.find_one({"email": e}, {"_id": 1}))


async def has_booked_since(db, client_id: Optional[str], since_iso: str) -> bool:
    """Anything booked (including a Meet & Greet) since they reached out."""
    if not client_id:
        return False
    return bool(await db.bookings.find_one(
        {"client_id": client_id, "created_at": {"$gte": since_iso}}, {"_id": 1}))


def unsubscribe_url(client_id: str, email: str) -> str:
    from server import _marketing_unsubscribe_url   # the one signed link the app already honours
    return _marketing_unsubscribe_url(client_id or "", email)


def public_url() -> str:
    from server import _app_public_url
    return _app_public_url()


async def _already(db, key: str) -> bool:
    if await db.notification_log.find_one({"key": key}, {"_id": 1}):
        return True
    return bool(await db.email_outbox.find_one({"key": key}, {"_id": 1}))


async def inquiry_still_wanted(db, inquiry_id: str) -> bool:
    """Re-checked right before a queued follow-up actually goes out."""
    inq = await db.inquiries.find_one({"id": inquiry_id}, {"_id": 0})
    if not inq or inq.get("status") == "closed":
        return False
    if await email_opted_out(db, inq.get("email")):
        return False
    cid = inq.get("client_id")
    if cid:
        c = await db.clients.find_one({"id": cid}, {"_id": 0, "deleted_at": 1, "marketing_email_opt_out": 1})
        if not c or c.get("deleted_at") or c.get("marketing_email_opt_out"):
            return False
    return not await has_booked_since(db, cid, str(inq.get("created_at") or ""))


async def run_inquiry_followup_job(db, *, now: Optional[datetime] = None) -> Dict[str, Any]:
    settings = await db.settings.find_one({"id": "global"}, {"_id": 0}) or {}
    cfg = growth_settings(settings)["inquiry_followup"]
    if not cfg["enabled"]:
        return {"queued": 0, "skipped": 0, "disabled": True}
    now = now or datetime.now(timezone.utc)
    meet_greet = bool((settings.get("meet_greet") or {}).get("enabled", True))
    earliest = (now - timedelta(days=cfg["days_after"] + CATCHUP_DAYS + 1)).isoformat()
    queued = skipped = 0
    async for inq in db.inquiries.find({"status": {"$ne": "closed"}, "created_at": {"$gte": earliest}}, {"_id": 0}):
        if not in_window(_parse(inq.get("created_at")), now, cfg["days_after"]):
            continue
        key = f"growth:inquiry_followup:{inq.get('id')}"
        if await _already(db, key) or not inq.get("email") or not await inquiry_still_wanted(db, inq["id"]):
            skipped += 1
            continue
        ok = await email_service.queue_growth_followup(
            to_email=inq["email"], kind="inquiry",
            first_name=(inq.get("name") or "there").split(" ")[0], dog_name=inq.get("dog_name") or "",
            offer_line=cfg["offer_line"], meet_greet=meet_greet, base_url=public_url(),
            unsubscribe=unsubscribe_url(inq.get("client_id") or "", inq["email"]),
            key=key, meta={"kind": "growth_followup", "reason": "inquiry", "inquiry_id": inq["id"],
                           "client_id": inq.get("client_id")},
        )
        if ok:
            queued += 1
            await db.inquiries.update_one({"id": inq["id"]}, {"$set": {"followup_queued_at": now.isoformat()}})
        else:
            skipped += 1
    return {"queued": queued, "skipped": skipped}


# ---------------------------------------------------------------------------
# EVENT / PHOTO SPECIAL FOLLOW-UP — new faces who came, a couple of days later.
#
# Events: a registration carries `marketing_consent` (the "keep me posted"
# tick). Only people who ticked it, are not clients (no client_id, and no
# live client with that email), and actually came (checked in — or, when
# staff did not use check-in at that event at all, everyone registered).
#
# Photo Specials: reserving creates a `walk_in` client. Only reservations
# that really came (the special's own rule: checked in, checked out, or a
# photo order taken), whose family is still walk-in only with nothing else
# ever booked, and who have not unsubscribed.
# ---------------------------------------------------------------------------

PHOTO_ACTIVE = ("pending", "approved", "completed")


async def _live_client_with_email(db, email: str) -> Optional[dict]:
    import re
    e = (email or "").strip()
    if not e:
        return None
    return await db.clients.find_one(
        {"email": {"$regex": f"^{re.escape(e)}$", "$options": "i"}, "deleted_at": LIVE},
        {"_id": 0, "id": 1, "client_status": 1, "marketing_email_opt_out": 1})


async def _only_photo_special_bookings(db, client_id: str) -> bool:
    """A walk-in family that has never booked anything but Photo Specials."""
    return not await db.bookings.find_one(
        {"client_id": client_id, "photo_special_id": {"$in": [None, ""]},
         "status": {"$nin": ["cancelled", "rejected"]}}, {"_id": 1})


async def event_guest_still_wanted(db, email: str) -> bool:
    if await email_opted_out(db, email):
        return False
    return await _live_client_with_email(db, email) is None   # became a client meanwhile: not a new face


async def photo_guest_still_wanted(db, client_id: str) -> bool:
    c = await db.clients.find_one({"id": client_id}, {"_id": 0})
    if not c or c.get("deleted_at") or c.get("marketing_email_opt_out") or c.get("client_status") != "walk_in":
        return False
    if await email_opted_out(db, c.get("email")):
        return False
    return await _only_photo_special_bookings(db, client_id)


def _event_end(ev: dict) -> Optional[datetime]:
    return _parse(ev.get("end_at") or ev.get("start_at"))


async def run_event_followup_job(db, *, now: Optional[datetime] = None) -> Dict[str, Any]:
    settings = await db.settings.find_one({"id": "global"}, {"_id": 0}) or {}
    cfg = growth_settings(settings)["event_followup"]
    if not cfg["enabled"]:
        return {"queued": 0, "skipped": 0, "disabled": True}
    now = now or datetime.now(timezone.utc)
    meet_greet = bool((settings.get("meet_greet") or {}).get("enabled", True))
    base = public_url()
    queued = skipped = 0
    seen: set = set()   # one email per address per run, however many events they came to

    async def _send(*, email, first, dog, event_name, key, meta, client_id) -> bool:
        return await email_service.queue_growth_followup(
            to_email=email, kind="event", first_name=first or "there", dog_name=dog or "",
            event_name=event_name or "", offer_line=cfg["offer_line"], meet_greet=meet_greet, base_url=base,
            unsubscribe=unsubscribe_url(client_id or "", email), key=key, meta=meta)

    # Events
    async for ev in db.events.find({}, {"_id": 0}):
        if not in_window(_event_end(ev), now, cfg["days_after"]):
            continue
        regs = [r async for r in db.event_registrations.find(
            {"event_id": ev.get("id"), "status": {"$ne": "cancelled"}}, {"_id": 0})]
        used_check_in = any(r.get("checked_in") for r in regs)
        for r in regs:
            email = (r.get("email") or "").strip().lower()
            if not email or email in seen or not r.get("marketing_consent") or r.get("client_id"):
                continue
            if used_check_in and not r.get("checked_in"):
                continue
            key = f"growth:event_followup:{ev.get('id')}:{email}"
            if await _already(db, key) or not await event_guest_still_wanted(db, email):
                skipped += 1
                continue
            dogs = r.get("dogs") or []
            ok = await _send(email=email, first=(r.get("primary_contact") or "").split(" ")[0],
                             dog=(dogs[0] or {}).get("name") if dogs else "", event_name=ev.get("name"),
                             key=key, client_id="",
                             meta={"kind": "growth_followup", "reason": "event", "email": email,
                                   "event_id": ev.get("id")})
            seen.add(email)
            queued += 1 if ok else 0
            skipped += 0 if ok else 1

    # Photo Specials — the reservation's own day is the "event" day (Ohio dates).
    first_day = (now - timedelta(days=cfg["days_after"] + CATCHUP_DAYS)).date().isoformat()
    last_day = (now - timedelta(days=cfg["days_after"])).date().isoformat()
    names: Dict[str, str] = {}
    ordered: Dict[str, set] = {}
    async for b in db.bookings.find(
            {"photo_special_id": {"$nin": [None, ""]}, "date": {"$gte": first_day, "$lte": last_day},
             "status": {"$in": list(PHOTO_ACTIVE)}}, {"_id": 0}):
        sid = b["photo_special_id"]
        if sid not in ordered:
            ordered[sid] = {o["booking_id"] async for o in db.photo_special_orders.find(
                {"photo_special_id": sid, "booking_id": {"$type": "string"}}, {"_id": 0, "booking_id": 1})}
            sp = await db.photo_specials.find_one({"id": sid}, {"_id": 0, "name": 1})
            names[sid] = (sp or {}).get("name") or ""
        came = not b.get("no_show") and bool(b.get("checked_in_at") or b.get("status") == "completed"
                                                 or b.get("id") in ordered[sid])
        if not came or not b.get("client_id"):
            continue
        c = await db.clients.find_one({"id": b["client_id"]}, {"_id": 0, "email": 1, "name": 1})
        email = ((c or {}).get("email") or "").strip().lower()
        if not email or email in seen:
            continue
        key = f"growth:photo_followup:{sid}:{b['client_id']}"
        if await _already(db, key) or not await photo_guest_still_wanted(db, b["client_id"]):
            skipped += 1
            continue
        ok = await _send(email=email, first=((c or {}).get("name") or "").split(" ")[0], dog=b.get("dog_name"),
                         event_name=names[sid], key=key, client_id=b["client_id"],
                         meta={"kind": "growth_followup", "reason": "photo_special", "client_id": b["client_id"],
                               "photo_special_id": sid})
        seen.add(email)
        queued += 1 if ok else 0
        skipped += 0 if ok else 1
    return {"queued": queued, "skipped": skipped}


async def still_wanted(db, meta: dict) -> bool:
    """Dispatch for email_service's last-moment check."""
    reason = meta.get("reason")
    if reason == "inquiry":
        return await inquiry_still_wanted(db, meta.get("inquiry_id"))
    if reason == "event":
        return await event_guest_still_wanted(db, meta.get("email"))
    if reason == "photo_special":
        return await photo_guest_still_wanted(db, meta.get("client_id"))
    return True
