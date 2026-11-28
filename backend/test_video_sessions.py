"""Video Help Sessions — a call with a trainer, booked like an appointment
(domains/video_sessions). Owner request, 2026-11-28.

These pin the first slice:

  * the service exists once, and no ordinary booking screen offers it;
  * the call link and hours are validated, and clients are offered nothing
    until a link is saved;
  * staff schedule a FREE session (that takes the `pricing` permission); a
    paid one is the client's to book;
  * a session holds the operator's time against lessons and other sessions;
  * no dog comes in: no check-in, and it is on no board of dogs on site;
  * "Session done" closes it with no money on the booking.

Disposable tag TEST_VIDEO_SESSIONS.
"""
import uuid
from datetime import timedelta

import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.bookings import guards, spans
from domains.video_sessions import sessions

TAG = "TEST_VIDEO_SESSIONS"
OWNER = {"id": "video-owner", "role": "admin", "name": "Pat Owner"}
# Front desk may book, but giving a session away is a price decision.
DESK = {"id": "video-desk", "role": "employee", "staff_role": "front_desk", "name": "Dee Desk",
        "permission_overrides": {"booking_edit": True, "pricing": False}}
LINK = "https://meet.example.com/abc-defg-hij"
G = vars(server)


def _weekday(days_ahead: int, weekday: int = 2) -> str:
    """A Wednesday (by default) at least `days_ahead` days from today."""
    day = server.business_today() + timedelta(days=days_ahead)
    while day.weekday() != weekday:
        day += timedelta(days=1)
    return day.isoformat()


def _settings(**over):
    body = {"enabled": True, "join_url": LINK, "min_lead_hours": 12, "max_advance_days": 365,
            "hours": sessions.default_hours(), **over}
    return run(server.admin_save_video_session_settings(server.VideoSettingsIn(**body), OWNER))


@pytest.fixture
def family():
    cid, did = f"{TAG}-c-{uuid.uuid4().hex[:6]}", f"{TAG}-d-{uuid.uuid4().hex[:6]}"
    run(server.db.clients.insert_one({"id": cid, "name": f"{TAG} Robin Vale", "email": f"{uuid.uuid4().hex[:8]}@example.com",
                                      "client_status": "active", "created_at": server.now_iso()}))
    run(server.db.dogs.insert_one({"id": did, "name": "Biscuit", "owner_id": cid}))   # no vaccines on file, on purpose
    _settings()
    yield {"cid": cid, "did": did, "user": {"id": f"u-{cid}", "role": "client", "client_id": cid, "name": "Robin"}}
    run(server.db.bookings.delete_many({"client_id": cid}))
    run(server.db.dogs.delete_many({"id": did}))
    run(server.db.clients.delete_many({"id": cid}))


def _schedule(family, day, when="10:00", user=OWNER, **over):
    body = server.VideoScheduleIn(client_id=family["cid"], dog_id=family["did"], date=day, time=when,
                                  **{"free": True, "free_reason": "long-time client", **over})
    return run(server.admin_schedule_video_session(body, user))


def _row(session_id):
    return run(server.db.bookings.find_one({"id": session_id}, {"_id": 0}))


# ───────────────────────────── the service

def test_the_service_is_made_once_and_no_booking_screen_offers_it(family):
    first, second = run(sessions.service(G)), run(sessions.service(G))
    assert first["id"] == second["id"]
    assert run(server.db.services.count_documents({"slug": sessions.SLUG})) == 1
    assert first["base_price"] == 50.0 and first["duration_minutes"] == 60 and first[guards.VIDEO_SESSION_ONLY] is True

    assert first["id"] not in {s["id"] for s in run(server.list_services(user=family["user"]))}
    assert first["id"] not in {s["id"] for s in run(server.public_list_services())}
    as_staff = {s["id"]: s for s in run(server.list_services(user=OWNER))}
    assert as_staff[first["id"]][guards.VIDEO_SESSION_ONLY] is True

    for user in (family["user"], OWNER):
        body = server.BookingIn(dog_id=family["did"], date=_weekday(20), service_type="other", service_id=first["id"],
                                override_capacity=True, override_vaccines=True)
        with pytest.raises(HTTPException) as err:
            run(server.create_booking(body=body, user=user))
        assert err.value.block["code"] == "video_session_only"


