"""Daily automation jobs.

These run from `scheduler.py` — an in-process tick loop (one worker holds a
Mongo lease) that calls `maybe_run_daily` every minute; the first tick at or
after `DAILY_JOBS_MIN_HOUR` local time runs the day's jobs. `GET
/dashboard/stats` still calls it as a belt-and-braces fallback. Day-gated
jobs (Monday / Sunday digests, monthly P&L, birthdays) carry catch-up
windows, so a day the process was down is late, not lost.

Each job is fully idempotent on its own (de-duped by `notification_log`
keys), so running them twice is always safe.
"""
from __future__ import annotations

import asyncio
import logging
import os
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict
from zoneinfo import ZoneInfo

import email_service
import trophy_service
from domains.clients.archive import gone as _gone, not_gone as _not_gone
from domains.school.removal import open_course_practice

logger = logging.getLogger(__name__)

# Sprint 110bg — Business timezone (US Eastern). Used for "today" semantics
# so daily emails / birthday job / archive cutover all happen relative to the
# operator's wall clock, not UTC.
BUSINESS_TZ = ZoneInfo("America/New_York")
# Jobs run on the first scheduler tick at/after this local hour (emails
# should not go out at midnight just because the day rolled over).
DAILY_JOBS_MIN_HOUR = int(os.environ.get("DAILY_JOBS_MIN_HOUR", "7"))
# The Sunday step recap waits until this hour (business time), so Sunday's practice is in it (audit #87).
SUNDAY_RECAP_HOUR = int(os.environ.get("SUNDAY_RECAP_HOUR", "20"))


def _business_now() -> datetime:
    return datetime.now(BUSINESS_TZ)
# How many days back a missed birthday is still greeted.
BIRTHDAY_CATCHUP_DAYS = int(os.environ.get("BIRTHDAY_CATCHUP_DAYS", "3"))


def _today_local() -> date:
    return datetime.now(BUSINESS_TZ).date()


VACCINE_NUDGE_DAYS = 30
VACCINE_FIELDS = (("rabies", "Rabies"), ("bordetella", "Bordetella"), ("dhpp", "DHPP"))


def _today_iso() -> str:
    return _today_local().isoformat()


# ── School Practice rows ──────────────────────────────────────────────────
# School Practice lives in `homework` too (one row per lesson, owned by the
# enrollment), but it is section-based, NOT a daily tracker: the client logs
# a session per day into section_logs and the row only completes at the end.
# Every job here used to filter on `daily_tracker: True`, which excluded
# School students from reminders, digests and the trainer's Monday leaders
# entirely. These helpers give the jobs a School-aware view of a row.
SCHOOL_PRACTICE_MATCH: Dict[str, Any] = {
    "$or": [
        {"school_enrollment_id": {"$nin": [None, ""]}},
        {"school_enrollment_record_id": {"$nin": [None, ""]}},
    ],
}
PRACTICE_ROW_MATCH: Dict[str, Any] = {"$or": [{"daily_tracker": True}, SCHOOL_PRACTICE_MATCH]}


def _is_school_row(hw: dict) -> bool:
    return bool(hw.get("school_enrollment_id") or hw.get("school_enrollment_record_id")) and not hw.get("daily_tracker")


def _school_session_logs(hw: dict) -> list:
    """Real, client-logged Practice sessions on a School row."""
    return [
        lo for lo in (hw.get("section_logs") or [])
        if trophy_service.practice_log_counts_as_session(hw, lo)
        and str(lo.get("logged_by_role") or "client") != "admin"
    ]


def _log_day(lo: dict) -> str:
    return str(lo.get("date") or "")[:10] or str(lo.get("logged_at") or "")[:10]


def _school_session_days(hw: dict) -> set:
    return {_log_day(lo) for lo in _school_session_logs(hw) if _log_day(lo)}


def _streak_ending(days: set, anchor: date) -> int:
    """Consecutive practice days ending on `anchor` (or the day before it)."""
    if not days:
        return 0
    cur = anchor if anchor.isoformat() in days else anchor - timedelta(days=1)
    n = 0
    while cur.isoformat() in days:
        n += 1
        cur -= timedelta(days=1)
    return n


def _school_log_needs_review(lo: dict) -> bool:
    """Mirror of server._practice_pending_log_match for one log."""
    if lo.get("review_status") or str(lo.get("logged_by_role") or "client") == "admin" or lo.get("is_rest_day"):
        return False
    if lo.get("submission_status") in ("approved", "needs_redo", "rest"):
        return False
    fv = lo.get("field_values") or {}
    if fv.get("__video_id") or fv.get("__could_not_complete") or fv.get("__difficulty") in ("hard", "very_hard"):
        return True
    return any(not (q.get("answer") or "") for q in (lo.get("questions") or []))


async def _already_notified(db, key: str) -> bool:
    return bool(await db.notification_log.find_one({"key": key}, {"_id": 0, "key": 1}))


async def _mark_notified(db, key: str, meta: Dict[str, Any]) -> None:
    await db.notification_log.insert_one({
        "key": key,
        "sent_at": datetime.now(timezone.utc).isoformat(),
        **meta,
    })


async def _client_for_dog(db, dog: dict) -> dict | None:
    """The dog's family — never an archived one: no automatic email reaches it (audit #36)."""
    owner_id = dog.get("owner_id")
    if not owner_id:
        return None
    return await db.clients.find_one({"id": owner_id, "deleted_at": {"$in": [None, ""]}}, {"_id": 0})


