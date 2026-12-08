"""A photography session after it is booked.

The booking is the appointment: who, when, whether it was confirmed, checked
in, cancelled or missed. This module never copies any of that. It keeps only
what the booking has no place for, in `photo_sessions`:

    stage       how far the photos have got (STAGES), set by staff
    checklist   the studio's steps, ticked off per session
    notes       the photographer's notes (staff only)
    deliver_by  the gallery's due date, when staff changed it
    timeline    what happened and who did it

    fee         the session's one fee and whether it is settled (fee.py)

`status_of` is the one place a session's status is worked out: the booking's
own state until staff set a stage, then the stage. A cancelled or missed
booking always wins. Money is never part of it: the fee has its own state
(fee.state_of), kept apart, so "paid" and "edited" never mix.

A session is one booking row, or every row of a multi-dog group (`key_of`).
A row in `photo_sessions` is only written when staff change something; a
session nobody has touched is shown from its booking and the settings.
"""
from __future__ import annotations

import re
import uuid
from datetime import date, timedelta
from typing import Any, Dict, List, Optional

from fastapi import HTTPException
from pymongo.errors import DuplicateKeyError

from domains.photography import service_fields, studio_settings

PHOTO = "photography"
# What staff set, in order. Everything before these comes from the booking.
STAGES = ("in_progress", "shoot_completed", "editing", "ready_for_upload",
          "gallery_uploaded", "gallery_delivered", "completed")
LIFECYCLE = ("pending_confirmation", "confirmed", "checked_in") + STAGES
CLOSED = ("canceled", "no_show")
LABELS = {
    "pending_confirmation": "Pending confirmation", "confirmed": "Confirmed", "checked_in": "Checked in",
    "in_progress": "Photography in progress", "shoot_completed": "Shoot completed", "editing": "Editing",
    "ready_for_upload": "Ready for gallery upload", "gallery_uploaded": "Gallery uploaded",
    "gallery_delivered": "Gallery delivered", "completed": "Completed",
    "canceled": "Canceled", "no_show": "No-show",
}
AWAITING_EDIT = ("shoot_completed", "editing")
AWAITING_GALLERY = ("ready_for_upload", "gallery_uploaded")
IN_PRODUCTION = AWAITING_EDIT + AWAITING_GALLERY   # photographed, gallery not with the customer yet
_DEAD = ("cancelled", "canceled", "rejected")
RECENT_DAYS = 120       # how far back a finished shoot nobody staged is still looked for
MAX_WINDOW_DAYS = 370
TIMELINE_KEEP = 200


def _who(user: Optional[dict]) -> str:
    u = user or {}
    return u.get("display_name") or u.get("name") or u.get("email") or ""


def key_of(booking: dict) -> str:
    """The session a booking row belongs to: its group, or itself."""
    return str(booking.get("group_id") or booking["id"])


def live_of(bookings: List[dict]) -> List[dict]:
    return [b for b in bookings if b.get("status") not in _DEAD]


def lead_of(bookings: List[dict]) -> dict:
    return (live_of(bookings) or bookings)[0]


def status_of(bookings: List[dict], row: Optional[dict], tracking_since: str = "") -> str:
    live = live_of(bookings)
    if not live:
        return "no_show" if any(b.get("no_show") for b in bookings) else "canceled"
    stage = (row or {}).get("stage")
    if stage in STAGES:
        return stage
    if any(b.get("status") == "pending" for b in live):
        return "pending_confirmation"
    if all(b.get("status") == "completed" for b in live):
        # A shoot finished before the studio tracked production was delivered
        # the old way. It is done, not waiting to be edited.
        before = bool(tracking_since) and str(live[0].get("date") or "") < tracking_since
        return "completed" if before else "shoot_completed"
    if any(b.get("checked_in_at") for b in live):
        return "checked_in"
    return "confirmed"


def fee_state(fee: Optional[dict]) -> str:
    """How a session's fee stands (the one rule; fee.state_of is this)."""
    if not fee:
        return "none"
    if fee.get("refunded"):
        return "refunded"
    return "paid" if fee.get("paid") else "waived" if fee.get("waived") else "unpaid"