# ───────────────────────────── settings

def test_clients_are_offered_nothing_until_a_call_link_is_saved(family):
    saved = _settings(join_url="")
    assert saved["open_to_clients"] is False
    assert run(server.video_session_info(family["user"]))["available"] is False
    grid = run(server.video_session_slots(date_str=_weekday(20), user=family["user"]))
    assert grid["closed"] is True and grid["unavailable"] is True and grid["slots"] == []
    # Staff can still schedule one (they will share the link another way).
    assert any(s["available"] for s in run(server.video_session_slots(date_str=_weekday(20), user=OWNER))["slots"])

    assert _settings()["open_to_clients"] is True
    info = run(server.video_session_info(family["user"]))
    assert info["available"] is True and info["price"] == 50.0 and info["duration_minutes"] == 60


@pytest.mark.parametrize("bad", ["meet.example.com/abc", "http://meet.example.com/abc", "https://meet .example.com/abc", "javascript:alert(1)"])
def test_a_call_link_must_be_an_https_address(family, bad):
    with pytest.raises(HTTPException) as err:
        _settings(join_url=bad)
    assert err.value.status_code == 400 and "https://" in err.value.detail
    assert sessions.config(run(server.get_settings()))["join_url"] == LINK   # the good one is kept


def test_hours_need_real_times_in_order(family):
    hours = sessions.default_hours()
    hours["monday"] = {"open": "16:00", "close": "10:00", "closed": False}
    with pytest.raises(HTTPException) as err:
        _settings(hours=hours)
    assert "Monday" in err.value.detail
    hours["monday"] = {"open": "", "close": "", "closed": True}
    assert _settings(hours=hours)["hours"]["monday"]["closed"] is True


def test_only_someone_who_manages_settings_saves_them(family):
    with pytest.raises(HTTPException) as err:
        run(server.require_admin_and_permission("settings")(DESK))
    assert err.value.status_code == 403


# ───────────────────────────── open times

def test_a_client_sees_the_saved_hours_and_staff_see_the_whole_day(family):
    day = _weekday(20)
    client = run(server.video_session_slots(date_str=day, user=family["user"]))
    # 10:00–16:00, an hour long: the last start is 3 PM.
    assert [s["time"] for s in client["slots"]][0] == "10:00" and client["slots"][-1]["time"] == "15:00"
    assert client["duration_minutes"] == 60 and all(s["available"] for s in client["slots"])
    staff = run(server.video_session_slots(date_str=day, user=OWNER))
    assert staff["slots"][0]["time"] == "07:00" and staff["slots"][-1]["time"] == "20:00"


def test_a_client_is_not_offered_a_closed_day_a_holiday_or_too_far_ahead(family):
    assert run(server.video_session_slots(date_str=_weekday(20, weekday=6), user=family["user"]))["closed"] is True   # Sunday
    holiday = _weekday(20)
    before = run(server.get_settings()).get("closed_dates") or []
    run(server.db.settings.update_one({"id": "global"}, {"$set": {"closed_dates": [*before, holiday]}}))
    try:
        assert run(server.video_session_slots(date_str=holiday, user=family["user"]))["closed"] is True
        assert run(server.video_session_slots(date_str=holiday, user=OWNER))["closed"] is False   # staff may still pick it
    finally:
        run(server.db.settings.update_one({"id": "global"}, {"$set": {"closed_dates": before}}))
    _settings(max_advance_days=10)
    assert run(server.video_session_slots(date_str=_weekday(20), user=family["user"]))["closed"] is True


def test_a_client_needs_the_notice_the_owner_set(family):
    _settings(min_lead_hours=24 * 30)
    assert not any(s["available"] for s in run(server.video_session_slots(date_str=_weekday(20), user=family["user"]))["slots"])
    assert all(s["available"] for s in run(server.video_session_slots(date_str=_weekday(40), user=family["user"]))["slots"])