async def run_birthday_job(db) -> dict:
    """Email every owner whose dog's birthday matches today (MM-DD).
    De-duped by `notification_log` key `birthday:{dog_id}:{YYYY-MM-DD}`.
    Skipped entirely when Settings → Email Automation → Birthday is OFF."""
    # Sprint 110aw — honour the per-install enable toggle. Default = ON
    # (preserves the behavior since Sprint 38).
    settings = await db.settings.find_one({"id": "global"}, {"_id": 0}) or {}
    if not (settings.get("birthday_email") or {"enabled": True}).get("enabled", True):
        return {"sent": 0, "skipped": 0, "disabled": True}
    today = datetime.now(BUSINESS_TZ).date()
    # Catch-up window: a birthday whose day the jobs did not run on (process
    # down, deploy) is still greeted within BIRTHDAY_CATCHUP_DAYS, keyed by the
    # birthday date itself so it is sent exactly once.
    targets = {(today - timedelta(days=i)).strftime("%m-%d"): today - timedelta(days=i)
               for i in range(BIRTHDAY_CATCHUP_DAYS)}
    sent = 0
    skipped = 0
    async for dog in db.dogs.find({"deleted_at": {"$in": [None, ""]}}, {"_id": 0}):   # never a removed dog (audit #36)
        bd = (dog.get("birthday") or "").strip()
        if len(bd) < 10:
            continue
        # birthday stored as YYYY-MM-DD
        bday = targets.get(bd[5:10])
        if bday is None:
            continue
        key = f"birthday:{dog.get('id')}:{bday.isoformat()}"
        if await _already_notified(db, key):
            skipped += 1
            continue
        client = await _client_for_dog(db, dog)
        if not client or not client.get("email"):
            skipped += 1
            continue
        try:
            meta = {"job": "birthday", "dog_id": dog.get("id"), "client_id": client.get("id")}
            ok = await email_service.notify_client_dog_birthday(
                client, dog, delivery_key=key, delivery_meta=meta,
            )
            if ok:
                sent += 1
            else:
                skipped += 1
        except Exception as e:
            logger.warning("birthday email failed for dog=%s: %s", dog.get("id"), e)
    return {"sent": sent, "skipped": skipped}


async def run_vaccine_expiry_job(db) -> dict:
    """Email owners whose dog has a vaccine expiring within the next
    `VACCINE_NUDGE_DAYS` days. This catch-up window prevents a reminder from
    being lost when the app was offline on the exact 30-day date."""
    today = datetime.now(BUSINESS_TZ).date()
    target = today + timedelta(days=VACCINE_NUDGE_DAYS)
    sent = 0
    skipped = 0
    async for dog in db.dogs.find({"deleted_at": {"$in": [None, ""]}}, {"_id": 0}):   # never a removed dog (audit #36)
        vaccines = dog.get("vaccines") or {}
        expiring = []
        for field, label in VACCINE_FIELDS:
            v = (vaccines.get(field) or "").strip()
            if len(v) < 10:
                continue
            try:
                expires = date.fromisoformat(v[:10])
            except ValueError:
                continue
            if today <= expires <= target:
                expiring.append({"name": label, "expires_on": expires.isoformat()})
        if not expiring:
            continue
        expiry_signature = "|".join(sorted(f"{v['name']}={v['expires_on']}" for v in expiring))
        key = f"vax30:{dog.get('id')}:{expiry_signature}"
        if await _already_notified(db, key):
            skipped += 1
            continue
        client = await _client_for_dog(db, dog)
        if not client or not client.get("email"):
            skipped += 1
            continue
        try:
            meta = {
                "job": "vaccine_expiry_30d",
                "dog_id": dog.get("id"),
                "client_id": client.get("id"),
                "vaccines": [v["name"] for v in expiring],
                "expires_on": [v["expires_on"] for v in expiring],
            }
            ok = await email_service.notify_client_vaccine_expiring(
                client, dog, expiring, delivery_key=key, delivery_meta=meta,
            )
            if ok:
                sent += 1
            else:
                skipped += 1
        except Exception as e:
            logger.warning("vaccine nudge failed for dog=%s: %s", dog.get("id"), e)
    return {"sent": sent, "skipped": skipped}


# Visits booked for a set time — a lesson, a grooming slot, a portrait
# session — plus Meet & Greets (server.TIME_SLOTTED_SERVICES / the same set
# email_service._appointment_time already uses, audit #41). Daycare and
# boarding are deliberately excluded: a daily drop-off or a multi-day stay
# isn't a single dated appointment someone forgets the way a 2pm lesson is.
APPOINTMENT_REMINDER_SERVICES = ("training", "grooming", "photography")


