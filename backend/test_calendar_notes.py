"""Calendar notes (domains/operations/calendar_notes.py): the Schedule calendar's
closed days, bills, pay days and the owner's own repeating reminders.

Disposable rows carry TAG and are removed after the module; the settings rows
this touches are put back as they were.
"""
import uuid
from datetime import date

import httpx

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.operations.calendar_notes import occurrences

TAG = "TEST_CALNOTES"
_http = httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app), base_url="http://test")
_saved = {}


def setup_module():
    run(server.get_settings())   # make sure the global row exists
    _saved["closed"] = (run(server.db.settings.find_one({"id": "global"})) or {}).get("closed_dates")
    _saved["payroll"] = run(server.db.settings.find_one({"id": "payroll_schedule"}, {"_id": 0}))


def teardown_module():
    run(server.db.settings.update_one({"id": "global"}, {"$set": {"closed_dates": _saved["closed"]}}))
    run(server.db.settings.delete_many({"id": "payroll_schedule"}))
    if _saved["payroll"]:
        run(server.db.settings.insert_one(_saved["payroll"]))
    run(server.db.bills.delete_many({"name": {"$regex": f"^{TAG}"}}))
    run(server.db.calendar_reminders.delete_many({"title": {"$regex": f"^{TAG}"}}))
    run(server.db.events.delete_many({"name": {"$regex": f"^{TAG}"}}))
    run(server.db.photo_specials.delete_many({"name": {"$regex": f"^{TAG}"}}))
    run(server.db.users.delete_many({"tag": TAG}))


def _user(role="admin", **extra):
    u = {"id": f"{TAG}-{uuid.uuid4().hex[:8]}", "email": f"{uuid.uuid4().hex[:8]}@example.com", "name": "Cal QA",
         "role": role, "active": True, "password_hash": "x", "token_version": 0, "tag": TAG, **extra}
    run(server.db.users.insert_one(dict(u)))
    return u


def _auth(u):
    return {"Authorization": f"Bearer {server.create_access_token(u['id'], u['email'], u['role'], server._token_version(u))}"}


def _notes(user, start, end):
    res = run(_http.get("/api/admin/calendar/notes", headers=_auth(user), params={"start": start, "end": end}))
    assert res.status_code == 200, res.text
    return res.json()


def _mine(body, kind):
    return [(i["date"], i["title"]) for i in body["items"]
            if i["kind"] == kind and (kind in ("closed", "payday") or TAG in i["title"])]


def test_a_one_time_reminder_is_on_its_day_only():
    assert occurrences(date(2027, 3, 9), "none", date(2027, 3, 1), date(2027, 3, 31)) == [date(2027, 3, 9)]
    assert occurrences(date(2027, 3, 9), "none", date(2027, 4, 1), date(2027, 4, 30)) == []


def test_week_based_repeats_step_from_the_first_date_and_never_before_it():
    assert occurrences(date(2027, 1, 5), "weekly", date(2027, 1, 1), date(2027, 1, 20)) == [
        date(2027, 1, 5), date(2027, 1, 12), date(2027, 1, 19)]
    # Every 4 weeks, looked at a year later: still the same weekday, on the 28-day beat.
    days = occurrences(date(2027, 1, 5), "every_4_weeks", date(2028, 1, 1), date(2028, 2, 29))
    assert days == [date(2028, 1, 4), date(2028, 2, 1), date(2028, 2, 29)]
    assert all((d - date(2027, 1, 5)).days % 28 == 0 for d in days)
    assert occurrences(date(2027, 1, 5), "biweekly", date(2027, 1, 19), date(2027, 1, 19)) == [date(2027, 1, 19)]