# ───────────────────────────── scheduling

def test_staff_schedule_a_free_session_with_no_money_on_the_booking(family):
    day = _weekday(20)
    made = _schedule(family, day, "10:00")
    assert made["state"] == "confirmed" and made["free"] is True and made["join_url"] == LINK
    row = _row(made["id"])
    assert row["status"] == "approved" and row["service_type"] == "other" and row[sessions.FLAG] is True
    assert row["time"] == "10:00" and row["duration_minutes"] == 60 and row["dog_name"] == "Biscuit"
    assert row["estimated_price"] == 0.0 and row["balance_due"] == 0.0 and "actual_price" not in row
    assert row["video"]["free_reason"] == "long-time client" and row["video"]["free_by"] == OWNER["id"]
    assert row["video"]["price"] == 50.0 and row["video"]["booked_by"] == "staff"
    assert server._cash_revenue(row) == 0.0


def test_making_a_session_free_takes_the_pricing_permission(family):
    with pytest.raises(HTTPException) as err:
        _schedule(family, _weekday(20), user=DESK)
    assert err.value.status_code == 403 and "pricing" in err.value.detail
    with pytest.raises(HTTPException) as err:
        _schedule(family, _weekday(20), free=False)
    # Neither free nor paid for at the desk (test_video_session_in_person.py): staff must choose.
    assert err.value.status_code == 400 and "take payment for it now, or make it free" in err.value.detail
    assert run(server.db.bookings.count_documents({"client_id": family["cid"]})) == 0


def test_a_session_is_refused_for_another_familys_dog_or_a_past_time(family):
    stray = f"{TAG}-d-{uuid.uuid4().hex[:6]}"
    run(server.db.dogs.insert_one({"id": stray, "name": "Stray", "owner_id": "someone-else"}))
    try:
        with pytest.raises(HTTPException) as err:
            run(server.admin_schedule_video_session(server.VideoScheduleIn(
                client_id=family["cid"], dog_id=stray, date=_weekday(20), time="10:00", free=True), OWNER))
        assert err.value.status_code == 404
    finally:
        run(server.db.dogs.delete_many({"id": stray}))
    yesterday = (server.business_today() - timedelta(days=1)).isoformat()
    with pytest.raises(HTTPException) as err:
        _schedule(family, yesterday)
    assert err.value.status_code == 409


def test_a_session_holds_its_hour_against_lessons_and_other_sessions(family):
    day = _weekday(27)
    made = _schedule(family, day, "13:00")
    grid = {s["time"]: s["available"] for s in run(server.video_session_slots(date_str=day, user=OWNER))["slots"]}
    assert grid["12:00"] is True and grid["12:30"] is False and grid["13:00"] is False and grid["13:30"] is False and grid["14:00"] is True
    with pytest.raises(HTTPException) as err:
        _schedule(family, day, "13:30")
    assert err.value.status_code == 409 and err.value.block["code"] == "slot_taken"
    # A lesson can't go on top of it either.
    lesson = server.BookingIn(dog_id=family["did"], date=day, service_type="training", time="13:30")
    with pytest.raises(HTTPException) as err:
        run(server._assert_capacity_available(lesson, run(server.get_settings()), None))
    assert err.value.status_code == 409
    # Cancelled, the hour is free again.
    run(server.db.bookings.update_one({"id": made["id"]}, {"$set": {"status": "cancelled"}}))
    assert _schedule(family, day, "13:30")["time"] == "13:30"


# ───────────────────────────── no dog on site