async def run_appointment_reminder_job(db) -> dict:
    """Email a client the day before a confirmed, timed appointment —
    training, grooming, photography, or a Meet & Greet (all of which go
    through the same booking-approval pipeline, so `status == "approved"`
    is the one check for "this is really happening").

    Lead time and the on/off switch both come from Settings → Email Timing
    (comms.reminder_email_hours_before / comms.appointment_reminder_enabled)
    — reminder_email_hours_before already existed as a setting (and a
    disabled UI field) with nothing behind it; this is what actually reads
    it. The job itself only ever runs once a business-day, so the lead time
    is rounded to the nearest whole day to pick a target date — it can't
    promise a precise hour-of-day send.

    De-duped by `notification_log` key `appointment_reminder:{booking_id}`,
    so a booking whose time changes after the reminder already went out
    does not trigger a second email for the old time."""
    settings = await db.settings.find_one({"id": "global"}, {"_id": 0}) or {}
    # Settings -> Email Timing saves under day_to_day.comms (the same place Quiet Hours is read from).
    comms = (settings.get("day_to_day") or {}).get("comms") or {}
    if not comms.get("appointment_reminder_enabled", True):
        return {"sent": 0, "skipped": 0, "disabled": True}
    hours_before = float(comms.get("reminder_email_hours_before") or 24)
    days_ahead = max(1, round(hours_before / 24))
    target_date = (_today_local() + timedelta(days=days_ahead)).isoformat()

    sent = 0
    skipped = 0
    cursor = db.bookings.find({
        "date": target_date,
        "status": "approved",
        "$or": [
            {"service_type": {"$in": list(APPOINTMENT_REMINDER_SERVICES)}},
            {"is_meet_greet": True},
            {"is_video_session": True},   # a video help session (domains/video_sessions)
        ],
    }, {"_id": 0})
    async for booking in cursor:
        if not (booking.get("time") or "").strip():
            continue  # nothing to remind about without a set time
        if booking.get("photo_fee_session"):
            # A studio photo session is reminded as one session, not once per dog,
            # by its own job (domains/photography/session_emails.run_reminders).
            continue
        if booking.get("is_video_session"):
            v = booking.get("video") or {}
            if not (v.get("free") or v.get("paid")):
                continue  # not paid for yet: it is not happening until it is
            # Its own Meet link when it has one, else the link saved in Setup.
            booking["video_join_url"] = str(v.get("meet_url") or (settings.get("video_sessions") or {}).get("join_url") or "")
        key = f"appointment_reminder:{booking.get('id')}"
        if await _already_notified(db, key):
            skipped += 1
            continue
        client_id = booking.get("client_id")
        client = await db.clients.find_one(
            {"id": client_id, "deleted_at": {"$in": [None, ""]}}, {"_id": 0}) if client_id else None
        if not client or not client.get("email"):
            skipped += 1
            continue
        try:
            meta = {"job": "appointment_reminder", "booking_id": booking.get("id"), "client_id": client.get("id")}
            ok = await email_service.notify_client_appointment_reminder(
                booking, client, delivery_key=key, delivery_meta=meta,
            )
            if ok:
                sent += 1
            else:
                skipped += 1
        except Exception as e:
            logger.warning("appointment reminder failed for booking=%s: %s", booking.get("id"), e)
    return {"sent": sent, "skipped": skipped}


async def run_pl_monthly_job(db) -> Dict[str, Any]:
    """Generate the previous month's P&L PDF and email it to the admin.
    Idempotent — keyed by `pl:YYYY-MM` in `notification_log` so re-runs are no-ops."""
    import pl_report
    today = _today_local()
    # Last full month: if today is Jan 1, the previous month is December of last year.
    if today.month == 1:
        year, month = today.year - 1, 12
    else:
        year, month = today.year, today.month - 1
    start = date(year, month, 1)
    if month == 12:
        end = date(year + 1, 1, 1) - timedelta(days=1)
    else:
        end = date(year, month + 1, 1) - timedelta(days=1)
    start_iso, end_iso = start.isoformat(), end.isoformat()
    key = f"pl:{year}-{month:02d}"
    if await _already_notified(db, key):
        return {"skipped": True, "key": key}
    try:
        # Fetch brand name (avoid circular import — read directly from db)
        settings = await db.settings.find_one({"id": "site"}, {"_id": 0}) or {}
        brand_name = settings.get("brand_name") or "Sit Happens"
        data = await pl_report.build_pl_data(db, start_iso, end_iso)
        pdf_bytes = await asyncio.to_thread(pl_report.render_pl_pdf, data, brand_name)
        meta = {
            "job": "pl_monthly",
            "start_date": start_iso,
            "end_date": end_iso,
            "net": data["net"],
        }
        ok = await email_service.notify_admin_pl_report(
            pdf_bytes, start_iso, end_iso, data, delivery_key=key, delivery_meta=meta,
        )
        if ok:
            return {"sent": True, "key": key, "start_date": start_iso, "end_date": end_iso, "net": data["net"]}
        return {"sent": False, "queued_or_failed": True, "key": key}
    except Exception as e:
        logger.warning("pl_monthly failed for %s: %s", key, e)
        return {"error": str(e), "key": key}





