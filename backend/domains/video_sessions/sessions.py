"""Video Help Sessions — a trainer and a client on a video call.

Owner request (2026-11-28): help a client over video, mostly for people who
are stuck with something at home. The call itself happens outside the app
(Google Meet, Zoom); the app books the time, shows the join link and keeps
the record.

A session is an ordinary row in `bookings`, so it is on the calendar, in the
client's history and in every backup. It is stored the way a Meet & Greet is
— `service_type: "other"` plus a flag, here `is_video_session` — so none of
the lesson, daycare or boarding code sees it as theirs:

  * it holds the operator's time (domains/bookings/time_pool.py), so a
    lesson, a grooming or a Meet & Greet can't be booked on top of it;
  * NO dog comes in. It is never checked in or checked out, and it is kept
    off the Care Board, the Kennel Board, the run sheet, Front Desk and End
    of Day. No vaccines, waiver or evaluation are asked for;
  * it is finished with "Session done", not a checkout.

Money never sits on the booking. `estimated_price`, `actual_price` and
`balance_due` stay 0, so the checkout, bill, tab, drawer and income code
(which all read those) have nothing to count, owe or refund. What a session
costs and how it was settled lives in its `video` record:

    video.price   the list price when it was booked
    video.free    staff made it free (needs the `pricing` permission)
    video.paid    the client paid for it online (the Shop order holds the
                  money and its income row — counted once, there)

A session is CONFIRMED when it is free or paid. Only a confirmed session
shows the client the join link, and only a confirmed one can be marked done.

A client books and pays in one go. Their booking is saved first, unpaid, so
the time is theirs while they are on the card page (`video.hold_until`).
The payment is a line on the Shop's one checkout
(domains/video_sessions/shop_line.py); when it lands the session becomes
paid. A booking never paid for stops holding its time when the hold runs
out, and is then deleted — nothing unpaid lingers on the calendar.

A missed session ("Client didn't join", pressed by staff — the call is
outside the app, so the app can't see who joined):

  * a PAID session gets ONE free new time, automatically. It stays booked,
    marked `video.needs_new_time`, until the client (or staff) picks one.
    Missed again, it is forfeited: closed, the payment kept;
  * a FREE session is simply closed as missed;
  * the owner can override either way — allow another new time, forfeit it
    now, or send it for a refund — and every override is recorded with who
    and why (`video.overrides`).

Moving a session ahead of time is not a miss and uses nothing up: a client
may move a confirmed session until the same notice a cancel needs; staff may
move one at any time (the trainer was sick, the internet was down).

The service itself ("Video Help Session") is a normal Settings → Services
row, created on first use, so its price and length are edited there. It is
flagged `video_session_only`: the ordinary booking screens never offer it.

Reads server helpers at call time through `g` (the test suite swaps
`server.db` per loop), the same way domains/bookings/pay_now.py does.
"""
from __future__ import annotations

import re
import uuid
import logging
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from fastapi import HTTPException

from domains.backup import deletion_log
from domains.bookings import guards as booking_guards
from domains.bookings import time_pool
from domains.bookings.blocks import BookingBlocked, pretty_date, pretty_time

SLUG = booking_guards.VIDEO_SESSION_ONLY_SLUG
NAME = "Video Help Session"
PRICE = 50.0
MINUTES = 60
STEP = 30                      # a start time every half hour
FLAG = time_pool.VIDEO_FLAG    # "is_video_session"
NOT_VIDEO = {FLAG: {"$ne": True}}
STAFF_DAY = (7 * 60, 21 * 60)  # staff may schedule any time 7 AM – 9 PM
JOIN_EARLY_MINUTES = 30        # the client sees the link this long before the start
JOIN_LATE_MINUTES = 60         # ...and this long after the session's end
HOLD_MINUTES = 15              # an unpaid client booking keeps its time this long to reach the card page
HOLD_PAST_CARD_PAGE_SECONDS = 600   # ...and, once there, this long past the card page's own expiry
DAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
# How long a client's video is kept after its session is over (or its
# question answered) — the owner's choice in Setup. Videos are big files and
# are not in the nightly backup (clips.py says why), so this is also how
# much disk they are allowed to take.
CLIP_KEEP_CHOICES = (30, 90, 180, 365)

_HHMM = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
_log = logging.getLogger(__name__)

# A client booking not yet paid for (staff only ever schedule free ones).
UNPAID = {"video.paid": {"$ne": True}, "video.free": {"$ne": True}}


def utc_in(seconds: int) -> str:
    """An instant `seconds` from now, written the way server.now_iso() writes one."""
    return (datetime.now(timezone.utc) + timedelta(seconds=int(seconds))).isoformat()


def _int(value, default: int, low: int, high: int) -> int:
    try:
        n = int(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(high, n))


def _label(total: int) -> str:
    return f"{total // 60:02d}:{total % 60:02d}"


def _who(user: Optional[dict]) -> str:
    u = user or {}
    return u.get("display_name") or u.get("name") or u.get("email") or ""


# ───────────────────────────────────────────── settings

def default_hours() -> dict:
    return {d: {"open": "10:00", "close": "16:00", "closed": d == "sunday"} for d in DAYS}


def default_settings() -> dict:
    """Settings → video_sessions. No join link yet, so nothing is offered to
    clients until the owner saves one."""
    return {"enabled": True, "join_url": "", "min_lead_hours": 12, "max_advance_days": 60, "hours": default_hours(),
            "clip_keep_days": CLIP_KEEP_CHOICES[0]}


def clean_keep_days(raw: Any) -> int:
    """One of the offered choices; anything else is the shortest."""
    try:
        days = int(raw)
    except (TypeError, ValueError):
        return CLIP_KEEP_CHOICES[0]
    return days if days in CLIP_KEEP_CHOICES else CLIP_KEEP_CHOICES[0]