def test_a_session_today_is_on_no_board_and_cannot_be_checked_in(family):
    made = _schedule(family, _weekday(20))
    today = server.business_today().isoformat()
    run(server.db.bookings.update_one({"id": made["id"]}, {"$set": {"date": today}}))
    assert run(server.db.bookings.count_documents({"id": made["id"], **spans.on_site_query(today)})) == 0
    assert run(server.db.bookings.count_documents({"id": made["id"], **spans.on_day_query(today)})) == 0
    assert spans.on_site(_row(made["id"]), today) is None
    # Front Desk roster, Care Board, Kennel Board, run sheet, End of Day care count.
    for board in (server.employee_roster_today(OWNER), server.care_board_today(OWNER), server.get_kennel_board(OWNER),
                  server.run_sheet(OWNER, today)):
        assert made["id"] not in str(run(board))
    before = run(server.end_of_day_domain.care_totals(today))
    run(server.db.bookings.update_one({"id": made["id"]}, {"$set": {"status": "cancelled"}}))
    assert run(server.end_of_day_domain.care_totals(today)) == before   # it was never counted
    run(server.db.bookings.update_one({"id": made["id"]}, {"$set": {"status": "approved"}}))
    with pytest.raises(HTTPException) as err:
        run(server.check_in(made["id"], None, OWNER))
    assert err.value.status_code == 409 and "video session" in err.value.detail
    assert not _row(made["id"]).get("checked_in_at")


# ───────────────────────────── done

def test_session_done_closes_it_once_with_nothing_owed_or_earned(family):
    made = _schedule(family, _weekday(20))
    with pytest.raises(HTTPException) as err:   # not before the day
        run(server.admin_video_session_done(made["id"], OWNER))
    assert err.value.status_code == 409 and "on the day" in err.value.detail
    run(server.db.bookings.update_one({"id": made["id"]}, {"$set": {"date": server.business_today().isoformat()}}))
    done = run(server.admin_video_session_done(made["id"], DESK))   # front desk may finish one
    assert done["state"] == "done" and done["done_by_name"] == "Dee Desk"
    row = _row(made["id"])
    assert row["status"] == "completed" and row["actual_price"] == 0.0 and row["payment_status"] == "comped"
    assert not row.get("checked_out_at") and not row.get("paid_at") and server._cash_revenue(row) == 0.0
    stamp = row["video"]["done_at"]
    assert run(server.admin_video_session_done(made["id"], OWNER))["state"] == "done"
    assert _row(made["id"])["video"]["done_at"] == stamp   # a second press changes nothing


def test_an_unpaid_or_cancelled_session_cannot_be_marked_done(family):
    made = _schedule(family, _weekday(20))
    today = server.business_today().isoformat()
    run(server.db.bookings.update_one({"id": made["id"]}, {"$set": {"date": today, "video.free": False}}))
    with pytest.raises(HTTPException) as err:
        run(server.admin_video_session_done(made["id"], OWNER))
    assert err.value.status_code == 409 and "paid" in err.value.detail
    run(server.db.bookings.update_one({"id": made["id"]}, {"$set": {"video.free": True, "status": "cancelled"}}))
    with pytest.raises(HTTPException) as err:
        run(server.admin_video_session_done(made["id"], OWNER))
    assert err.value.status_code == 409 and "cancelled" in err.value.detail


# ───────────────────────────── cancelling

def test_every_cancel_button_uses_the_sessions_own_rules(family):
    made = _schedule(family, _weekday(20), "10:00")
    with pytest.raises(HTTPException) as err:   # never a cancellation charge
        run(server.cancel_booking(made["id"], True, OWNER))
    assert err.value.status_code == 409 and "no cancellation charge" in err.value.detail
    stranger = {"id": "u-x", "role": "client", "client_id": "someone-else"}
    with pytest.raises(HTTPException) as err:
        run(server.cancel_booking(made["id"], False, stranger))
    assert err.value.status_code == 403
    assert run(server.cancel_booking(made["id"], False, family["user"])) == {"ok": True, "forfeit": False, "cancellation_fee": 0}
    row = _row(made["id"])
    assert row["status"] == "cancelled" and row["video"]["cancelled_by_role"] == "client"
    assert row.get("balance_due") == 0.0 and not row.get("cancellation_charged")
    assert run(server.cancel_booking(made["id"], False, OWNER))["ok"] is True   # again: nothing changes
    assert run(server.db.payment_ledger.count_documents({"booking_id": made["id"]})) == 0