async def run_homework_weekly_digest_job(db, as_of: date | None = None) -> dict:
    """Sunday-night digest: for every client with at least one active daily-tracker
    homework, send a recap of streaks, photos, and your review notes.

    De-duped per (client, week_start_iso) so it can't double-send if the dashboard
    is hit twice on a Sunday. `as_of` lets the scheduler run a MISSED Sunday's
    digest on the following Mon/Tue for the week that actually ended.
    """
    today = as_of or datetime.now(BUSINESS_TZ).date()
    # week_start = the Monday on or before today (always returns a Mon→Sun window)
    monday = today - timedelta(days=today.weekday())
    sunday = monday + timedelta(days=6)
    week_start = monday.isoformat()
    week_end = sunday.isoformat()

    # Group active daily-tracker homework by client_id.
    # Include any daily-tracker that's not yet completed OR was completed in the
    # past 14 days (so a fresh "you finished!" recap goes out at week-end).
    fortnight_ago = (today - timedelta(days=14)).isoformat()
    by_client: Dict[str, list] = {}
    gone = await _gone(db)   # archived families and removed dogs get no recap (audit #36)
    async for hw in db.homework.find(
        {
            "$and": [
                _not_gone(gone),
                PRACTICE_ROW_MATCH,
                await open_course_practice(db),
                {"$or": [
                    {"status": {"$ne": "completed"}},
                    {"completed_at": {"$gte": fortnight_ago}},
                ]},
            ],
        },
        {"_id": 0},
    ):
        cid = hw.get("client_id")
        if not cid:
            continue
        by_client.setdefault(cid, []).append(hw)

    sent = 0
    skipped = 0
    attempted = 0
    errors: list = []
    for cid, hws in by_client.items():
        key = f"hw_digest:{cid}:{week_start}"
        if await _already_notified(db, key):
            skipped += 1
            continue
        client = await db.clients.find_one({"id": cid}, {"_id": 0}) or {}
        if not client.get("email"):
            continue

        items = []
        for hw in hws:
            if _is_school_row(hw):
                s_logs = _school_session_logs(hw)
                week_logs = [lo for lo in s_logs if week_start <= _log_day(lo) <= week_end]
                items.append({
                    "hw_title": hw.get("title", ""),
                    "dog_name": hw.get("dog_name", ""),
                    "total_days": 0,
                    "approved_total": len(s_logs),
                    "approved_this_week": len(week_logs),
                    "streak": _streak_ending(_school_session_days(hw), min(today, sunday)),
                    "photos": [(lo.get("field_values") or {}).get("__photo") for lo in week_logs if (lo.get("field_values") or {}).get("__photo")],
                    "notes": [{"day": 0, "focus": "Practice session", "note": lo["review_note"]} for lo in week_logs if lo.get("review_note")],
                    "next_focus": "" if hw.get("status") == "completed" else "Keep logging Practice sessions — your trainer advances you when it sticks.",
                    "school": True,
                    "_activity_this_week": len(week_logs) + (1 if week_start <= str(hw.get("completed_at") or "")[:10] <= week_end else 0),
                })
                continue
            sections = sorted(
                [s for s in (hw.get("template_snapshot") or {}).get("sections", []) if s.get("day_number")],
                key=lambda s: int(s.get("day_number") or 0),
            )
            if not sections:
                continue
            logs = hw.get("section_logs") or []
            log_by_day = {int(lo.get("day_number") or 0): lo for lo in logs}
            approved_days = [s for s in sections if (log_by_day.get(int(s["day_number"])) or {}).get("submission_status") == "approved"]
            this_week_approved = [
                lo for lo in logs
                if lo.get("submission_status") == "approved"
                and week_start <= (lo.get("date") or "") <= week_end
            ]
            # Streak = consecutive approved days from Day 1
            streak = 0
            for s in sections:
                if (log_by_day.get(int(s["day_number"])) or {}).get("submission_status") == "approved":
                    streak += 1
                else:
                    break
            # Photos from this week's approved days
            photos: list = []
            for lo in this_week_approved:
                p = (lo.get("field_values") or {}).get("__photo")
                if p:
                    photos.append(p)
            # Trainer notes from this week
            notes_collected = []
            for lo in this_week_approved:
                if lo.get("review_note"):
                    sec = next((s for s in sections if int(s.get("day_number") or 0) == int(lo.get("day_number") or 0)), {})
                    notes_collected.append({
                        "day": int(lo.get("day_number") or 0),
                        "focus": sec.get("day_focus", ""),
                        "note": lo["review_note"],
                    })
            # Next focus = first available/locked day
            next_focus = ""
            for s in sections:
                lo = log_by_day.get(int(s["day_number"]))
                if not lo or lo.get("submission_status") in ("needs_redo",):
                    next_focus = s.get("day_focus", "")
                    break
            items.append({
                "hw_title": hw.get("title", ""),
                "dog_name": hw.get("dog_name", ""),
                "total_days": len(sections),
                "approved_total": len(approved_days),
                "approved_this_week": len(this_week_approved),
                "streak": streak,
                "photos": photos,
                "notes": notes_collected,
                "next_focus": next_focus,
                "_activity_this_week": len(this_week_approved) + len([
                    lo for lo in logs
                    if week_start <= (lo.get("date") or "") <= week_end
                ]),
            })

        # Keep only items that had actual activity this week so we don't spam.
        items = [it for it in items if it.pop("_activity_this_week", 0) > 0]

        if not items:
            continue

        try:
            attempted += 1
            meta = {"job": "hw_weekly_digest", "client_id": cid, "week_start": week_start, "items": len(items)}
            ok = await email_service.notify_client_weekly_homework_digest(
                client, items, week_start, week_end,
                delivery_key=key, delivery_meta=meta,
            )
            if ok:
                sent += 1
            else:
                errors.append({"client_id": cid, "reason": "email_send_failed"})
        except Exception as exc:
            logger.warning("hw_weekly_digest failed for client=%s: %s", cid, exc)
            errors.append({"client_id": cid, "reason": str(exc)[:200]})

    return {
        "sent": sent,
        "attempted": attempted,
        "skipped": skipped,
        "errors": errors,
        "week_start": week_start,
        "week_end": week_end,
    }


DEFAULT_PRACTICE_REMINDER_TIME = "18:00"


def practice_reminder_due(client: dict, now: datetime) -> bool:
    """Has the time this client picked for the practice reminder come (business clock)?
    A client who never saved a time gets the 18:00 default (audit #84)."""
    chosen = str(client.get("homework_reminder_time") or DEFAULT_PRACTICE_REMINDER_TIME).strip()[:5]
    return chosen <= now.strftime("%H:%M")