def test_monthly_keeps_the_day_of_the_month_on_short_months():
    assert occurrences(date(2027, 1, 31), "monthly", date(2027, 1, 1), date(2027, 4, 30)) == [
        date(2027, 1, 31), date(2027, 2, 28), date(2027, 3, 31), date(2027, 4, 30)]
    assert occurrences(date(2027, 1, 15), "quarterly", date(2027, 1, 1), date(2027, 12, 31)) == [
        date(2027, 1, 15), date(2027, 4, 15), date(2027, 7, 15), date(2027, 10, 15)]
    assert occurrences(date(2028, 2, 29), "yearly", date(2029, 1, 1), date(2032, 12, 31)) == [
        date(2029, 2, 28), date(2030, 2, 28), date(2031, 2, 28), date(2032, 2, 29)]
    # A window years after the first date starts on the right month, not the first one.
    assert occurrences(date(2020, 5, 10), "quarterly", date(2027, 6, 1), date(2027, 9, 30)) == [date(2027, 8, 10)]


def test_same_weekday_each_month_keeps_which_one_it_is():
    # Jan 12 2027 is the 2nd Tuesday.
    assert occurrences(date(2027, 1, 12), "monthly_weekday", date(2027, 1, 1), date(2027, 4, 30)) == [
        date(2027, 1, 12), date(2027, 2, 9), date(2027, 3, 9), date(2027, 4, 13)]
    # Jan 29 2027 is the 5th Friday: months without one use their last Friday.
    assert occurrences(date(2027, 1, 29), "monthly_weekday", date(2027, 2, 1), date(2027, 4, 30)) == [
        date(2027, 2, 26), date(2027, 3, 26), date(2027, 4, 30)]


def test_an_end_date_stops_the_repeat():
    assert occurrences(date(2027, 1, 5), "weekly", date(2027, 1, 1), date(2027, 2, 28), until=date(2027, 1, 12)) == [
        date(2027, 1, 5), date(2027, 1, 12)]


def test_the_calendar_lists_closed_days_bills_pay_days_and_reminders():
    admin = _user()
    run(server.db.settings.update_one({"id": "global"}, {"$set": {"closed_dates": ["2031-07-04", "2031-09-01"]}}))
    run(server.db.settings.delete_many({"id": "payroll_schedule"}))
    run(server.db.settings.insert_one({"id": "payroll_schedule", "cadence": "biweekly",
                                       "anchor_payday": "2031-08-01", "set_on": "2031-07-10"}))
    bill = {"name": f"{TAG} Rent", "payee": "Landlord", "amount": 450.0, "category": "Rent", "payment_method": "card",
            "frequency": "monthly", "next_due": "2031-07-01"}
    assert run(_http.post("/api/admin/bills", headers=_auth(admin), json=bill)).status_code == 200
    made = run(_http.post("/api/admin/calendar/reminders", headers=_auth(admin), json={
        "title": f"{TAG} Cintas delivery", "date": "2031-06-10", "repeat": "every_4_weeks", "notes": "back door"}))
    assert made.status_code == 200, made.text

    body = _notes(admin, "2031-07-01", "2031-07-31")
    assert body["shows_money"] is True
    assert _mine(body, "closed") == [("2031-07-04", "Closed")]                      # September's is outside the month
    assert _mine(body, "bill") == [("2031-07-01", f"Bill: {TAG} Rent")]
    rent = next(i for i in body["items"] if i["kind"] == "bill" and TAG in i["title"])
    assert rent["amount"] == 450.0
    # Biweekly from Aug 1 runs backwards too, but only from the day the schedule took effect.
    assert _mine(body, "payday") == [("2031-07-18", "Pay day")]
    assert _mine(body, "reminder") == [("2031-07-08", f"{TAG} Cintas delivery")]
    cintas = next(i for i in body["items"] if i["kind"] == "reminder" and TAG in i["title"])
    assert cintas["reminder_id"] == made.json()["id"] and cintas["notes"] == "back door"

    # A longer look ahead repeats the bill on every due date, not just the next one.
    ahead = _notes(admin, "2031-07-01", "2031-09-30")
    assert _mine(ahead, "bill") == [(d, f"Bill: {TAG} Rent") for d in ("2031-07-01", "2031-08-01", "2031-09-01")]
    assert [d for d, _ in _mine(ahead, "payday")] == ["2031-07-18", "2031-08-01", "2031-08-15", "2031-08-29",
                                                      "2031-09-12", "2031-09-26"]