def test_a_clients_notice_is_counted_from_the_call_itself(family):
    # Tomorrow at 8 PM is more than 24 hours away only before 8 PM today, so
    # use the day after: at least 24 hours of notice whatever the clock says.
    soon = (server.business_today() + timedelta(days=1)).isoformat()
    later = (server.business_today() + timedelta(days=2)).isoformat()
    inside = _schedule(family, soon, "07:00")       # under 24 hours' notice from any time today
    outside = _schedule(family, later, "20:00")     # over 24 hours' notice from any time today
    with pytest.raises(HTTPException) as err:
        run(server.cancel_booking(inside["id"], False, family["user"]))
    assert err.value.block["code"] == "cancel_cutoff" and "7:00 AM" in err.value.detail
    assert run(server.cancel_booking(inside["id"], False, OWNER))["ok"] is True   # staff are not held to it
    assert run(server.cancel_booking(outside["id"], False, family["user"]))["ok"] is True


# ───────────────────────────── lists and the call link

def test_the_client_has_the_call_link_as_soon_as_the_session_is_confirmed(family):
    """Owner's test, 2026-11-28: the email had the link but the portal showed
    nothing until half an hour before. The portal now gives it once the
    session is confirmed; `can_join` only says whether it is time yet."""
    made = _schedule(family, _weekday(20), "10:00")
    mine = run(server.portal_video_sessions(family["user"]))["sessions"]
    assert [s["id"] for s in mine] == [made["id"]]
    assert mine[0]["join_url"] == LINK and mine[0]["can_join"] is False and "client_name" not in mine[0]

    row = _row(made["id"])
    start = sessions._start(G, row)
    assert sessions.join_open(G, row, start - timedelta(minutes=31)) is False
    assert sessions.join_open(G, row, start - timedelta(minutes=29)) is True
    assert sessions.join_open(G, row, start + timedelta(minutes=119)) is True
    assert sessions.join_open(G, row, start + timedelta(minutes=121)) is False
    # Never while it is unpaid, cancelled, done, or waiting for a new time after a miss.
    for closed in ({**row, "video": {**row["video"], "free": False}}, {**row, "status": "cancelled"},
                   {**row, "status": "completed"}, {**row, "video": {**row["video"], "needs_new_time": True}}):
        assert sessions.joinable(closed) is False and sessions.join_open(G, closed, start) is False
        assert sessions.view(G, closed, join_url=LINK, staff=False, now=start)["join_url"] == ""
    # No link saved in Setup: there is nothing to give.
    assert sessions.view(G, row, join_url="", staff=False, now=start)["join_url"] == ""


def test_staff_see_every_live_session_and_whether_they_may_make_one_free(family):
    made = _schedule(family, _weekday(20))
    listed = run(server.admin_video_sessions(OWNER))
    mine = next(s for s in listed["sessions"] if s["id"] == made["id"])
    assert mine["bucket"] == "upcoming" and mine["client_name"].endswith("Robin Vale") and listed["can_make_free"] is True
    assert run(server.admin_video_sessions(DESK))["can_make_free"] is False
    # One nobody marked done stays in front of staff, however old.
    old = (server.business_today() - timedelta(days=90)).isoformat()
    run(server.db.bookings.update_one({"id": made["id"]}, {"$set": {"date": old}}))
    assert next(s for s in run(server.admin_video_sessions(OWNER))["sessions"] if s["id"] == made["id"])["bucket"] == "past"
    with pytest.raises(HTTPException) as err:   # the staff list is staff's
        run(server.require_employee_or_admin(family["user"]))
    assert err.value.status_code == 403


def test_it_shows_on_the_calendar_as_a_timed_video_session(family):
    day = _weekday(20)
    made = _schedule(family, day, "11:00")
    events = run(server.calendar_events(OWNER, day, day))
    mine = [e for e in events if e.get("id") == made["id"]]
    assert mine and mine[0]["title"] == "Biscuit (video session)"
    assert "11:00" in str(mine[0].get("start"))   # a timed event, not an all-day one