def config(settings: Optional[dict]) -> dict:
    saved = (settings or {}).get("video_sessions")
    saved = saved if isinstance(saved, dict) else {}
    hours = saved.get("hours") if isinstance(saved.get("hours"), dict) else default_hours()
    return {
        "enabled": saved.get("enabled", True) is not False,
        "join_url": str(saved.get("join_url") or "").strip(),
        "min_lead_hours": _int(saved.get("min_lead_hours"), 12, 0, 24 * 30),
        "max_advance_days": _int(saved.get("max_advance_days"), 60, 1, 365),
        "hours": hours,
        "clip_keep_days": clean_keep_days(saved.get("clip_keep_days")),
        # Whether each session gets a Meet link of its own (Google connected:
        # meet.py). Not a saved setting; `live_config` fills it in.
        "own_links": False,
    }


async def live_config(g: dict, settings: Optional[dict] = None) -> dict:
    """`config`, plus whether Google is connected right now."""
    from domains.video_sessions import meet   # late: keeps this module importable on its own
    cfg = config(settings if settings is not None else await g["get_settings"]())
    cfg["own_links"] = await meet.connected(g)
    return cfg


def clean_join_url(raw: Optional[str]) -> str:
    """The saved call link: empty, or one https address with no spaces."""
    url = str(raw or "").strip()
    if not url:
        return ""
    if len(url) > 500 or re.search(r"\s", url) or not url.lower().startswith("https://") or len(url) < 12:
        raise HTTPException(status_code=400, detail="The call link must be a web address that starts with https:// "
                                                    "(for example a Google Meet or Zoom link).")
    return url


def clean_hours(raw: Any) -> dict:
    """One row per weekday, each a real open/close time or closed."""
    raw = raw if isinstance(raw, dict) else {}
    out = {}
    for day in DAYS:
        row = raw.get(day) if isinstance(raw.get(day), dict) else {}
        closed = bool(row.get("closed"))
        open_t, close_t = str(row.get("open") or "").strip(), str(row.get("close") or "").strip()
        if not closed:
            if not _HHMM.match(open_t) or not _HHMM.match(close_t):
                raise HTTPException(status_code=400, detail=f"Please set an opening and closing time for {day.title()}, or mark it closed.")
            if close_t <= open_t:
                raise HTTPException(status_code=400, detail=f"{day.title()}'s closing time must be after its opening time.")
        out[day] = {"open": open_t if _HHMM.match(open_t) else "10:00",
                    "close": close_t if _HHMM.match(close_t) else "16:00", "closed": closed}
    return out


async def save_settings(g: dict, body: dict) -> dict:
    """Validate and store Settings → video_sessions. Returns the saved config."""
    await g["get_settings"]()   # makes sure the settings row exists
    cfg = {
        "enabled": bool(body.get("enabled", True)),
        "join_url": clean_join_url(body.get("join_url")),
        "min_lead_hours": _int(body.get("min_lead_hours"), 12, 0, 24 * 30),
        "max_advance_days": _int(body.get("max_advance_days"), 60, 1, 365),
        "hours": clean_hours(body.get("hours")),
        "clip_keep_days": clean_keep_days(body.get("clip_keep_days")),
    }
    await g["db"].settings.update_one({"id": "global"}, {"$set": {"video_sessions": cfg}})
    return cfg


# ───────────────────────────────────────────── the service row

async def service(g: dict) -> dict:
    """The one catalog service every video session points at, created on
    first use (a fresh database and every test database has it without a
    setup step). An ordinary services row: its price and length are edited
    in Settings → Services."""
    db = g["db"]
    svc = await db.services.find_one({"slug": SLUG}, {"_id": 0})
    if not svc:
        doc = {
            "id": str(uuid.uuid4()), "slug": SLUG, "name": NAME,
            "description": "A one-hour video call with your trainer, from home.",
            "service_type": "other", "base_price": PRICE, "duration_minutes": MINUTES, "capacity_per_slot": 1,
            "color": "#a855f7", "icon": "fa-video", "active": True, "is_default": False, "is_addon": False,
            booking_guards.VIDEO_SESSION_ONLY: True, "created_at": g["now_iso"](),
        }
        # One atomic upsert: two first uses at once still make one row.
        await db.services.update_one({"slug": SLUG}, {"$setOnInsert": doc}, upsert=True)
        svc = await db.services.find_one({"slug": SLUG}, {"_id": 0})
    elif not svc.get(booking_guards.VIDEO_SESSION_ONLY):
        await db.services.update_one({"id": svc["id"]}, {"$set": {booking_guards.VIDEO_SESSION_ONLY: True}})
        svc[booking_guards.VIDEO_SESSION_ONLY] = True
    return svc


def price_of(svc: dict) -> float:
    try:
        return round(max(0.0, float(svc.get("base_price") or 0)), 2)
    except (TypeError, ValueError):
        return PRICE


def minutes_of(svc: dict) -> int:
    return _int(svc.get("duration_minutes"), MINUTES, 15, 240)


def open_to_clients(cfg: dict, svc: dict) -> bool:
    """Clients can book only once there is a call link to send them: the
    saved one, or one made per session (pass a `live_config`)."""
    return bool(cfg["enabled"] and (cfg["join_url"] or cfg.get("own_links")) and svc.get("active") is not False)


def link_of(booking: dict, saved_link: str) -> str:
    """The call link for THIS session: its own Meet link when it has one,
    else the link saved in Setup."""
    return str((booking.get("video") or {}).get("meet_url") or saved_link or "")


# ───────────────────────────────────────────── a session's state