def test_an_admin_without_finance_access_sees_no_bills_or_pay_days():
    desk = _user(staff_role="front_desk")
    assert server._perms_for(desk).get("finance_reports") is False
    body = _notes(desk, "2031-07-01", "2031-09-30")
    assert body["shows_money"] is False
    assert {i["kind"] for i in body["items"]} <= {"closed", "reminder"}
    assert ("2031-07-04", "Closed") in _mine(body, "closed")


def _event(name, start_at, end_at, published=True):
    ev = {"id": f"{TAG}-{uuid.uuid4().hex[:8]}", "name": name, "slug": f"tcn-{uuid.uuid4().hex[:8]}",
          "start_at": start_at, "end_at": end_at, "published": published, "location_name": "The Barn"}
    run(server.db.events.insert_one(dict(ev)))
    return ev


def test_events_are_on_the_calendar_every_day_they_cover_in_ohio_time():
    # 7 PM on Friday May 14 in Ohio is May 15 in UTC; it ends 4 PM Sunday the 16th.
    ev = _event(f"{TAG} Howl-o-ween", "2032-05-14T23:00:00Z", "2032-05-16T20:00:00Z", published=False)
    desk = _user(staff_role="front_desk")   # no finance access: events are still shown
    items = [i for i in _notes(desk, "2032-05-01", "2032-05-31")["items"] if i.get("event_id") == ev["id"]]
    assert [(i["date"], i["kind"], i["title"], i["when"]) for i in items] == [
        ("2032-05-14", "event", f"{TAG} Howl-o-ween (draft)", "Starts 7:00 PM"),
        ("2032-05-15", "event", f"{TAG} Howl-o-ween (draft)", ""),
        ("2032-05-16", "event", f"{TAG} Howl-o-ween (draft)", "Ends 4:00 PM"),
    ]
    assert items[0]["location"] == "The Barn" and items[0]["published"] is False
    # Only the days inside the window the calendar asked for.
    clipped = [i["date"] for i in _notes(desk, "2032-05-15", "2032-05-31")["items"] if i.get("event_id") == ev["id"]]
    assert clipped == ["2032-05-15", "2032-05-16"]


def test_a_one_day_event_with_no_end_is_on_its_start_day_and_bad_rows_are_skipped():
    ev = _event(f"{TAG} Pup Picnic", "2032-06-05T14:30:00Z", None)
    run(server.db.events.insert_one({"id": f"{TAG}-broken", "name": f"{TAG} broken", "start_at": "not a date"}))
    items = [i for i in _notes(_user(), "2032-06-01", "2032-06-30")["items"] if i["kind"] == "event" and TAG in i["title"]]
    assert [(i["date"], i["title"], i["when"]) for i in items] == [("2032-06-05", f"{TAG} Pup Picnic", "Starts 10:30 AM")]
    assert items[0]["event_id"] == ev["id"]