async def run_homework_practice_reminder_job(db) -> dict:
    """Daily 'time to practice' nudge for clients who opted in and whose
    reminder window includes today. Skips clients whose only open day was
    already submitted/approved today (no point pinging if they already did it)."""
    now = datetime.now(BUSINESS_TZ)
    today_iso = now.date().isoformat()
    weekday_keys = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
    today_dow = weekday_keys[now.date().weekday()]

    # Find opt-in clients whose day-of-week matches today
    cursor = db.clients.find({
        "homework_reminder_enabled": True,
        "homework_reminder_days": today_dow,
        "email": {"$exists": True, "$ne": ""},
        "deleted_at": {"$in": [None, ""]},   # never an archived family (audit #36)
    }, {"_id": 0})
    gone = await _gone(db)
    gone_dogs = gone.dogs - gone.merged   # rows still keyed to a merged-away duplicate belong to the live dog
    open_courses = await open_course_practice(db)

    sent = 0
    attempted = 0
    errors: list = []
    async for client in cursor:
        # Each client gets the reminder at the time they chose, on the sweep that runs through the day (audit #84)
        if not practice_reminder_due(client, now):
            continue
        # De-dup: one reminder per client per day
        key = f"hw_reminder:{client['id']}:{today_iso}"
        if await _already_notified(db, key):
            continue
        # Their open daily-trackers AND open School Practice rows.
        hws = [hw async for hw in db.homework.find(
            {"client_id": client["id"], "status": {"$ne": "completed"}, "dog_id": {"$nin": list(gone_dogs)},
             **PRACTICE_ROW_MATCH, **open_courses},
            {"_id": 0},
        )]
        plans = []
        for hw in hws:
            if _is_school_row(hw):
                # School Practice: nudge unless a session was already logged today.
                days = _school_session_days(hw)
                if today_iso in days:
                    continue
                plans.append({
                    "hw_title": hw.get("title", ""),
                    "dog_name": hw.get("dog_name", ""),
                    "today_focus": "Log today's Practice session",
                    "day_number": len(days) + 1,
                    "total_days": 0,
                    "school": True,
                })
                continue
            sections = sorted(
                [s for s in (hw.get("template_snapshot") or {}).get("sections", []) if s.get("day_number")],
                key=lambda s: int(s.get("day_number") or 0),
            )
            logs_by_day = {int(lo.get("day_number") or 0): lo for lo in (hw.get("section_logs") or [])}
            # find first day that's available/needs_redo
            prev_passed = True
            for s in sections:
                dn = int(s["day_number"])
                lo = logs_by_day.get(dn)
                status = (lo or {}).get("submission_status") or ("available" if prev_passed else "locked")
                if status in ("available", "needs_redo"):
                    # If they ALREADY logged today, don't ping
                    if lo and (lo.get("logged_at") or "")[:10] == today_iso:
                        prev_passed = status in ("approved", "rest")
                        continue
                    plans.append({
                        "hw_title": hw.get("title", ""),
                        "dog_name": hw.get("dog_name", ""),
                        "today_focus": s.get("day_focus", ""),
                        "day_number": dn,
                        "total_days": len(sections),
                    })
                    break  # only the next-up day per plan
                prev_passed = status in ("approved", "rest")
        if not plans:
            continue
        attempted += 1
        try:
            meta = {"job": "hw_reminder", "client_id": client["id"], "plans": len(plans)}
            ok = await email_service.notify_client_homework_reminder(
                client, plans, delivery_key=key, delivery_meta=meta,
            )
            if ok:
                sent += 1
            else:
                errors.append({"client_id": client["id"], "reason": "email_send_failed"})
        except Exception as exc:
            logger.warning("hw_reminder failed for client=%s: %s", client["id"], exc)
            errors.append({"client_id": client["id"], "reason": str(exc)[:200]})

    return {"sent": sent, "attempted": attempted, "errors": errors, "weekday": today_dow}


def _week_label(monday: date, sunday: date) -> str:
    """'Sep 28 – Oct 4, 2026', or 'Dec 28, 2026 – Jan 3, 2027' across a year end."""
    start = f"{monday:%b} {monday.day}"
    if monday.year != sunday.year:
        start += f", {monday.year}"
    return f"{start} – {sunday:%b} {sunday.day}, {sunday.year}"