def is_video(booking: Optional[dict]) -> bool:
    return bool((booking or {}).get(FLAG))


def confirmed(booking: dict) -> bool:
    v = booking.get("video") or {}
    return bool(v.get("free") or v.get("paid"))


FREE_NEW_TIMES = 1   # a missed paid session may be re-timed this many times at no charge


def new_times_left(booking: dict) -> int:
    """How many more misses this paid session can take before it is forfeited."""
    v = booking.get("video") or {}
    allowed = FREE_NEW_TIMES + int(v.get("extra_new_times") or 0)
    return max(0, allowed - int(v.get("missed_count") or 0))


def state_of(booking: dict) -> str:
    """done · forfeited · missed · cancelled · needs_new_time · confirmed · awaiting_payment"""
    status, v = booking.get("status"), booking.get("video") or {}
    if status == "completed":
        return "done"
    if status in ("cancelled", "rejected"):
        return "forfeited" if v.get("forfeited") else "missed" if v.get("missed_final") else "cancelled"
    if not confirmed(booking):
        return "awaiting_payment"
    return "needs_new_time" if v.get("needs_new_time") else "confirmed"


def _start(g: dict, booking: dict) -> Optional[datetime]:
    start = time_pool._hhmm(booking.get("time"))
    try:
        day = date.fromisoformat(str(booking.get("date") or "")[:10])
    except ValueError:
        return None
    if start is None:
        return None
    return datetime(day.year, day.month, day.day, start // 60, start % 60, tzinfo=g["BUSINESS_TZ"])


def joinable(booking: dict) -> bool:
    """Whether the client is given the call link: as soon as the session is
    confirmed and for as long as it is booked. (The confirmation email gives
    them the same link straight away, so holding it back in the portal until
    half an hour before only hid the one thing they came to find. The call's
    own waiting room is what stops anyone getting in early.) Never while it
    is unpaid, cancelled, done, or waiting for a new time after a miss."""
    return (booking.get("status") == "approved" and confirmed(booking)
            and not (booking.get("video") or {}).get("needs_new_time"))


def join_open(g: dict, booking: dict, now: Optional[datetime] = None) -> bool:
    """Whether it is TIME to join: from half an hour before the session until
    an hour after it. The screens use this to say "it's time", not to decide
    whether the link is shown (see `joinable`)."""
    if not joinable(booking):
        return False
    start = _start(g, booking)
    if start is None:
        return False
    now = now or datetime.now(g["BUSINESS_TZ"])
    end = start + timedelta(minutes=int(booking.get("duration_minutes") or MINUTES))
    return start - timedelta(minutes=JOIN_EARLY_MINUTES) <= now <= end + timedelta(minutes=JOIN_LATE_MINUTES)


def view(g: dict, booking: dict, *, join_url: str, staff: bool, now: Optional[datetime] = None) -> dict:
    """One session as a screen shows it. Staff always get the call link; the
    client gets it once the session is confirmed (`joinable`). `can_join`
    says whether it is time yet."""
    v = booking.get("video") or {}
    can_join = join_open(g, booking, now)
    join_url = link_of(booking, join_url)
    out = {
        "id": booking.get("id"), "date": booking.get("date"), "time": booking.get("time"),
        "date_label": pretty_date(booking.get("date")), "time_label": pretty_time(booking.get("time") or ""),
        "duration_minutes": int(booking.get("duration_minutes") or MINUTES),
        "dog_id": booking.get("dog_id"), "dog_name": booking.get("dog_name") or "",
        "status": booking.get("status"), "state": state_of(booking),
        "free": bool(v.get("free")), "paid": bool(v.get("paid")), "price": round(float(v.get("price") or 0), 2),
        "notes": booking.get("notes") or "",
        "can_join": can_join,
        "join_url": join_url if (join_url and (staff or joinable(booking))) else "",
        "needs_new_time": bool(v.get("needs_new_time")) and booking.get("status") == "approved",
        "missed_count": int(v.get("missed_count") or 0),
        # Before and after the call (domains/video_sessions/around_call.py).
        "has_clip": bool(v.get("clip_media_id")), "clip_filename": v.get("clip_filename") or "",
        "clip_size_bytes": int(v.get("clip_size_bytes") or 0),
        "summary": v.get("summary") or "",   # what the trainer wrote FOR the client
        # Money going back after a cancel: "" · sent · pending · manual (a person must do it).
        "refund_state": "sent" if v.get("refunded") else str((v.get("refund") or {}).get("state") or ""),
        "refund_amount": round(float((v.get("refund") or {}).get("amount") or 0), 2),
    }
    if staff:
        out.update({
            "staff_note": v.get("staff_note") or "", "notes_by_name": v.get("notes_by_name") or "",
            "homework_ids": list(v.get("homework_ids") or []),
            "client_id": booking.get("client_id"), "client_name": booking.get("client_name") or "",
            "free_reason": v.get("free_reason") or "", "booked_by": v.get("booked_by") or "",
            "done_at": v.get("done_at") or "", "done_by_name": v.get("done_by_name") or "",
            "new_times_left": new_times_left(booking) if v.get("paid") else 0,
            "missed": list(v.get("missed") or []), "overrides": list(v.get("overrides") or []),
            "has_started": has_started(g, booking, now),
            "own_link": bool(v.get("meet_url")),   # a Meet link made for this session alone
            # How it was paid: "online", or the way the money was taken in person.
            "paid_how": (v.get("paid_in_person") or {}).get("method") or ("online" if v.get("paid") else ""),
            # A payment split between ways: each part, for the row to say.
            "paid_parts": [{"method": p.get("method"), "amount": round(float(p.get("amount") or 0), 2)}
                           for p in ((v.get("paid_in_person") or {}).get("tenders") or [])],
            # The desk payment's receipt (view / print / email), when it has one.
            "receipt_id": (v.get("paid_in_person") or {}).get("receipt_id") or "",
            # A cancelled session paid in person: what staff still have to hand back.
            "owed_back": _owed_back(booking),
            # The card company is questioning a card-reader payment for this session.
            "dispute_status": str((v.get("dispute") or {}).get("status") or ""),
        })
    return out


def _owed_back(booking: dict) -> float:
    """What a person still has to hand back for a cancelled session paid in
    person (any card-reader part has already gone back to its card)."""
    v = booking.get("video") or {}
    stamp, refund = v.get("paid_in_person") or {}, v.get("refund") or {}
    waiting = booking.get("status") == "cancelled" and refund.get("state") == "manual"
    if not stamp or v.get("refunded") or not waiting:
        return 0.0
    return round(float(refund.get("amount") if refund.get("amount") is not None else stamp.get("amount") or 0), 2)


def has_started(g: dict, booking: dict, now: Optional[datetime] = None) -> bool:
    start = _start(g, booking)
    return bool(start) and start <= (now or datetime.now(g["BUSINESS_TZ"]))


# ───────────────────────────────────────────── open times

async def day_slots(g: dict, day: str, *, staff: bool, exclude_id: Optional[str] = None) -> dict:
    """The start times on `day` and whether each is free.

    Clients get the hours saved in Settings → video_sessions, minus closed
    dates, the notice rule and the how-far-ahead rule. Staff get every half
    hour from 7 AM to 9 PM with only the two hard rules: not in the past,
    and not on top of another appointment."""
    try:
        the_date = date.fromisoformat(str(day or "")[:10])
    except ValueError:
        raise BookingBlocked(400, "That date isn't valid. Please pick a date from the calendar.", code="invalid_date", action="pick_date")
    day = the_date.isoformat()
    await release_lapsed(g)
    settings = await g["get_settings"]()
    cfg, svc = await live_config(g, settings), await service(g)
    minutes = minutes_of(svc)
    out = {"date": day, "duration_minutes": minutes, "closed": True, "slots": []}
    now = datetime.now(g["BUSINESS_TZ"])
    if the_date < now.date():
        return out
    if staff:
        window, earliest = STAFF_DAY, now
    else:
        if not open_to_clients(cfg, svc):
            return {**out, "unavailable": True}
        if day in set(settings.get("closed_dates") or []) or (the_date - now.date()).days > cfg["max_advance_days"]:
            return out
        row = cfg["hours"].get(DAYS[the_date.weekday()]) or {}
        open_min, close_min = time_pool._hhmm(row.get("open")), time_pool._hhmm(row.get("close"))
        if row.get("closed", True) or open_min is None or close_min is None or close_min <= open_min:
            return out
        window, earliest = (open_min, close_min), now + timedelta(hours=cfg["min_lead_hours"])
    taken = await time_pool.appointments(g["db"], day, settings=settings, default_minutes=g["_get_default_duration"],
                                         exclude_id=exclude_id)
    overlaps = g["_slot_overlaps"]
    slots: List[Dict[str, Any]] = []
    for start in range(window[0], window[1], STEP):
        if start + minutes > window[1]:
            continue
        at = datetime(the_date.year, the_date.month, the_date.day, start // 60, start % 60, tzinfo=g["BUSINESS_TZ"])
        free = at > earliest and not any(overlaps(start, minutes, b["start"], b["minutes"]) for b in taken)
        slots.append({"time": _label(start), "available": bool(free)})
    return {**out, "closed": False, "slots": slots}


async def _assert_free(g: dict, day: str, when: str, *, staff: bool, exclude_id: Optional[str] = None) -> None:
    """Refuse a time the grid would not offer. Run while the day's lease is held."""
    grid = await day_slots(g, day, staff=staff, exclude_id=exclude_id)
    if grid.get("unavailable"):
        raise BookingBlocked(409, "Video sessions can't be booked online right now. Please message us and we'll set one up.",
                             code="service_not_online", action="contact_us")
    slot = next((s for s in grid["slots"] if s["time"] == when), None)
    if slot is None:
        raise BookingBlocked(409, f"{pretty_time(when) or 'That time'} isn't open for a video session on {pretty_date(day)}. "
                                  "Please pick another time.", code="outside_hours", action="pick_time")
    if not slot["available"]:
        raise BookingBlocked(409, f"{pretty_time(when)} on {pretty_date(day)} has just been taken or has passed. "
                                  "Please pick another time.", code="slot_taken", action="pick_time")


# ───────────────────────────────────────────── holds that ran out

async def release_lapsed(g: dict) -> int:
    """Delete client bookings that were never paid for and whose hold ran
    out. They already stopped holding their time (time_pool); this takes
    them off the lists. A payment that somehow lands afterwards finds no
    booking and sends its order to "needs attention" for a refund."""
    # Through the deletion log, like every hard delete of a backed-up row: a merge
    # restore from a backup taken while the hold existed must not bring it back.
    return await deletion_log.delete_many(
        g["db"], "bookings",
        {FLAG: True, "status": "approved", **UNPAID,
         "video.hold_until": {"$type": "string", "$lte": datetime.now(timezone.utc).isoformat()}})


# ───────────────────────────────────────────── booking one

async def _client_and_dog(g: dict, client_id: str, dog_id: str) -> tuple:
    db = g["db"]
    client = await db.clients.find_one({"id": client_id}, {"_id": 0}) if client_id else None
    if not client:
        raise HTTPException(status_code=404, detail="That client wasn't found.")
    dog = await db.dogs.find_one({"id": dog_id}, {"_id": 0}) if dog_id else None
    if not dog or dog.get("owner_id") != client["id"]:
        raise HTTPException(status_code=404, detail="That dog wasn't found on this client's account.")
    await booking_guards.refuse_archived_dog(db, dog_id=dog["id"], client_id=client["id"])
    return client, dog


async def create(g: dict, *, client_id: str, dog_id: str, day: str, when: str, video: dict,
                 notes: str = "", staff: bool) -> dict:
    """Book one session: the time is checked and the row saved under the
    day's shared lease, so two people can't take the same time."""
    when = str(when or "").strip()
    if not _HHMM.match(when):
        raise BookingBlocked(400, "Please pick a time for the video session.", code="time_required", action="pick_time")
    client, dog = await _client_and_dog(g, client_id, dog_id)
    svc = await service(g)
    try:
        day = date.fromisoformat(str(day or "")[:10]).isoformat()
    except ValueError:
        raise BookingBlocked(400, "That date isn't valid. Please pick a date from the calendar.", code="invalid_date", action="pick_date")
    booking_id = str(uuid.uuid4())
    doc = {
        "id": booking_id,
        "dog_id": dog["id"], "dog_name": dog.get("name") or "",
        "client_id": client["id"], "client_name": client.get("name") or "",
        "date": day, "end_date": None, "time": when, "duration_minutes": minutes_of(svc),
        "service_type": "other", "service_id": svc["id"], "service_name": svc.get("name") or NAME,
        "status": "approved", "notes": str(notes or "").strip()[:1000],
        "kennel": "", "dropoff_time": "", "pickup_time": "", "created_at": g["now_iso"](),
        # No money on the booking itself — see this module's docstring.
        "cost": 0, "credit_units_required": 0, "credits_deducted": 0, "estimated_price": 0.0, "balance_due": 0.0,
        "group_id": None,
        FLAG: True,
        "video": {"price": price_of(svc), "free": False, "paid": False, "missed_count": 0, "chain_id": booking_id, **video},
    }
    async with time_pool.lease(day, g["_acquire_capacity_locks"], g["_release_capacity_locks"]):
        await _assert_free(g, day, when, staff=staff)
        await g["db"].bookings.insert_one(dict(doc))
    return doc


async def schedule_free(g: dict, *, client_id: str, dog_id: str, day: str, when: str, reason: str,
                        notes: str, user: dict) -> dict:
    """Staff schedule a session at no charge (the caller has checked the
    `pricing` permission)."""
    booking = await create(
        g, client_id=client_id, dog_id=dog_id, day=day, when=when, notes=notes, staff=True,
        video={"free": True, "free_reason": str(reason or "").strip()[:300], "free_by": user.get("id"),
               "free_by_name": _who(user), "free_at": g["now_iso"](), "booked_by": "staff",
               "scheduled_by": user.get("id"), "scheduled_by_name": _who(user)})
    return await send_confirmation(g, booking)


async def book_as_client(g: dict, user: dict, *, dog_id: str, day: str, when: str, notes: str = "") -> dict:
    """A client books a session for their own dog. It is saved unpaid with a
    short hold on its time; paying (the Shop checkout) is what confirms it.
    When the price is $0 there is nothing to pay and it is confirmed here."""
    client_id = user.get("client_id")
    if user.get("role") != "client" or not client_id:
        raise HTTPException(status_code=403, detail="Client account required")
    settings = await g["get_settings"]()
    cfg, svc = await live_config(g, settings), await service(g)
    if not open_to_clients(cfg, svc):
        raise BookingBlocked(409, "Video sessions can't be booked online right now. Please message us and we'll set one up.",
                             code="service_not_online", action="contact_us")
    client = await g["db"].clients.find_one({"id": client_id}, {"_id": 0, "client_status": 1})
    if (client or {}).get("client_status") == "rejected":
        raise BookingBlocked(400, "Online booking isn't available for your account. Please contact Sit Happens if you have questions.",
                             code="account_not_eligible", action="contact_us")
    # One unpaid booking at a time: picking a new time lets the old one go.
    await deletion_log.delete_many(g["db"], "bookings", {FLAG: True, "client_id": client_id, "status": "approved", **UNPAID})
    if price_of(svc) <= 0:
        video = {"booked_by": "client", "free": True, "free_reason": "No charge", "free_at": g["now_iso"]()}
    else:
        video = {"booked_by": "client", "hold_until": utc_in(HOLD_MINUTES * 60)}
    booking = await create(g, client_id=client_id, dog_id=dog_id, day=day, when=when, notes=notes, staff=False, video=video)
    if confirmed(booking):
        booking = await send_confirmation(g, booking)
    return booking


async def ensure_link(g: dict, booking: dict) -> dict:
    """Give a confirmed session a Meet link of its own, if Google is
    connected and it has none yet (meet.py). Returns the booking as it now
    is. Never raises: without a link of its own the session simply uses the
    one saved in Setup."""
    v = booking.get("video") or {}
    if v.get("meet_url") or booking.get("status") != "approved" or not confirmed(booking):
        return booking
    try:
        from domains.video_sessions import meet   # late: keeps this module importable on its own
        made = await meet.link_for_session(g, booking)
        if not made:
            return booking
        fields = {"meet_url": made["url"], "meet_space": made["space"], "meet_made_at": g["now_iso"]()}
        res = await g["db"].bookings.update_one(
            {"id": booking["id"], FLAG: True, "video.meet_url": {"$exists": False}},
            {"$set": {f"video.{k}": val for k, val in fields.items()}})
        if res.matched_count != 1:   # another request gave it one first: use that
            saved = await g["db"].bookings.find_one({"id": booking["id"]}, {"_id": 0, "video": 1})
            fields = {k: ((saved or {}).get("video") or {}).get(k) for k in fields}
        return {**booking, "video": {**v, **{k: val for k, val in fields.items() if val}}}
    except Exception as exc:
        _log.warning("could not give video session %s its own call link: %s", booking.get("id"), exc)
        return booking


async def send_confirmation(g: dict, booking: dict) -> dict:
    """A session is confirmed (scheduled free, paid, or moved): give it its
    own call link if Google is connected, then send the booking-confirmed
    email with the link in it. Returns the booking as it now is. Never
    fails the booking."""
    booking = await ensure_link(g, booking)
    try:
        client = await g["db"].clients.find_one({"id": booking.get("client_id")}, {"_id": 0})
        if client and client.get("email"):
            cfg = config(await g["get_settings"]())
            await g["notify_client_booking_approved"]({**booking, "video_join_url": link_of(booking, cfg["join_url"])}, client)
    except Exception as exc:
        _log.warning("video session confirmation email failed for %s: %s", booking.get("id"), exc)
    return booking


# ───────────────────────────────────────────── finishing one

async def get(g: dict, booking_id: str) -> dict:
    booking = await g["db"].bookings.find_one({"id": booking_id, FLAG: True}, {"_id": 0})
    if not booking:
        raise HTTPException(status_code=404, detail="That video session wasn't found.")
    return booking


async def mark_done(g: dict, booking_id: str, user: dict) -> dict:
    """"Session done": the call happened. Closes the session without a
    checkout — nothing is charged, owed or counted as income here."""
    booking = await get(g, booking_id)
    if booking.get("status") == "completed":
        return booking   # a second press changes nothing
    if booking.get("status") != "approved":
        raise HTTPException(status_code=409, detail="This video session was cancelled, so it can't be marked done.")
    if not confirmed(booking):
        raise HTTPException(status_code=409, detail="This video session hasn't been paid for yet. Take payment for it, "
                                                    "or ask the client to pay online.")
    today = g["business_today"]().isoformat()
    if str(booking.get("date") or "") > today:
        raise HTTPException(status_code=409, detail=f"This video session is on {pretty_date(booking.get('date'))}. "
                                                    "It can be marked done on the day.")
    v = booking.get("video") or {}
    res = await g["db"].bookings.update_one(
        {"id": booking_id, FLAG: True, "status": "approved"},
        {"$set": {"status": "completed", "actual_price": 0.0, "payment_status": "comped" if v.get("free") else "paid",
                  "video.done_at": g["now_iso"](), "video.done_by": user.get("id"), "video.done_by_name": _who(user)},
         "$unset": {"video.needs_new_time": ""}})   # "didn't join" pressed by mistake: done settles it
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="This video session just changed. Refresh and try again.")
    return await get(g, booking_id)


async def cancel(g: dict, booking_id: str, user: dict, *, forfeit: bool = False) -> dict:
    """Cancel a session. Every Cancel button reaches here (server
    `cancel_booking` hands video sessions over), because the ordinary cancel
    counts a client's notice from the day's opening time and can add a
    cancellation charge to the tab — a session's notice is counted from the
    call itself, and it is never charged."""
    booking = await get(g, booking_id)
    is_client = user.get("role") == "client"
    if is_client and booking.get("client_id") != user.get("client_id"):
        raise HTTPException(status_code=403, detail="Not allowed")
    if forfeit:
        raise HTTPException(status_code=409, detail="A video session has no cancellation charge. Cancel it without a charge.")
    done = {"ok": True, "forfeit": False, "cancellation_fee": 0}
    if booking.get("status") in ("cancelled", "rejected"):
        return done
    if booking.get("status") != "approved":
        raise HTTPException(status_code=409, detail="This video session is already done, so it can't be cancelled.")
    if not confirmed(booking):
        # Never paid for: it was only a hold on a time. Let it go, no notice needed.
        await deletion_log.delete_one(g["db"], "bookings", {"id": booking_id, FLAG: True, "status": "approved", **UNPAID})
        return done
    if is_client:
        if (booking.get("video") or {}).get("needs_new_time"):
            raise BookingBlocked(409, "This session was missed, so it can't be cancelled here. Pick a new time for it at no "
                                      "charge, or message us.", code="video_missed", action="contact_us")
        cutoff, start = await _client_notice(g, booking)
        if start and start - datetime.now(g["BUSINESS_TZ"]) < timedelta(hours=cutoff):
            raise booking_guards.cancel_cutoff_block(cutoff, start)
    res = await g["db"].bookings.update_one(
        {"id": booking_id, FLAG: True, "status": "approved"},
        {"$set": {"status": "cancelled", "cancelled_at": g["now_iso"](), "video.cancelled_by": user.get("id"),
                  "video.cancelled_by_role": "client" if is_client else "staff"}})
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="This video session just changed. Refresh and try again.")
    if (booking.get("video") or {}).get("paid"):
        done["refund"] = await money_back(g, booking, user)   # tells the screen how the refund went
    return done


