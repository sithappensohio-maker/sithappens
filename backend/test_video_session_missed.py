"""A missed video session, a moved one, and the owner's override
(domains/video_sessions). Owner's rules, 2026-11-28:

  * staff press "Client didn't join" (the call is outside the app);
  * a PAID session gets one free new time automatically; missed again, it is
    forfeited and the payment kept;
  * the owner can override: one more new time, forfeit now, or refund —
    recorded with who and why;
  * moving a session ahead of time is not a miss and uses nothing up;
  * a FREE session that is missed is simply closed.

Uses the paying helpers of test_video_session_payment.py (Stripe is
monkeypatched there). Disposable tag TEST_VIDEO_PAY.
"""
from datetime import timedelta

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.video_sessions import sessions
from test_video_session_payment import (  # noqa: F401 — the fixtures are used by name
    LINK, OWNER, _book, _buyer, _pay, _refused, _row, _wednesday, sent, stripe_and_settings,
)

DESK = {"id": "video-missed-desk", "role": "employee", "staff_role": "front_desk", "name": "Dee Desk",
        "permission_overrides": {"booking_edit": True, "pricing": False}}


def _paid(user, when="10:00"):
    booked = _book(user, _wednesday(), when)
    order, _, _ = _pay(user, booked)
    return booked, order


def _started(booked):
    """Put the session in the past, as if its time had come."""
    yesterday = (server.business_today() - timedelta(days=1)).isoformat()
    run(server.db.bookings.update_one({"id": booked["id"]}, {"$set": {"date": yesterday}}))
    return yesterday


def _missed(booked, user=OWNER):
    return run(server.admin_video_session_missed(booked["id"], user))


def _mine(user):
    return run(server.portal_video_sessions(user))["sessions"]


def _move(user, booked, day, when):
    return run(server.portal_move_video_session(booked["id"], server.VideoMoveIn(date=day, time=when), user))


def _override(booked, action, reason="Client's wifi was down", user=OWNER):
    return run(server.admin_override_video_session(booked["id"], server.VideoOverrideIn(action=action, reason=reason), user))


def _order(order):
    return run(server.db.shop_orders.find_one({"id": order["id"]}, {"_id": 0}))


# ───────────────────────────── the first miss: one free new time

def test_a_missed_paid_session_gets_one_free_new_time(sent):
    with _buyer() as user:
        booked, order = _paid(user)
        missed_day = _started(booked)
        sent.clear()
        out = _missed(booked, DESK)   # front desk may mark it
        assert out["state"] == "needs_new_time"
        assert out["missed_count"] == 1 and out["new_times_left"] == 0
        row = _row(booked)
        assert row["status"] == "approved" and row["video"]["needs_new_time"] is True and row["video"]["paid"] is True
        assert row["video"]["missed"][0]["date"] == missed_day and row["video"]["missed"][0]["by_name"] == "Dee Desk"
        mail = [m for m in sent if m["slug"] == "client_video_session_missed"]
        assert len(mail) == 1 and "no charge" in mail[0]["rows"]["What to do"]

        # A second press changes nothing, and sends nothing more.
        assert _missed(booked)["missed_count"] == 1
        assert len([m for m in sent if m["slug"] == "client_video_session_missed"]) == 1

        mine = _mine(user)   # still theirs to act on, though its date has passed
        assert [(s["id"], s["state"], s["can_move"], s["can_join"]) for s in mine] == [(booked["id"], "needs_new_time", True, False)]
        e = _refused(lambda: run(server.cancel_booking(booked["id"], False, user)), 409)   # not a way to a refund
        assert e.block["code"] == "video_missed"

        # The client picks a new time: no payment, confirmed straight away.
        new_day = _wednesday()
        sent.clear()
        moved = _move(user, booked, new_day, "13:00")
        assert moved["state"] == "confirmed" and (moved["date"], moved["time"]) == (new_day, "13:00") and moved["paid"] is True
        after = _row(booked)
        assert "needs_new_time" not in after["video"] and after["video"]["moves"][0]["after_miss"] is True
        assert run(server.db.shop_orders.count_documents({"client_id": user["client_id"]})) == 1, "no second payment"
        assert [m["rows"]["Time"] for m in sent if m["slug"] == "client_booking_approved"] == ["1:00 PM"]
        assert _order(order)["fulfillment_status"] == "fulfilled"