async def run_homework_step_rollup_job(db) -> dict:
    """Sprint 105 — daily roll-up email of every homework step completed
    today across all clients. Dedups once per day. Skips entirely if no
    steps were completed.

    The Sunday send is the week's recap instead: it covers Monday through
    Sunday by business date (not a rolling 24 hours) and is titled as that week."""
    from email_service import _send, ADMIN_NOTIFICATION_EMAIL  # type: ignore
    if not ADMIN_NOTIFICATION_EMAIL:
        return {"sent": 0, "reason": "no admin email"}

    today = _today_local()
    # Sunday's recap waits for the evening, so the day's practice is in it (audit #87).
    if today.weekday() == 6 and _business_now().hour < SUNDAY_RECAP_HOUR:
        return {"sent": 0, "reason": "waiting_for_sunday_evening"}
    today_iso = today.isoformat()
    dedup_key = f"hw_step_rollup:{today_iso}"
    existing = await db.system_runs.find_one({"id": dedup_key}, {"_id": 0})
    if existing and int(existing.get("sent") or 0) == 1:
        return {"sent": 0, "skipped_already_sent": True}

    is_week_recap = today.weekday() == 6
    if is_week_recap:
        monday = today - timedelta(days=6)
        window_start = datetime.combine(monday, datetime.min.time(), tzinfo=BUSINESS_TZ).astimezone(timezone.utc)
        window_end = datetime.combine(today + timedelta(days=1), datetime.min.time(), tzinfo=BUSINESS_TZ).astimezone(timezone.utc)
        ts_filter = {"$gte": window_start.isoformat(), "$lt": window_end.isoformat()}
        week_label = _week_label(monday, today)
    else:
        ts_filter = {"$gte": (datetime.now(timezone.utc) - timedelta(hours=24)).isoformat()}
        week_label = ""

    grouped: Dict[str, dict] = {}
    async for ev in db.step_events.find({"ts": ts_filter, "done": True}, {"_id": 0}):
        key = f"{ev.get('client_id')}|{ev.get('homework_id')}|{ev.get('day_number')}"
        g = grouped.setdefault(key, {
            "client_name": ev.get("client_name", "—"),
            "dog_name": ev.get("dog_name", "—"),
            "title": ev.get("homework_title", "—"),
            "day_number": ev.get("day_number"),
            "steps": [],
        })
        g["steps"].append(ev.get("step_label") or ev.get("step_id"))

    if not grouped:
        await db.system_runs.update_one(
            {"id": dedup_key},
            {"$set": {"id": dedup_key, "ran_at": datetime.now(timezone.utc).isoformat(), "sent": 0}},
            upsert=True,
        )
        return {"sent": 0, "reason": "no step events this week" if is_week_recap else "no step events today"}

    rows_html = ""
    for g in grouped.values():
        steps_list = "".join(f"<li>{s}</li>" for s in g["steps"])
        rows_html += (
            f"<div style='margin:0 0 16px 0;padding:12px 16px;background:#f8fafc;border-left:3px solid #8cc63f;border-radius:4px;'>"
            f"<p style='margin:0 0 4px 0;font-weight:700;color:#0f172a;'>{g['dog_name']} · {g['title']}</p>"
            f"<p style='margin:0 0 8px 0;color:#475569;font-size:13px;'>Day {g['day_number']} · {g['client_name']}</p>"
            f"<ul style='margin:0;padding-left:18px;color:#1e293b;font-size:14px;'>{steps_list}</ul></div>"
        )

    total = sum(len(g["steps"]) for g in grouped.values())
    steps_word = f"{total} step{'s' if total != 1 else ''} done"
    if is_week_recap:
        subj = f"Training progress for the week of {week_label} · {steps_word}"
        date_line = f"Week of {week_label}"
    else:
        subj = f"Today's training progress · {steps_word}"
        date_line = f"Date: {today_iso}"
    body_html = (
        '<html><body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#f1f5f9;margin:0;padding:24px;">'
        '<table style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;">'
        f'<tr><td style="padding:20px 32px;background:#0f172a;color:#fff;"><h1 style="margin:0;font-size:20px;">{subj}</h1>'
        f'<p style="margin:4px 0 0 0;color:#94a3b8;font-size:13px;">{date_line}</p></td></tr>'
        f'<tr><td style="padding:24px 32px;">{rows_html}'
        '<p style="color:#64748b;font-size:12px;margin-top:16px;">Per-step emails are off. To get an email on every step instead of this nightly roll-up, go to Settings → Notifications.</p>'
        '</td></tr></table></body></html>'
    )
    sent = await _send(
        ADMIN_NOTIFICATION_EMAIL,
        subj,
        body_html,
        outbox_key=dedup_key,
        on_success={"type": "system_run", "id": dedup_key, "meta": {"total_steps": total}},
        queue_on_failure=True,
    )
    await db.system_runs.update_one(
        {"id": dedup_key},
        {"$set": {"id": dedup_key, "ran_at": datetime.now(timezone.utc).isoformat(), "sent": int(bool(sent)), "total_steps": total}},
        upsert=True,
    )
    return {"sent": int(bool(sent)), "total_steps": total, "grouped_keys": len(grouped)}



