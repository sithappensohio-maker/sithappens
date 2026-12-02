"""Things on the Schedule calendar that aren't bookings.

One feed (GET /admin/calendar/notes) lists, for the days the calendar shows:
the days the business is closed (Settings -> Hours `closed_dates`), bills on
their due dates, pay days, and the owner's own reminders. Bills and pay days
are listed only for an account that can see finance reports.

A reminder (collection `calendar_reminders`) is a title on a date that can
repeat: a monthly delivery, a quarterly inspection, anything. Nothing here
changes a booking, a bill or payroll: the feed only reads them.
"""
import calendar
import uuid
from datetime import date, timedelta
from typing import Any, Dict, List, Literal, Optional

from fastapi import Depends, HTTPException
from pydantic import BaseModel, Field

from domains.backup import deletion_log
from domains.finance.bills import next_due_after
from domains.staff.payday import CADENCE_DAYS, SETTINGS_ID as PAYROLL_SCHEDULE_ID, _schedule

MAX_WINDOW_DAYS = 800
EVERY_DAYS = {"weekly": 7, "biweekly": 14, "every_4_weeks": 28}
EVERY_MONTHS = {"monthly": 1, "quarterly": 3, "yearly": 12}
Repeat = Literal["none", "weekly", "biweekly", "every_4_weeks", "monthly", "monthly_weekday", "quarterly", "yearly"]


def _nth_weekday(year: int, month: int, weekday: int, nth: int) -> date:
    """The nth `weekday` of a month; nth 5 means the last one."""
    days = [d for d in range(1, calendar.monthrange(year, month)[1] + 1) if date(year, month, d).weekday() == weekday]
    return date(year, month, days[-1] if nth >= 5 else days[nth - 1])