def test_missed_a_second_time_it_is_forfeited_and_the_payment_kept():
    with _buyer() as user:
        booked, order = _paid(user)
        _started(booked)
        _missed(booked)
        _move(user, booked, _wednesday(), "11:00")
        _started(booked)
        out = _missed(booked)
        assert out["state"] == "forfeited" and out["missed_count"] == 2
        row = _row(booked)
        assert row["status"] == "cancelled" and row["no_show"] is True and row["video"]["forfeited"] is True
        assert row["video"]["paid"] is True and not row["video"].get("refunded")
        assert _mine(user) == []
        # The money stays where it is: nothing flagged for a refund, the income row untouched.
        assert _order(order)["fulfillment_status"] == "fulfilled"
        rows = run(server.db.retail_sales.find({"shop_order_id": order["id"]}, {"_id": 0}).to_list(10))
        assert [(r["source_kind"], r["amount"]) for r in rows] == [("tab_payment", 50.0)]
        assert server._cash_revenue(row) == 0.0   # and the closed booking adds nothing


def test_it_can_only_be_marked_missed_once_its_time_has_come():
    with _buyer() as user:
        booked, _ = _paid(user)
        e = _refused(lambda: _missed(booked), 409)
        assert "hasn't started" in e.detail and not _row(booked)["video"].get("needs_new_time")
        unpaid = _book(user, _wednesday())
        _started(unpaid)
        run(server.db.bookings.update_one({"id": unpaid["id"]}, {"$unset": {"video.hold_until": ""}}))
        assert "never paid for" in _refused(lambda: _missed(unpaid), 409).detail
        _refused(lambda: run(server.admin_video_session_missed(booked["id"], {**DESK, "permission_overrides": {"booking_edit": False}})), 403)


def test_a_missed_free_session_is_simply_closed(sent):
    with _buyer() as user:
        made = run(server.admin_schedule_video_session(server.VideoScheduleIn(
            client_id=user["client_id"], dog_id=user["dog_id"], date=_wednesday(), time="10:00", free=True), OWNER))
        _started(made)
        sent.clear()
        out = _missed(made)
        assert out["state"] == "missed" and _row(made)["status"] == "cancelled" and _row(made)["no_show"] is True
        assert not [m for m in sent if m["slug"] == "client_video_session_missed"]
        assert _mine(user) == []


def test_done_settles_a_session_marked_missed_by_mistake():
    with _buyer() as user:
        booked, _ = _paid(user)
        _started(booked)
        _missed(booked)
        done = run(server.admin_video_session_done(booked["id"], OWNER))
        assert done["state"] == "done" and "needs_new_time" not in _row(booked)["video"]


# ───────────────────────────── the owner's override

def test_the_owner_can_allow_another_new_time_and_it_is_recorded():
    with _buyer() as user:
        booked, _ = _paid(user)
        _started(booked)
        _missed(booked)
        _move(user, booked, _wednesday(), "11:00")
        _started(booked)
        assert _missed(booked)["state"] == "forfeited"

        _refused(lambda: _override(booked, "allow_new_time", user=DESK), 403)          # a price decision
        assert "say why" in _refused(lambda: _override(booked, "allow_new_time", reason="  "), 400).detail
        _refused(lambda: _override(booked, "give_it_away"), 400)
        out = _override(booked, "allow_new_time")
        assert out["state"] == "needs_new_time" and out["status"] == "approved"
        row = _row(booked)
        assert not row["video"].get("forfeited") and row["no_show"] is False
        assert row["video"]["overrides"] == [{"action": "allow_new_time", "reason": "Client's wifi was down",
                                              "at": row["video"]["overrides"][0]["at"], "by": OWNER["id"], "by_name": "Pat Owner"}]
        assert _move(user, booked, _wednesday(), "12:00")["state"] == "confirmed"
        # And that extra one is used up like the first: missed again, it is forfeited again.
        _started(booked)
        assert _missed(booked)["state"] == "forfeited"


def test_the_owner_can_forfeit_now_or_send_it_for_a_refund():
    with _buyer() as user:
        waiting, order = _paid(user, "10:00")
        _started(waiting)
        _missed(waiting)
        out = _override(waiting, "forfeit", "Third time this month")
        assert out["state"] == "forfeited" and _mine(user) == []
        assert _order(order)["fulfillment_status"] == "fulfilled"
        _refused(lambda: _override(waiting, "forfeit"), 409)   # already closed

        # Changed their mind: refund it instead. The order goes in front of a person, with the reason.
        out = _override(waiting, "refund", "They called to explain")
        assert out["state"] == "forfeited" or out["status"] == "cancelled"
        fresh = _order(order)
        assert fresh["fulfillment_status"] == "needs_attention"
        assert "They called to explain" in fresh["lines"][0]["fulfillment_error"]
        req = [server.ShopRefundLineIn(item_id=fresh["lines"][0]["item_id"], quantity=1)]
        assert run(server._build_shop_refund_plan(fresh, req))["amount"] == 50.0
        assert [o["action"] for o in _row(waiting)["video"]["overrides"]] == ["forfeit", "refund"]