async def money_back(g: dict, booking: dict, user: dict, why: str = "") -> dict:
    """A paid session was cancelled: get the money back to the client.
    Paid online, or on the card reader → refunded to the card by itself
    (shop_line, in_person). Paid in person any other way → the app can't
    hand cash back, so staff are shown that they must (in_person). Returns {"state": sent|pending|manual|none, "amount", …}."""
    from domains.video_sessions import in_person, shop_line   # late: both import this module
    if (booking.get("video") or {}).get("paid_in_person"):
        return await in_person.on_cancelled(g, booking, user)
    return await shop_line.refund_cancelled(g, booking, user, why=why)


async def _client_notice(g: dict, booking: dict) -> tuple:
    """(hours of notice a client must give to cancel or move it, when it starts)."""
    settings = await g["get_settings"]()
    cutoff = _int((settings.get("booking_rules") or {}).get("cancellation_cutoff_hours"), 24, 0, 24 * 60)
    return cutoff, _start(g, booking)


# ───────────────────────────────────────────── missed, moved, overridden

async def mark_missed(g: dict, booking_id: str, user: dict) -> dict:
    """"Client didn't join". A paid session gets its free new time (or is
    forfeited once those are used up); a free one is closed as missed."""
    booking = await get(g, booking_id)
    v = booking.get("video") or {}
    if booking.get("status") != "approved":
        raise HTTPException(status_code=409, detail="This video session is already closed.")
    if not confirmed(booking):
        raise HTTPException(status_code=409, detail="This video session was never paid for, so there is nothing to mark missed.")
    if v.get("needs_new_time"):
        return booking   # already marked: a second press changes nothing
    if not has_started(g, booking):
        raise HTTPException(status_code=409, detail="This video session hasn't started yet. It can be marked missed once its time has come.")
    stamp = {"date": booking.get("date"), "time": booking.get("time"), "at": g["now_iso"](),
             "by": user.get("id"), "by_name": _who(user)}
    guard = {"id": booking_id, FLAG: True, "status": "approved", "date": booking.get("date"), "time": booking.get("time"),
             "video.needs_new_time": {"$ne": True}}
    if v.get("free"):
        update = {"$set": {"status": "cancelled", "cancelled_at": stamp["at"], "no_show": True, "video.missed_final": True},
                  "$push": {"video.missed": stamp}, "$inc": {"video.missed_count": 1}}
    elif new_times_left(booking) > 0:
        update = {"$set": {"video.needs_new_time": True}, "$push": {"video.missed": stamp}, "$inc": {"video.missed_count": 1}}
    else:
        update = {"$set": {"status": "cancelled", "cancelled_at": stamp["at"], "no_show": True, "video.forfeited": True,
                           "video.forfeited_at": stamp["at"]},
                  "$push": {"video.missed": stamp}, "$inc": {"video.missed_count": 1}}
    res = await g["db"].bookings.update_one(guard, update)
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="This video session just changed. Refresh and try again.")
    after = await get(g, booking_id)
    if state_of(after) == "needs_new_time":
        await _send_missed_email(g, after, stamp)
    return after