def occurrences(first: date, repeat: str, start: date, end: date, until: Optional[date] = None) -> List[date]:
    """Every date a reminder falls on from `start` through `end`.

    `first` is its first date. Month-based repeats keep the day of the month
    (the 31st falls on a shorter month's last day, then the 31st again).
    "monthly_weekday" keeps the weekday and which one of the month it is: the
    2nd Tuesday stays the 2nd Tuesday, and a 5th one means the last.
    """
    if until and until < end:
        end = until
    if end < start or end < first:
        return []
    if repeat == "none":
        return [first] if start <= first <= end else []
    out: List[date] = []
    if repeat in EVERY_DAYS:
        step = EVERY_DAYS[repeat]
        skipped = max(0, -(-(start - first).days // step))   # whole steps before the window
        d = first + timedelta(days=skipped * step)
        while d <= end:
            out.append(d)
            d += timedelta(days=step)
        return out
    step = 1 if repeat == "monthly_weekday" else EVERY_MONTHS[repeat]
    nth = (first.day - 1) // 7 + 1
    months_in = (start.year - first.year) * 12 + start.month - first.month
    k = max(0, months_in // step)
    while True:
        m = first.month - 1 + k * step
        year, month = first.year + m // 12, m % 12 + 1
        if repeat == "monthly_weekday":
            d = _nth_weekday(year, month, first.weekday(), nth)
        else:
            d = date(year, month, min(first.day, calendar.monthrange(year, month)[1]))
        if d > end:
            return out
        if d >= max(start, first):
            out.append(d)
        k += 1


def make_calendar_notes_domain(*, api, db, business_today, now_iso, require_admin, perms_for, get_settings, bills_view):
    class ReminderIn(BaseModel):
        title: str = Field(min_length=1, max_length=120)
        date: date                       # the first (or only) day it is on the calendar
        repeat: Repeat = "none"
        until: Optional[date] = None     # the last day it can fall on; empty = keeps going
        notes: Optional[str] = Field(default="", max_length=500)

    def _fields(body: ReminderIn) -> dict:
        if not body.title.strip():
            raise HTTPException(status_code=422, detail="Give the reminder a name.")
        if body.until and body.until < body.date:
            raise HTTPException(status_code=422, detail="The end date is before the first date.")
        return {"title": body.title.strip(), "date": body.date.isoformat(), "repeat": body.repeat,
                "until": body.until.isoformat() if body.until and body.repeat != "none" else None,
                "notes": (body.notes or "").strip(), "updated_at": now_iso()}

    async def _reminder(reminder_id: str) -> dict:
        row = await db.calendar_reminders.find_one({"id": reminder_id}, {"_id": 0})
        if not row:
            raise HTTPException(status_code=404, detail="That reminder was already deleted.")
        return row

    async def _closed(start: date, end: date) -> List[dict]:
        days = sorted({str(d)[:10] for d in ((await get_settings()).get("closed_dates") or [])})
        return [{"id": f"closed:{d}", "kind": "closed", "date": d, "title": "Closed"}
                for d in days if start.isoformat() <= d <= end.isoformat()]

    async def _bills(start: date, end: date, today: date) -> List[dict]:
        out = []
        for b in await bills_view():
            d = date.fromisoformat(b["next_due"])
            due_day = b.get("due_day") or d.day
            while d <= end:
                if d >= start:
                    out.append({"id": f"bill:{b['id']}:{d.isoformat()}", "kind": "bill", "date": d.isoformat(),
                                "title": f"Bill: {b['name']}", "amount": b["amount"], "payee": b.get("payee") or "",
                                "overdue": d < today})
                d = next_due_after(d, b["frequency"], due_day)
        return out

    async def _paydays(start: date, end: date) -> List[dict]:
        sched = _schedule(await db.settings.find_one({"id": PAYROLL_SCHEDULE_ID}, {"_id": 0}))
        if not sched:
            return []
        every, anchor = CADENCE_DAYS[sched["cadence"]], date.fromisoformat(sched["anchor_payday"])
        try:
            # Dates before the schedule took effect are only its pattern projected backwards.
            start = max(start, date.fromisoformat(sched.get("set_on") or ""))
        except ValueError:
            pass
        # Pay days repeat from the anchor in both directions, so the anchor can be after the window.
        d, out = anchor + timedelta(days=-(-(start - anchor).days // every) * every), []
        while d <= end:
            out.append({"id": f"payday:{d.isoformat()}", "kind": "payday", "date": d.isoformat(), "title": "Pay day"})
            d += timedelta(days=every)
        return out

    async def _reminders(start: date, end: date) -> List[dict]:
        out = []
        for r in await db.calendar_reminders.find({}, {"_id": 0}).to_list(1000):
            try:
                first = date.fromisoformat(r["date"])
                until = date.fromisoformat(r["until"]) if r.get("until") else None
                days = occurrences(first, r.get("repeat") or "none", start, end, until)
            except (KeyError, ValueError):
                continue   # a damaged row never takes the calendar down
            out += [{"id": f"reminder:{r['id']}:{d.isoformat()}", "kind": "reminder", "date": d.isoformat(),
                     "title": r["title"], "notes": r.get("notes") or "", "reminder_id": r["id"],
                     "repeat": r.get("repeat") or "none"} for d in days]
        return out

    @api.get("/admin/calendar/notes")
    async def admin_calendar_notes(user: dict = Depends(require_admin), start: Optional[date] = None,
                                   end: Optional[date] = None):
        today = business_today()
        start = start or today.replace(day=1)
        end = end or start + timedelta(days=45)
        if end < start or (end - start).days > MAX_WINDOW_DAYS:
            raise HTTPException(status_code=422, detail="Pick a shorter stretch of the calendar.")
        money = bool(perms_for(user).get("finance_reports"))
        items = await _closed(start, end) + await _reminders(start, end)
        if money:
            items += await _bills(start, end, today) + await _paydays(start, end)
        return {"items": sorted(items, key=lambda i: (i["date"], i["kind"], i["title"])), "shows_money": money}

    @api.get("/admin/calendar/reminders")
    async def admin_list_calendar_reminders(_: dict = Depends(require_admin)):
        rows = await db.calendar_reminders.find({}, {"_id": 0}).sort("date", 1).to_list(1000)
        return {"reminders": rows}

    @api.post("/admin/calendar/reminders")
    async def admin_create_calendar_reminder(body: ReminderIn, user: dict = Depends(require_admin)):
        doc = {"id": str(uuid.uuid4()), **_fields(body), "created_at": now_iso(), "created_by": user.get("id")}
        await db.calendar_reminders.insert_one(dict(doc))
        return doc

    @api.put("/admin/calendar/reminders/{reminder_id}")
    async def admin_update_calendar_reminder(reminder_id: str, body: ReminderIn, _: dict = Depends(require_admin)):
        await _reminder(reminder_id)
        await db.calendar_reminders.update_one({"id": reminder_id}, {"$set": _fields(body)})
        return await _reminder(reminder_id)

    @api.delete("/admin/calendar/reminders/{reminder_id}")
    async def admin_delete_calendar_reminder(reminder_id: str, _: dict = Depends(require_admin)):
        await _reminder(reminder_id)
        await deletion_log.delete_one(db, "calendar_reminders", {"id": reminder_id})
        return {"ok": True}

    return {
        "ReminderIn": ReminderIn, "admin_calendar_notes": admin_calendar_notes,
        "admin_list_calendar_reminders": admin_list_calendar_reminders,
        "admin_create_calendar_reminder": admin_create_calendar_reminder,
        "admin_update_calendar_reminder": admin_update_calendar_reminder,
        "admin_delete_calendar_reminder": admin_delete_calendar_reminder,
    }