def test_an_override_needs_something_to_override():
    with _buyer() as user:
        booked, _ = _paid(user)
        e = _refused(lambda: _override(booked, "allow_new_time"), 409)   # not missed: just move it
        assert "Move" in e.detail
        run(server.db.bookings.update_one({"id": booked["id"]}, {"$set": {"date": server.business_today().isoformat()}}))
        run(server.admin_video_session_done(booked["id"], OWNER))
        _refused(lambda: _override(booked, "refund"), 409)               # done is done
        free = run(server.admin_schedule_video_session(server.VideoScheduleIn(
            client_id=user["client_id"], dog_id=user["dog_id"], date=_wednesday(), time="14:00", free=True), OWNER))
        _refused(lambda: _override(free, "refund"), 409)                 # nothing was paid
        _refused(lambda: _override(free, "forfeit"), 409)


# ───────────────────────────── moving ahead of time

def test_moving_ahead_of_time_is_not_a_miss_and_uses_nothing_up():
    with _buyer() as user, _buyer() as stranger:
        booked, _ = _paid(user, "10:00")
        day = _wednesday()
        other, _ = _paid(stranger, "13:00")
        run(server.db.bookings.update_one({"id": other["id"]}, {"$set": {"date": day}}))
        _refused(lambda: _move(stranger, booked, day, "11:00"), 403)                       # not theirs
        assert _refused(lambda: _move(user, booked, day, "13:30"), 409).block["code"] == "slot_taken"
        assert _refused(lambda: _move(user, booked, day, "07:00"), 409).block["code"] == "outside_hours"
        moved = _move(user, booked, day, "11:00")
        assert (moved["date"], moved["time"], moved["state"], moved["missed_count"]) == (day, "11:00", "confirmed", 0)
        staff_view = next(s for s in run(server.admin_video_sessions(OWNER))["sessions"] if s["id"] == booked["id"])
        assert staff_view["new_times_left"] == 1 and staff_view["bucket"] == "upcoming"
        assert _row(booked)["video"]["moves"][0]["after_miss"] is False
        # Its new hour is held (and only that hour).
        grid = {s["time"]: s["available"] for s in run(server.video_session_slots(date_str=day, user=OWNER))["slots"]}
        assert grid["11:00"] is False and grid["10:30"] is False and grid["10:00"] is True and grid["12:00"] is True


def test_a_client_needs_notice_to_move_but_staff_do_not():
    with _buyer() as user:
        booked, _ = _paid(user)
        tomorrow = (server.business_today() + timedelta(days=1)).isoformat()
        run(server.db.bookings.update_one({"id": booked["id"]}, {"$set": {"date": tomorrow, "time": "00:30"}}))   # under 24 hours away
        assert _mine(user)[0]["can_move"] is False
        e = _refused(lambda: _move(user, booked, _wednesday(), "11:00"), 409)
        assert e.block["code"] == "move_cutoff" and "24 hours" in e.detail
        day = _wednesday()
        moved = run(server.admin_move_video_session(booked["id"], server.VideoMoveIn(date=day, time="19:00"), DESK))
        assert (moved["date"], moved["time"]) == (day, "19:00")   # staff: any free time, even outside the client hours
        assert _mine(user)[0]["can_move"] is True and _row(booked)["video"].get("missed_count", 0) == 0


def test_staff_see_a_missed_session_waiting_for_its_new_time():
    with _buyer() as user:
        booked, _ = _paid(user)
        _started(booked)
        _missed(booked)
        listed = next(s for s in run(server.admin_video_sessions(OWNER))["sessions"] if s["id"] == booked["id"])
        assert listed["bucket"] == "waiting" and listed["needs_new_time"] is True and listed["missed"][0]["by_name"] == "Pat Owner"
        day = _wednesday()
        run(server.admin_move_video_session(booked["id"], server.VideoMoveIn(date=day, time="15:00"), OWNER))   # staff pick it for them
        assert _row(booked)["video"].get("needs_new_time") is None and _mine(user)[0]["state"] == "confirmed"
        assert sessions.new_times_left(_row(booked)) == 0