async def run_trainer_monday_digest_job(db, *, manual_send_id: str | None = None) -> dict:
    """Monday-morning digest to the admin/operator.
    Wraps the week ahead: streak leaders, stale review queue, unanswered
    questions, lost-the-streak nudge list, just-completed plans, vaccines
    expiring this week, this-week booking forecast.

    Sent to ADMIN_NOTIFICATION_EMAIL (a single recipient — the operator).
    """
    today = datetime.now(BUSINESS_TZ).date()
    week_start = today.isoformat()
    week_end = (today + timedelta(days=6)).isoformat()
    # Keyed by this ISO week's Monday (== today on a Monday) so a catch-up run
    # on Tue/Wed sends once for the week, never twice.
    iso_monday = today - timedelta(days=today.weekday())
    key = f"trainer_monday_digest:{iso_monday.isoformat()}"
    if await _already_notified(db, key):
        return {"skipped_already_sent": True, "key": key}

    streak_leaders: list = []
    lost_streak: list = []
    just_completed: list = []
    pending_reviews: list = []
    unanswered_qs: list = []
    expiring_vax: list = []
    week_bookings = 0
    week_revenue_forecast = 0.0

    # ── Walk all daily-tracker homework AND School Practice rows — never an
    # archived family's or a removed dog's (audit #36)
    gone = await _gone(db)
    async for hw in db.homework.find({"$and": [_not_gone(gone), PRACTICE_ROW_MATCH]}, {"_id": 0}):
        if _is_school_row(hw):
            days = _school_session_days(hw)
            streak = _streak_ending(days, today)
            if streak >= 3 and hw.get("status") != "completed":
                streak_leaders.append({"dog": hw.get("dog_name", ""), "client": hw.get("client_name", ""), "title": hw.get("title", ""), "streak": streak})
            best_run = 0
            run_n = 0
            prev = None
            for dstr in sorted(days):
                try:
                    dd = date.fromisoformat(dstr)
                except Exception:
                    continue
                run_n = run_n + 1 if prev and (dd - prev).days == 1 else 1
                best_run = max(best_run, run_n)
                prev = dd
            idle_two = not any((today - timedelta(days=i)).isoformat() in days for i in range(2))
            if best_run >= 3 and idle_two and hw.get("status") != "completed" and streak == 0:
                lost_streak.append({"dog": hw.get("dog_name", ""), "client": hw.get("client_name", ""), "title": hw.get("title", ""), "streak_was": best_run})
            for lo in hw.get("section_logs") or []:
                if _school_log_needs_review(lo):
                    pending_reviews.append({
                        "dog": hw.get("dog_name", ""), "client": hw.get("client_name", ""), "title": hw.get("title", ""),
                        "day": 0, "submitted_at": lo.get("logged_at"),
                    })
                for q in (lo.get("questions") or []):
                    if not q.get("answer"):
                        unanswered_qs.append({
                            "dog": hw.get("dog_name", ""), "client": hw.get("client_name", ""),
                            "day": 0, "text": q.get("text", ""), "asked_at": q.get("asked_at"),
                        })
            if hw.get("status") == "completed" and not hw.get("certificate"):
                ca = hw.get("completed_at") or ""
                if ca and ca[:10] >= (today - timedelta(days=7)).isoformat():
                    just_completed.append({"dog": hw.get("dog_name", ""), "client": hw.get("client_name", ""), "title": hw.get("title", ""), "completed_at": ca[:10], "homework_id": hw["id"]})
            continue
        sections = sorted(
            [s for s in (hw.get("template_snapshot") or {}).get("sections", []) if s.get("day_number")],
            key=lambda s: int(s.get("day_number") or 0),
        )
        logs_by_day = {int(lo.get("day_number") or 0): lo for lo in (hw.get("section_logs") or [])}
        streak = 0
        for s in sections:
            st = (logs_by_day.get(int(s["day_number"])) or {}).get("submission_status")
            if st in ("approved", "rest"):
                streak += 1
            else:
                break
        if streak >= 3 and hw.get("status") != "completed":
            streak_leaders.append({"dog": hw.get("dog_name", ""), "client": hw.get("client_name", ""), "title": hw.get("title", ""), "streak": streak})
        # Lost-the-streak: had >= 3 approved days, but last 2 days idle
        last_two_idle = True
        last_two = sections[max(0, len(sections) - 2):]
        for s in last_two:
            lo = logs_by_day.get(int(s["day_number"]))
            if lo and lo.get("submission_status") in ("approved", "submitted", "rest"):
                last_two_idle = False
                break
        if streak >= 3 and last_two_idle and hw.get("status") != "completed":
            lost_streak.append({"dog": hw.get("dog_name", ""), "client": hw.get("client_name", ""), "title": hw.get("title", ""), "streak_was": streak})
        # Pending reviews
        for lo in hw.get("section_logs") or []:
            if lo.get("submission_status") == "submitted":
                pending_reviews.append({
                    "dog": hw.get("dog_name", ""),
                    "client": hw.get("client_name", ""),
                    "title": hw.get("title", ""),
                    "day": int(lo.get("day_number") or 0),
                    "submitted_at": lo.get("logged_at"),
                })
            for q in (lo.get("questions") or []):
                if not q.get("answer"):
                    unanswered_qs.append({
                        "dog": hw.get("dog_name", ""),
                        "client": hw.get("client_name", ""),
                        "day": int(lo.get("day_number") or 0),
                        "text": q.get("text", ""),
                        "asked_at": q.get("asked_at"),
                    })
        # Just-completed (in past 7 days, no cert yet uploaded)
        if hw.get("status") == "completed" and not hw.get("certificate"):
            ca = hw.get("completed_at") or ""
            if ca and ca[:10] >= (today - timedelta(days=7)).isoformat():
                just_completed.append({"dog": hw.get("dog_name", ""), "client": hw.get("client_name", ""), "title": hw.get("title", ""), "completed_at": ca[:10], "homework_id": hw["id"]})

    streak_leaders.sort(key=lambda x: -x["streak"])
    pending_reviews.sort(key=lambda x: x.get("submitted_at") or "")
    unanswered_qs.sort(key=lambda x: x.get("asked_at") or "")

    # ── Vaccines expiring this week
    in_week = (today + timedelta(days=7)).isoformat()
    today_iso = today.isoformat()
    dismissals = await db.vaccine_dismissals.find({}, {"_id": 0}).to_list(2000)
    dismissed = {d["dog_id"] for d in dismissals if d.get("until", "") > datetime.now(timezone.utc).isoformat()}
    async for dog in db.dogs.find({"id": {"$nin": list(gone[1])}}, {"_id": 0, "id": 1, "name": 1, "owner_id": 1, "vaccines": 1}):
        if dog["id"] in dismissed:
            continue
        vac = dog.get("vaccines") or {}
        for v in ["rabies", "dhpp", "bordetella"]:
            r = vac.get(v, "")
            if r and today_iso <= r <= in_week:
                owner = await db.clients.find_one({"id": dog.get("owner_id")}, {"_id": 0, "name": 1}) or {}
                expiring_vax.append({"dog": dog["name"], "client": owner.get("name", ""), "vaccine": v, "expires": r})
                break

    # ── This week's bookings + revenue forecast
    async for b in db.bookings.find({"date": {"$gte": week_start, "$lte": week_end}, "status": {"$ne": "cancelled"}}, {"_id": 0, "actual_price": 1, "base_price": 1}):
        week_bookings += 1
        week_revenue_forecast += float(b.get("actual_price") or b.get("base_price") or 0)
    week_revenue_forecast = round(week_revenue_forecast, 2)

    if not (streak_leaders or lost_streak or just_completed or pending_reviews or unanswered_qs or expiring_vax or week_bookings):
        return {"sent": 0, "reason": "nothing_to_report", "week_start": week_start}

    try:
        meta = {"job": "trainer_monday_digest", "week_start": week_start}
        ok = await email_service.notify_trainer_monday_digest({
            "week_start": week_start,
            "week_end": week_end,
            "streak_leaders": streak_leaders[:8],
            "lost_streak": lost_streak[:8],
            "just_completed": just_completed[:8],
            "pending_reviews": pending_reviews[:10],
            "unanswered_qs": unanswered_qs[:10],
            "expiring_vax": expiring_vax[:8],
            "week_bookings": week_bookings,
            "week_revenue_forecast": week_revenue_forecast,
        }, delivery_key=key, delivery_meta=meta,
            # A manual "Send now" gets its own provider key, so a re-send within 24h is not dropped (review of 788d179).
            send_key=f"{key}:send:{manual_send_id}" if manual_send_id else None)
        if ok:
            return {"sent": 1, "week_start": week_start, "week_end": week_end}
        # Held for Quiet Hours is not a failure: the brief goes out when they end (review of 479e8c6).
        if getattr(email_service, "last_send_error", None) == "Quiet hours active":
            return {"sent": 0, "reason": "held_quiet_hours", "week_start": week_start}
        return {"sent": 0, "reason": "email_send_failed", "week_start": week_start}
    except Exception as exc:
        logger.warning("trainer_monday_digest failed: %s", exc)
        return {"sent": 0, "reason": str(exc)[:200], "week_start": week_start}