async def _send_missed_email(g: dict, booking: dict, missed: dict) -> None:
    try:
        client = await g["db"].clients.find_one({"id": booking.get("client_id")}, {"_id": 0})
        if client and client.get("email"):
            await g["email_service"].notify_client_video_session_missed({**booking, "date": missed["date"], "time": missed["time"]}, client)
    except Exception as exc:
        _log.warning("video session missed email failed for %s: %s", booking.get("id"), exc)


async def move(g: dict, booking_id: str, user: dict, *, day: str, when: str) -> dict:
    """Give a session a new day and time. Never a miss, never a charge.

    A client may move their own confirmed session until the notice a cancel
    needs — or at any time when it is waiting for a new time after a miss —
    and only onto a time the booking screen offers. Staff may move any
    session still booked, onto any free time."""
    booking = await get(g, booking_id)
    is_client = user.get("role") == "client"
    v = booking.get("video") or {}
    if is_client and booking.get("client_id") != user.get("client_id"):
        raise HTTPException(status_code=403, detail="Not allowed")
    if booking.get("status") != "approved":
        raise HTTPException(status_code=409, detail="This video session is closed, so it can't be moved.")
    if not confirmed(booking):
        raise HTTPException(status_code=409, detail="This video session isn't paid for yet. Pay for it first, or book a new time.")
    when = str(when or "").strip()
    if not _HHMM.match(when):
        raise BookingBlocked(400, "Please pick a time for the video session.", code="time_required", action="pick_time")
    try:
        day = date.fromisoformat(str(day or "")[:10]).isoformat()
    except ValueError:
        raise BookingBlocked(400, "That date isn't valid. Please pick a date from the calendar.", code="invalid_date", action="pick_date")
    if day == booking.get("date") and when == booking.get("time") and not v.get("needs_new_time"):
        return booking
    if is_client and not v.get("needs_new_time"):
        cutoff, start = await _client_notice(g, booking)
        if start and start - datetime.now(g["BUSINESS_TZ"]) < timedelta(hours=cutoff):
            raise BookingBlocked(
                409, f"Video sessions can be moved online until {cutoff} hours before they start, so this one can't be moved "
                     "here. Please message us and we'll help.", code="move_cutoff", action="contact_us")
    await booking_guards.refuse_archived_dog(g["db"], dog_id=booking.get("dog_id"), client_id=booking.get("client_id"))
    moved = {"from_date": booking.get("date"), "from_time": booking.get("time"), "to_date": day, "to_time": when,
             "at": g["now_iso"](), "by": user.get("id"), "by_role": "client" if is_client else "staff",
             "after_miss": bool(v.get("needs_new_time"))}
    async with time_pool.lease(day, g["_acquire_capacity_locks"], g["_release_capacity_locks"]):
        await _assert_free(g, day, when, staff=not is_client, exclude_id=booking_id)
        res = await g["db"].bookings.update_one(
            {"id": booking_id, FLAG: True, "status": "approved", "date": booking.get("date"), "time": booking.get("time")},
            {"$set": {"date": day, "time": when}, "$unset": {"video.needs_new_time": ""}, "$push": {"video.moves": moved}})
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="This video session just changed. Refresh and try again.")
    after = await get(g, booking_id)
    return await send_confirmation(g, after)