def test_photo_specials_are_on_the_calendar_on_the_days_they_run():
    # Weekday evenings and Saturday days, Sundays off, one Wednesday closed.
    closed = {"closed": True}
    sp = {"id": f"{TAG}-{uuid.uuid4().hex[:8]}", "name": f"{TAG} Santa Paws", "slug": f"tcn-{uuid.uuid4().hex[:8]}",
          "start_date": "2032-12-03", "end_date": "2032-12-12", "published": False, "location_name": "Studio",
          "closed_dates": ["2032-12-08"],
          "day_hours": {**{d: {"open": "16:00", "close": "19:00"} for d in
                           ("monday", "tuesday", "wednesday", "thursday", "friday")},
                        "saturday": {"open": "09:00", "close": "15:30"}, "sunday": closed}}
    run(server.db.photo_specials.insert_one(dict(sp)))
    run(server.db.photo_specials.insert_one({"id": f"{TAG}-broken", "name": f"{TAG} broken", "start_date": "nope"}))
    desk = _user(staff_role="front_desk")
    items = [i for i in _notes(desk, "2032-12-01", "2032-12-10")["items"] if i["kind"] == "photo_special" and TAG in i["title"]]
    # Dec 3 2032 is a Friday. Sunday the 5th is off, Wednesday the 8th is closed, the 11th+ is outside the window.
    assert [(i["date"], i["when"]) for i in items] == [
        ("2032-12-03", "4:00 PM – 7:00 PM"), ("2032-12-04", "9:00 AM – 3:30 PM"), ("2032-12-06", "4:00 PM – 7:00 PM"),
        ("2032-12-07", "4:00 PM – 7:00 PM"), ("2032-12-09", "4:00 PM – 7:00 PM"), ("2032-12-10", "4:00 PM – 7:00 PM"),
    ]
    assert all(i["title"] == f"{TAG} Santa Paws (draft)" and i["photo_special_id"] == sp["id"]
               and i["location"] == "Studio" for i in items)
    assert server.photo_special_dates(sp)[:2] == ["2032-12-03", "2032-12-04"]   # the same day rules the booking page uses


def test_a_reminder_can_be_edited_and_deleted():
    admin = _user()
    made = run(_http.post("/api/admin/calendar/reminders", headers=_auth(admin), json={
        "title": f"{TAG} Fire inspection", "date": "2032-03-03", "repeat": "yearly"})).json()
    put = run(_http.put(f"/api/admin/calendar/reminders/{made['id']}", headers=_auth(admin), json={
        "title": f"{TAG} Fire inspection", "date": "2032-03-10", "repeat": "none", "until": "2033-01-01"}))
    assert put.status_code == 200, put.text
    assert put.json()["date"] == "2032-03-10" and put.json()["until"] is None   # a one-time reminder has no end date
    fire = lambda body: [x for x in _mine(body, "reminder") if "Fire" in x[1]]  # noqa: E731
    assert fire(_notes(admin, "2032-03-01", "2033-03-31")) == [("2032-03-10", f"{TAG} Fire inspection")]

    listed = run(_http.get("/api/admin/calendar/reminders", headers=_auth(admin))).json()["reminders"]
    assert any(r["id"] == made["id"] for r in listed)
    assert run(_http.delete(f"/api/admin/calendar/reminders/{made['id']}", headers=_auth(admin))).status_code == 200
    assert fire(_notes(admin, "2032-03-01", "2032-03-31")) == []
    assert run(_http.delete(f"/api/admin/calendar/reminders/{made['id']}", headers=_auth(admin))).status_code == 404


def test_bad_reminders_and_windows_are_refused():
    admin = _user()
    post = lambda body: run(_http.post("/api/admin/calendar/reminders", headers=_auth(admin), json=body)).status_code  # noqa: E731
    assert post({"title": "   ", "date": "2032-01-01"}) == 422
    assert post({"title": f"{TAG} x", "date": "2032-01-10", "repeat": "weekly", "until": "2032-01-01"}) == 422
    assert post({"title": f"{TAG} x", "date": "2032-01-10", "repeat": "daily"}) == 422
    get = lambda s, e: run(_http.get("/api/admin/calendar/notes", headers=_auth(admin), params={"start": s, "end": e})).status_code  # noqa: E731
    assert get("2032-02-01", "2032-01-01") == 422
    assert get("2020-01-01", "2032-01-01") == 422


def test_clients_and_employees_cannot_read_or_add_calendar_notes():
    for role in ("client", "employee"):
        u = _user(role=role)
        assert run(_http.get("/api/admin/calendar/notes", headers=_auth(u))).status_code == 403
        assert run(_http.post("/api/admin/calendar/reminders", headers=_auth(u),
                              json={"title": f"{TAG} nope", "date": "2032-01-01"})).status_code == 403