def daily_plan(today: date) -> Dict[str, Any]:
    """Which day-gated jobs are due on `today` (pure, unit-testable).

    Catch-up windows exist because the old dashboard-driven trigger skipped
    these outright when nobody opened Admin on the exact day. Every job below
    de-dupes on its own key, so a wider window never double-sends.
      - trainer Monday digest: Mon, or Tue/Wed if Monday's never went out
      - homework weekly digest: Sunday, or Mon/Tue for the week just ended
      - monthly P&L: the 1st, or any day through the 7th until sent
    """
    wd = today.weekday()
    # Sunday's run goes out before Sunday's practice is logged, so the week's digest waits for Monday's
    # catch-up, which covers the whole week that just ended (audit #87).
    if wd == 6:
        hw_as_of: date | None = None
    elif wd in (0, 1):
        hw_as_of = today - timedelta(days=wd + 1)  # the Sunday that just passed
    else:
        hw_as_of = None
    return {
        "trainer_monday_digest": wd <= 2,
        "hw_weekly_digest_as_of": hw_as_of,
        "pl_monthly": today.day <= 7,
    }


async def maybe_run_sunday_recap(db) -> dict | None:
    """The Sunday step recap, sent once it is evening so Sunday's practice is in it (audit #87).
    The scheduler calls this on every tick, so it records one attempt per evening: a failed
    send is not retried every minute."""
    now = _business_now()
    if now.weekday() != 6 or now.hour < SUNDAY_RECAP_HOUR:
        return None
    today_iso = now.date().isoformat()
    attempt = await db.system_runs.find_one({"id": "sunday_recap"}, {"_id": 0})
    if attempt and attempt.get("last_attempt") == today_iso:
        return None
    await db.system_runs.update_one(
        {"id": "sunday_recap"}, {"$set": {"id": "sunday_recap", "last_attempt": today_iso}}, upsert=True)
    return await run_homework_step_rollup_job(db)


async def maybe_run_daily(db, *, min_hour: int | None = None) -> dict | None:
    """Run every daily job at most once per business-local day, on the first
    call at/after `min_hour` local. Returns a summary on the run, or None when
    already processed (or too early)."""
    min_hour = DAILY_JOBS_MIN_HOUR if min_hour is None else min_hour
    if datetime.now(BUSINESS_TZ).hour < min_hour:
        return None
    try:
        await maybe_run_sunday_recap(db)   # Sunday's recap runs in the evening, on its own marker (audit #87)
    except Exception as e:
        logger.error("sunday recap failed: %s", e)
    today = _today_iso()
    existing = await db.system_runs.find_one({"id": "daily"}, {"_id": 0})
    if existing and existing.get("last_run") == today:
        return None
    # Reserve the slot first so concurrent dashboard loads don't double-run.
    await db.system_runs.update_one(
        {"id": "daily"},
        {"$set": {"id": "daily", "last_run": today, "started_at": datetime.now(timezone.utc).isoformat()}},
        upsert=True,
    )
    try:
        results = {}
        results["birthdays"] = await run_birthday_job(db)
        results["vaccine_expiry"] = await run_vaccine_expiry_job(db)
        results["appointment_reminders"] = await run_appointment_reminder_job(db)
        results["hw_step_rollup"] = await run_homework_step_rollup_job(db)
        try:   # bringing in new clients: one follow-up to people who reached out but never booked
            from domains.growth import followups as growth_followups
            results["growth_inquiry_followup"] = await growth_followups.run_inquiry_followup_job(db)
        except Exception as e:
            logger.error("growth inquiry follow-up failed: %s", e)
        try:   # ...and to new faces who came to an event or a Photo Special
            from domains.growth import followups as growth_followups
            results["growth_event_followup"] = await growth_followups.run_event_followup_job(db)
        except Exception as e:
            logger.error("growth event follow-up failed: %s", e)
        plan = daily_plan(_today_local())
        if plan["trainer_monday_digest"]:
            results["trainer_monday_digest"] = await run_trainer_monday_digest_job(db)
        if plan["hw_weekly_digest_as_of"] is not None:
            results["hw_weekly_digest"] = await run_homework_weekly_digest_job(db, as_of=plan["hw_weekly_digest_as_of"])
        if plan["pl_monthly"]:
            results["pl_monthly"] = await run_pl_monthly_job(db)
        # Sprint 110o — auto-backup removed (was unreliable in unprivileged
        # Docker containers; admin uses manual backup + host-side rclone timer).
        await db.system_runs.update_one(
            {"id": "daily"},
            {"$set": {"finished_at": datetime.now(timezone.utc).isoformat(), "last_result": results}},
        )
        logger.info("daily jobs complete: %s", results)
        return results
    except Exception as e:
        logger.error("daily jobs failed: %s", e)
        # Reset so the next dashboard hit retries.
        await db.system_runs.update_one({"id": "daily"}, {"$set": {"last_run": None, "error": str(e)}})
        raise