OVERRIDES = ("allow_new_time", "forfeit", "refund")


async def override(g: dict, booking_id: str, user: dict, *, action: str, reason: str) -> dict:
    """The owner's call on a missed session, recorded with who and why
    (the caller has checked the `pricing` permission):

      allow_new_time  one more free new time — also reopens a session that
                      was forfeited or closed as missed
      forfeit         close it now and keep the payment (no new time)
      refund          close it and send the payment back to the card
    """
    if action not in OVERRIDES:
        raise HTTPException(status_code=400, detail="Unknown override.")
    reason = str(reason or "").strip()[:300]
    if not reason:
        raise HTTPException(status_code=400, detail="Please say why, so the record explains the decision.")
    booking = await get(g, booking_id)
    v, status = booking.get("video") or {}, booking.get("status")
    if status == "completed":
        raise HTTPException(status_code=409, detail="This video session is done, so there is nothing to override.")
    if not confirmed(booking):
        raise HTTPException(status_code=409, detail="This video session was never paid for or made free.")
    if v.get("refunded"):
        raise HTTPException(status_code=409, detail="This video session has already been refunded.")
    entry = {"action": action, "reason": reason, "at": g["now_iso"](), "by": user.get("id"), "by_name": _who(user)}
    closed = status in ("cancelled", "rejected")
    guard = {"id": booking_id, FLAG: True, "status": status}
    if action == "allow_new_time":
        if not (v.get("forfeited") or v.get("missed_final") or v.get("needs_new_time")):
            raise HTTPException(status_code=409, detail="This video session hasn't been missed, so it needs no extra new time. Use Move to change its time.")
        if v.get("needs_new_time"):
            update = {"$inc": {"video.extra_new_times": 1}}   # already waiting for a new time: one more in reserve
        else:
            update = {"$set": {"status": "approved", "video.needs_new_time": True, "no_show": False},
                      "$unset": {"video.forfeited": "", "video.forfeited_at": "", "video.missed_final": "", "cancelled_at": ""},
                      "$inc": {"video.extra_new_times": 1}}
    elif action == "forfeit":
        if closed:
            raise HTTPException(status_code=409, detail="This video session is already closed.")
        if not v.get("paid"):
            raise HTTPException(status_code=409, detail="A free session has no payment to keep. Cancel it instead.")
        update = {"$set": {"status": "cancelled", "cancelled_at": entry["at"], "video.forfeited": True, "video.forfeited_at": entry["at"]},
                  "$unset": {"video.needs_new_time": ""}}
    else:   # refund
        if not v.get("paid"):
            raise HTTPException(status_code=409, detail="This video session was free, so there is nothing to refund.")
        update = {"$set": {"status": "cancelled", "video.refund_requested": entry["at"],
                           **({} if closed else {"cancelled_at": entry["at"]})},
                  "$unset": {"video.needs_new_time": ""}}
    update.setdefault("$push", {})["video.overrides"] = entry
    res = await g["db"].bookings.update_one(guard, update)
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="This video session just changed. Refresh and try again.")
    after = await get(g, booking_id)
    if action == "refund":
        await money_back(g, after, user, why=f"The owner chose to refund it: {reason}")
        after = await get(g, booking_id)   # now carries how the refund went
    return after