def next_stage(status: str) -> Optional[str]:
    """The stage the quick "advance" button moves to, or None when there isn't one."""
    if status in ("confirmed", "checked_in"):
        return STAGES[0]
    if status in STAGES[:-1]:
        return STAGES[STAGES.index(status) + 1]
    return None


def _slug(label: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", label.lower()).strip("-")[:60] or "step"


def default_checklist(cfg: dict) -> List[dict]:
    out, seen = [], set()
    for label in cfg.get("checklist") or []:
        key, n = _slug(label), 2
        while key in seen:
            key, n = f"{_slug(label)}-{n}", n + 1
        seen.add(key)
        out.append({"key": key, "label": label, "done": False, "done_at": None, "done_by": None})
    return out


def deliver_by(bookings: List[dict], row: Optional[dict], service: Optional[dict], cfg: dict) -> Optional[str]:
    """The day the gallery is due: the date staff set, else the session date
    plus the service's (or the studio's) usual number of days."""
    if (row or {}).get("deliver_by"):
        return str(row["deliver_by"])
    days = service_fields.of(service).get("gallery_delivery_days") or cfg["default_delivery_days"]
    try:
        return (date.fromisoformat(str(lead_of(bookings).get("date") or "")[:10]) + timedelta(days=int(days))).isoformat()
    except ValueError:
        return None


def view(bookings: List[dict], row: Optional[dict], *, service: Optional[dict], cfg: dict, today: str,
         gallery_count: int = 0, detail: bool = False) -> dict:
    """What staff see of one session. `detail` adds the notes, checklist and timeline."""
    lead, row = lead_of(bookings), row or {}
    status = status_of(bookings, row, cfg.get("tracking_since") or "")
    due, nxt = deliver_by(bookings, row, service, cfg), next_stage(status)
    clients: List[dict] = []
    for b in bookings:
        if b.get("client_id") and b["client_id"] not in [c["client_id"] for c in clients]:
            clients.append({"client_id": b["client_id"], "client_name": b.get("client_name") or ""})
    moved = next((b for b in bookings if b.get("rescheduled_at")), None)
    out = {
        "session_key": key_of(lead), "booking_id": lead["id"],
        "date": lead.get("date"), "time": lead.get("time") or "",
        "duration_minutes": int(lead.get("duration_minutes") or (service or {}).get("duration_minutes") or 0),
        "service_id": lead.get("service_id"),
        "service_name": (service or {}).get("name") or lead.get("service_name") or "Photography",
        "session_kind": service_fields.of(service).get("session_kind") or "",
        "photo_special_id": lead.get("photo_special_id"),
        "pets": [{"booking_id": b["id"], "dog_id": b.get("dog_id"), "dog_name": b.get("dog_name") or "",
                  "status": b.get("status"), "no_show": bool(b.get("no_show"))} for b in bookings],
        "clients": clients,
        "status": status, "status_label": LABELS[status], "stage": row.get("stage") or "",
        "next_stage": nxt, "next_stage_label": LABELS[nxt] if nxt else "",
        "rescheduled": bool(moved), "rescheduled_from": (moved or {}).get("rescheduled_from"),
        "deliver_by": due, "deliver_by_set": bool(row.get("deliver_by")),
        "overdue": bool(due and status in IN_PRODUCTION and due < today),
        "gallery_count": gallery_count,
        # Payment status, apart from the production status above: none | unpaid | paid | waived | refunded.
        "fee_state": fee_state(row.get("fee")), "fee_price": round(float((row.get("fee") or {}).get("price") or 0), 2),
        "holding": any(b.get("photo_hold_until") for b in bookings),   # a client is still paying for it
    }
    if detail:
        checklist = row.get("checklist")
        out.update({
            "checklist": checklist if isinstance(checklist, list) else default_checklist(cfg),
            "notes": row.get("notes") or "",
            "timeline": list(reversed(row.get("timeline") or [])),   # newest first
        })
    return out


# ───────────────────────────────────────────── reading

async def _bookings(g: dict, flt: dict, limit: int = 3000) -> List[dict]:
    """Bookings matching `flt`, open or archived. A finished booking moves to
    the archive after 90 days, long before a client stops looking at its photos."""
    db = g["db"]
    live = await db.bookings.find(flt, {"_id": 0}).to_list(limit)
    seen = {b["id"] for b in live}
    old = await db.bookings_archive.find(flt, {"_id": 0}).to_list(limit)
    return live + [b for b in old if b.get("id") not in seen]


def _by_dog(bookings: List[dict]) -> List[dict]:
    return sorted(bookings, key=lambda b: ((b.get("dog_name") or "").lower(), b["id"]))


async def session_bookings(g: dict, booking_id: str) -> List[dict]:
    """Every booking row of the session `booking_id` is part of."""
    found = await _bookings(g, {"id": booking_id, "service_type": PHOTO}, 1)
    if not found:
        raise HTTPException(status_code=404, detail="Photography session not found.")
    first = found[0]
    if not first.get("group_id"):
        return [first]
    return _by_dog(await _bookings(g, {"group_id": first["group_id"], "service_type": PHOTO}, 50))


async def bookings_by_key(g: dict, keys: List[str]) -> Dict[str, List[dict]]:
    """The booking rows of each session key."""
    keys = [k for k in dict.fromkeys(keys) if k]
    if not keys:
        return {}
    rows = await _bookings(g, {"service_type": PHOTO, "$or": [{"id": {"$in": keys}}, {"group_id": {"$in": keys}}]})
    out: Dict[str, List[dict]] = {}
    for b in rows:
        out.setdefault(key_of(b), []).append(b)
    return {k: _by_dog(v) for k, v in out.items() if k in keys}


async def _today(g: dict) -> str:
    return g["business_today"]().isoformat()


async def _load(g: dict, booking_id: str) -> tuple:
    db = g["db"]
    bookings = await session_bookings(g, booking_id)
    row = await db.photo_sessions.find_one({"session_key": key_of(bookings[0])}, {"_id": 0})
    service_id = lead_of(bookings).get("service_id")
    service = await db.services.find_one({"id": service_id}, {"_id": 0}) if service_id else None
    return bookings, row, service, await studio_settings.live_config(g)


async def detail(g: dict, booking_id: str) -> dict:
    db = g["db"]
    bookings, row, service, cfg = await _load(g, booking_id)
    count = await db.photo_galleries.count_documents({"session_key": key_of(bookings[0])})
    return view(bookings, row, service=service, cfg=cfg, today=await _today(g), gallery_count=count, detail=True)


async def _views(g: dict, bookings: List[dict]) -> List[dict]:
    """One summary per session for a set of booking rows, soonest first."""
    db = g["db"]
    groups: Dict[str, List[dict]] = {}
    for b in bookings:
        groups.setdefault(key_of(b), []).append(b)
    if not groups:
        return []
    keys = list(groups)
    rows = {r["session_key"]: r for r in await db.photo_sessions.find(
        {"session_key": {"$in": keys}}, {"_id": 0, "timeline": 0}).to_list(len(keys))}
    service_ids = list({b.get("service_id") for b in bookings if b.get("service_id")})
    services = {s["id"]: s for s in await db.services.find({"id": {"$in": service_ids}}, {"_id": 0}).to_list(len(service_ids) or 1)}
    counts: Dict[str, int] = {}
    async for gal in db.photo_galleries.find({"session_key": {"$in": keys}}, {"_id": 0, "session_key": 1}):
        counts[gal["session_key"]] = counts.get(gal["session_key"], 0) + 1
    cfg, today = await studio_settings.live_config(g), await _today(g)
    out = []
    for key, group in groups.items():
        group = _by_dog(group)
        out.append(view(group, rows.get(key), service=services.get(lead_of(group).get("service_id")),
                        cfg=cfg, today=today, gallery_count=counts.get(key, 0)))
    return sorted(out, key=lambda v: (v["date"] or "", v["time"] or "", v["session_key"]))


def _day(raw: Any, what: str) -> str:
    try:
        return date.fromisoformat(str(raw or "")[:10]).isoformat()
    except ValueError:
        raise HTTPException(status_code=400, detail=f"{what} must be a date like 2026-12-31.")


async def listing(g: dict, start: str, end: str) -> List[dict]:
    """Every session between two dates (both included)."""
    start, end = _day(start, "The first day"), _day(end, "The last day")
    if end < start:
        raise HTTPException(status_code=400, detail="The last day can't be before the first day.")
    if (date.fromisoformat(end) - date.fromisoformat(start)).days > MAX_WINDOW_DAYS:
        raise HTTPException(status_code=400, detail="Please look at a year or less at a time.")
    return await _views(g, await _bookings(g, {"service_type": PHOTO, "date": {"$gte": start, "$lte": end}}))


async def production(g: dict) -> List[dict]:
    """Sessions that were photographed and whose gallery is not with the
    customer yet: the editing queue and the gallery queue."""
    db = g["db"]
    staged = await db.photo_sessions.find({"stage": {"$in": list(IN_PRODUCTION)}}, {"_id": 0, "session_key": 1}).to_list(3000)
    by_key = await bookings_by_key(g, [r["session_key"] for r in staged])
    rows = [b for group in by_key.values() for b in group]
    # A shoot that was checked out but that nobody has staged yet is waiting to be edited too.
    since = (g["business_today"]() - timedelta(days=RECENT_DAYS)).isoformat()
    seen = {b["id"] for b in rows}
    for b in await _bookings(g, {"service_type": PHOTO, "status": "completed", "date": {"$gte": since}}):
        if b["id"] not in seen:
            rows.append(b)
    # A group is one session: bring in its other dogs' rows so the session is whole.
    missing = [key_of(b) for b in rows if b.get("group_id")]
    if missing:
        have = {b["id"] for b in rows}
        for group in (await bookings_by_key(g, missing)).values():
            rows.extend(b for b in group if b["id"] not in have)
    return [v for v in await _views(g, rows) if v["status"] in IN_PRODUCTION]


# ───────────────────────────────────────────── writing

def _event(g: dict, user: Optional[dict], kind: str, detail_: Optional[dict] = None) -> dict:
    return {"at": g["now_iso"](), "by": (user or {}).get("id"), "by_name": _who(user), "kind": kind,
            "detail": detail_ or {}}


async def _write(g: dict, bookings: List[dict], changes: dict, event: Optional[dict], cfg: dict) -> None:
    """Save `changes` on the session's row, creating the row (with the
    studio's checklist) the first time anything is saved."""
    db, now = g["db"], g["now_iso"]()
    key = key_of(bookings[0])
    update: Dict[str, Any] = {
        "$set": {**changes, "updated_at": now},
        "$setOnInsert": {"id": str(uuid.uuid4()), "session_key": key, "created_at": now,
                         "checklist": default_checklist(cfg)},
    }
    if event:
        update["$push"] = {"timeline": {"$each": [event], "$slice": -TIMELINE_KEEP}}
    for attempt in (0, 1):
        try:
            await db.photo_sessions.update_one({"session_key": key}, update, upsert=True)
            return
        except DuplicateKeyError:   # two first saves at once: the second finds the row the first made
            if attempt:
                raise


def _refuse_closed(status: str) -> None:
    if status in CLOSED:
        what = "was marked a no-show" if status == "no_show" else "was cancelled"
        raise HTTPException(status_code=409, detail=f"This session {what}, so there is nothing to update.")


async def set_stage(g: dict, booking_id: str, stage: str, user: dict) -> dict:
    """Move a session to a stage, or (empty) back to following its booking."""
    db = g["db"]
    stage = str(stage or "").strip()
    if stage and stage not in STAGES:
        raise HTTPException(status_code=400, detail="That is not a photography status.")
    bookings, row, _service, cfg = await _load(g, booking_id)
    status = status_of(bookings, row, cfg["tracking_since"])
    _refuse_closed(status)
    if stage and status == "pending_confirmation":
        raise HTTPException(status_code=409, detail="This booking is still waiting to be confirmed. Confirm it first.")
    key = key_of(bookings[0])
    if stage == "gallery_uploaded" and not await db.photo_galleries.count_documents({"session_key": key}):
        raise HTTPException(status_code=409, detail="Add the gallery's link to this session first.")
    if stage == "gallery_delivered" and not await db.photo_galleries.count_documents({"session_key": key, "status": "published"}):
        raise HTTPException(status_code=409, detail="Publish a gallery to the customer first. That marks it delivered.")
    if stage != ((row or {}).get("stage") or ""):
        await _write(g, bookings, {"stage": stage, "stage_at": g["now_iso"](), "stage_by": _who(user)},
                     _event(g, user, "stage", {"from": status, "to": stage}), cfg)
    return await detail(g, booking_id)


async def move_forward(g: dict, bookings: List[dict], stage: str, user: Optional[dict], kind: str,
                       detail_: Optional[dict] = None) -> None:
    """Record something that happened to a session (a gallery added, a
    gallery published) and move the session up to `stage` if it is behind it.
    Never moves a session backwards."""
    db = g["db"]
    cfg = await studio_settings.live_config(g)
    row = await db.photo_sessions.find_one({"session_key": key_of(bookings[0])}, {"_id": 0, "stage": 1})
    status = status_of(bookings, row, cfg["tracking_since"])
    behind = status in LIFECYCLE and LIFECYCLE.index(status) < LIFECYCLE.index(stage)
    changes = {"stage": stage, "stage_at": g["now_iso"](), "stage_by": _who(user)} if behind else {}
    await _write(g, bookings, changes, _event(g, user, kind, detail_), cfg)


async def note(g: dict, bookings: List[dict], user: Optional[dict], kind: str, detail_: Optional[dict] = None) -> None:
    """Record something that happened to a session in its history, without moving it."""
    await _write(g, bookings, {}, _event(g, user, kind, detail_), await studio_settings.live_config(g))


async def gallery_taken_away(g: dict, bookings: List[dict], user: Optional[dict], kind: str,
                             detail_: Optional[dict] = None) -> None:
    """Record a gallery being unpublished or removed, and step the session
    back when its stage no longer holds: "delivered" needs a published
    gallery, "uploaded" needs a gallery (the same two rules `set_stage` asks)."""
    db = g["db"]
    key = key_of(bookings[0])
    cfg = await studio_settings.live_config(g)
    row = await db.photo_sessions.find_one({"session_key": key}, {"_id": 0, "stage": 1}) or {}
    total = await db.photo_galleries.count_documents({"session_key": key})
    published = await db.photo_galleries.count_documents({"session_key": key, "status": "published"})
    stage = row.get("stage") or ""
    back = stage
    if stage == "gallery_delivered" and not published:
        back = "gallery_uploaded"
    if back == "gallery_uploaded" and not total:
        back = "ready_for_upload"
    changes = {"stage": back, "stage_at": g["now_iso"](), "stage_by": _who(user)} if back != stage else {}
    await _write(g, bookings, changes, _event(g, user, kind, detail_), cfg)


async def save_notes(g: dict, booking_id: str, notes: str, user: dict) -> dict:
    bookings, _row, _service, cfg = await _load(g, booking_id)
    await _write(g, bookings, {"notes": str(notes or "").strip()}, _event(g, user, "notes"), cfg)
    return await detail(g, booking_id)


async def set_deadline(g: dict, booking_id: str, day: Optional[str], user: dict) -> dict:
    """Set the gallery's due date, or (empty) go back to the usual one."""
    bookings, row, _service, cfg = await _load(g, booking_id)
    _refuse_closed(status_of(bookings, row, cfg["tracking_since"]))
    due = _day(day, "The delivery date") if str(day or "").strip() else None
    await _write(g, bookings, {"deliver_by": due}, _event(g, user, "deadline", {"deliver_by": due}), cfg)
    return await detail(g, booking_id)


async def tick(g: dict, booking_id: str, item_key: str, done: bool, user: dict) -> dict:
    """Tick or untick one checklist step."""
    db = g["db"]
    bookings, row, _service, cfg = await _load(g, booking_id)
    if not isinstance((row or {}).get("checklist"), list):
        await _write(g, bookings, {}, None, cfg)   # the first tick: give the session its own copy of the checklist
    now = g["now_iso"]()
    res = await db.photo_sessions.update_one(
        {"session_key": key_of(bookings[0]), "checklist.key": str(item_key or "")},
        {"$set": {"checklist.$.done": bool(done), "checklist.$.done_at": now if done else None,
                  "checklist.$.done_by": _who(user) if done else None, "updated_at": now}})
    if not res.matched_count:
        raise HTTPException(status_code=404, detail="That step is not on this session's checklist.")
    return await detail(g, booking_id)