# ───────────────────────────────────────────── lists

async def staff_list(g: dict) -> dict:
    """Everything staff act on: every session still booked (whatever its
    date — one that was never marked done stays in front of them) and the
    last 30 days of finished or cancelled ones."""
    await release_lapsed(g)
    today = g["business_today"]().isoformat()
    since = (g["business_today"]() - timedelta(days=30)).isoformat()
    cfg = await live_config(g)
    rows = await g["db"].bookings.find(
        {FLAG: True, "$or": [{"status": "approved"}, {"date": {"$gte": since}}]}, {"_id": 0},
    ).sort([("date", 1), ("time", 1)]).to_list(None)
    now = datetime.now(g["BUSINESS_TZ"])
    from domains.video_sessions import around_call, clips   # late: both import this module
    try:
        await clips.prune(g)   # unfinished uploads, and clips of sessions long over
    except Exception as exc:
        _log.warning("video clip clean-up failed: %s", exc)
    titles = await around_call.homework_titles(g, rows)
    sessions = []
    for b in rows:
        s = view(g, b, join_url=cfg["join_url"], staff=True, now=now)
        s["practice"] = around_call.homework_of(b, titles)
        sessions.append(s)
    for s in sessions:
        live = s["status"] == "approved"
        s["bucket"] = ("waiting" if s["needs_new_time"] else
                       "past" if s["date"] < today else "today" if s["date"] == today else "upcoming") if live else "finished"
    return {"today": today, "join_url": cfg["join_url"], "own_links": cfg["own_links"], "sessions": sessions}


async def client_list(g: dict, client_id: str) -> List[dict]:
    """A client's own sessions from today on."""
    await release_lapsed(g)
    today = g["business_today"]().isoformat()
    cfg = config(await g["get_settings"]())
    rows = await g["db"].bookings.find(
        {FLAG: True, "client_id": client_id, "status": "approved",
         "$or": [{"date": {"$gte": today}}, {"video.needs_new_time": True}]}, {"_id": 0},
    ).sort([("date", 1), ("time", 1)]).to_list(None)
    now = datetime.now(g["BUSINESS_TZ"])
    cutoff = _int(((await g["get_settings"]()).get("booking_rules") or {}).get("cancellation_cutoff_hours"), 24, 0, 24 * 60)
    out = []
    for b in rows:
        s = view(g, b, join_url=cfg["join_url"], staff=False, now=now)
        start = _start(g, b)
        # Whether "Move" will be accepted: after a miss, or with enough notice.
        s["can_move"] = s["state"] == "needs_new_time" or (
            s["state"] == "confirmed" and bool(start) and start - now >= timedelta(hours=cutoff))
        out.append(s)
    return out
