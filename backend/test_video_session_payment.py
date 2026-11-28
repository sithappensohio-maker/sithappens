"""A client books a Video Help Session and pays for it in one go
(domains/video_sessions/shop_line.py). Owner request, 2026-11-28.

The booking is saved first, unpaid, holding its time; the $50 is a line on
the Shop's one checkout; when the payment lands the session is confirmed.
These pin the money and the hold:

  * the amount comes from the booking, never from the cart;
  * paying confirms the session once, files the income once (never as
    merchandise), and "Session done" adds nothing to it;
  * an unpaid booking holds its time only until its hold runs out;
  * a payment that lands on a booking that can no longer take it goes to
    "needs attention" instead of confirming something wrong;
  * cancelling a paid session puts the order in front of a person, and a
    refund cancels the session.

Stripe is monkeypatched, same as test_shop_booking_addons.py.
Disposable tag TEST_VIDEO_PAY.
"""
import contextlib
import itertools
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import daily_jobs
import email_service
import server
from _test_loop import run
from domains.video_sessions import sessions, shop_line

TAG = "TEST_VIDEO_PAY"
OWNER = {"id": "video-pay-owner", "role": "admin", "name": "Pat Owner"}
LINK = "https://meet.example.com/pay-room"
G = vars(server)


class _Fake(dict):
    __getattr__ = dict.__getitem__


@pytest.fixture(autouse=True)
def stripe_and_settings():
    saved = (server.STRIPE_ONLINE_ENABLED, server.STRIPE_SECRET_KEY,
             server.stripe.Customer.create, server.stripe.checkout.Session.create)
    server.STRIPE_ONLINE_ENABLED, server.STRIPE_SECRET_KEY = True, "sk_test_fake"
    server.stripe.Customer.create = lambda **kw: _Fake(id="cus_" + uuid.uuid4().hex[:8])
    server.stripe.checkout.Session.create = lambda **kw: _Fake(id="cs_" + uuid.uuid4().hex[:8], url="https://checkout.stripe.com/test/fake")
    run(server.admin_save_video_session_settings(server.VideoSettingsIn(
        enabled=True, join_url=LINK, min_lead_hours=12, max_advance_days=365, hours=sessions.default_hours()), OWNER))
    svc = run(sessions.service(G))
    run(server.db.services.update_one({"id": svc["id"]}, {"$set": {"base_price": 50.0, "active": True}}))
    try:
        yield
    finally:
        (server.STRIPE_ONLINE_ENABLED, server.STRIPE_SECRET_KEY,
         server.stripe.Customer.create, server.stripe.checkout.Session.create) = saved


@pytest.fixture
def sent(monkeypatch):
    out = []

    async def capture(*, slug, to_email, ctx=None, rows=None, **kw):
        out.append({"slug": slug, "to": to_email, "ctx": ctx or {}, "rows": dict(rows or [])})
        return True
    monkeypatch.setattr(email_service, "_dispatch", capture)
    return out


@contextlib.contextmanager
def _buyer(**fields):
    cid, did = f"{TAG}-c-{uuid.uuid4().hex[:8]}", f"{TAG}-d-{uuid.uuid4().hex[:8]}"
    run(server.db.clients.insert_one({"id": cid, "name": f"{TAG} Robin Vale", "email": f"{uuid.uuid4().hex[:8]}@example.com",
                                      "client_status": "active", "created_at": "2026-01-01T00:00:00Z", **fields}))
    run(server.db.dogs.insert_one({"id": did, "name": "Biscuit", "owner_id": cid}))
    try:
        yield {"id": f"u-{cid}", "role": "client", "client_id": cid, "name": "Robin", "dog_id": did}
    finally:
        orders = [o["id"] for o in run(server.db.shop_orders.find({"client_id": cid}, {"_id": 0, "id": 1}).to_list(50))]
        for coll in ("shop_orders", "shop_checkout_claims", "shop_payment_attempts", "payments", "bookings"):
            run(server.db[coll].delete_many({"client_id": cid}))
        run(server.db.retail_sales.delete_many({"shop_order_id": {"$in": orders}}))
        run(server.db.dogs.delete_many({"id": did}))
        run(server.db.clients.delete_many({"id": cid}))


# Every test deletes its own bookings, so the weeks can be reused: cycling keeps
# each test's dates distinct without running out when several files share this.
_day_offset = itertools.cycle(range(30, 340, 7))


def _wednesday() -> str:
    """Another Wednesday, well ahead, on each call (so times never collide within a test)."""
    day = server.business_today() + timedelta(days=next(_day_offset))
    while day.weekday() != 2:
        day += timedelta(days=1)
    return day.isoformat()


def _book(user, day, when="10:00", **over):
    return run(server.portal_book_video_session(server.VideoBookIn(dog_id=user["dog_id"], date=day, time=when, **over), user))


def _line(booked):
    return server.ShopCartItemIn(kind="video_session", ref_id=shop_line.ref_id_for(booked["id"]), quantity=1)


def _checkout(user, items):
    return run(server.create_shop_checkout(server.ShopCheckoutIn(items=items, idempotency_key=f"{TAG}-{uuid.uuid4().hex}"), user))


def _session_for(out):
    order = run(server.db.shop_orders.find_one({"id": out["order_id"]}, {"_id": 0}))
    attempt = run(server.db.shop_payment_attempts.find_one({"shop_order_id": order["id"]}, {"_id": 0}))
    session = _Fake(id=attempt["stripe_checkout_session_id"], payment_status="paid", currency="usd",
                    amount_total=server._stripe_amount_cents(order["total"]),
                    metadata={"sithappens_shop_order_id": order["id"], "sithappens_attempt_id": attempt["id"]})
    return order, attempt, session


def _land(out):
    """The card payment arrives (the Stripe webhook)."""
    order, attempt, session = _session_for(out)
    run(server._apply_shop_payment(attempt, session))
    return run(server.db.shop_orders.find_one({"id": order["id"]}, {"_id": 0})), attempt, session


def _pay(user, booked):
    return _land(_checkout(user, [_line(booked)]))


def _row(booked):
    return run(server.db.bookings.find_one({"id": booked["id"]}, {"_id": 0}))


def _lapse(booked):
    run(server.db.bookings.update_one({"id": booked["id"]}, {"$set": {
        "video.hold_until": (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()}}))


def _refused(fn, status):
    with pytest.raises(HTTPException) as err:
        fn()
    assert err.value.status_code == status, (err.value.status_code, err.value.detail)
    return err.value


# ───────────────────────────── book, pay, confirmed

def test_booking_holds_the_time_unpaid_and_paying_confirms_it_once(sent):
    with _buyer() as user:
        day = _wednesday()
        booked = _book(user, day, "10:00", notes="Pulls on the lead")
        assert booked["state"] == "awaiting_payment" and booked["join_url"] == "" and booked["price"] == 50.0
        assert booked["pay"] == {"kind": "video_session", "ref_id": f"vs:{booked['id']}", "amount": 50.0}
        row = _row(booked)
        assert row["status"] == "approved" and row["estimated_price"] == 0.0 and row["video"]["hold_until"]
        assert row["video"]["booked_by"] == "client" and row["notes"] == "Pulls on the lead"
        assert not sent, "nothing is confirmed until it is paid"

        order, attempt, session = _pay(user, booked)
        assert order["total"] == 50.0 and order["tax_amount"] == 0 and order["discount_amount"] == 0
        assert order["status"] == "paid" and order["fulfillment_status"] == "fulfilled"
        assert order["lines"][0]["taxable"] is False and "Biscuit" in order["lines"][0]["name"]
        paid = _row(booked)["video"]
        assert paid["paid"] is True and paid["paid_amount"] == 50.0 and paid["paid_order_id"] == order["id"]
        assert "hold_until" not in paid
        mine = run(server.portal_video_sessions(user))["sessions"]
        assert [(s["id"], s["state"], s["paid"]) for s in mine] == [(booked["id"], "confirmed", True)] and "pay" not in mine[0]

        mail = [m for m in sent if m["slug"] == "client_booking_approved"]
        assert len(mail) == 1 and mail[0]["rows"]["Service"] == "Video Help Session"
        assert mail[0]["rows"]["Time"] == "10:00 AM" and mail[0]["rows"]["Join the call"] == LINK

        # The same payment delivered again (webhook replay, Retry Fulfillment) changes nothing.
        run(server._apply_shop_payment(attempt, session))
        run(shop_line.fulfill_line(order, order["lines"][0]))
        assert _row(booked)["video"] == paid
        assert len([m for m in sent if m["slug"] == "client_booking_approved"]) == 1


def _video_line(day):
    """What Finance shows on its "Video Sessions" line: (this week's tile, the range total)."""
    week = run(server.weekly_summary(OWNER, ref_date=day))
    tile = next((b for b in week["by_service"] if b["name"] == "Video Sessions"), {"total": 0.0, "count": 0})
    assert week["video_sessions_total"] == tile["total"] and week["video_sessions_count"] == tile["count"]
    # ...and that is the only line for them: the service row itself (whose bookings never
    # carry money) must not add a second "Video Help Session · $0" tile beside it.
    assert "Video Help Session" not in [b["name"] for b in week["by_service"]]
    return tile["total"], tile["count"], run(server.summary_range(OWNER, start_date=day, end_date=day))["video_sessions_total"]


def test_the_income_is_filed_once_not_as_merchandise_and_done_adds_nothing():
    today = server.business_today().isoformat()
    with _buyer() as user:
        before = _video_line(today)
        booked = _book(user, _wednesday())
        order, _, _ = _pay(user, booked)
        rows = run(server.db.retail_sales.find({"shop_order_id": order["id"]}, {"_id": 0}).to_list(10))
        assert [(r["source_kind"], r["amount"], r.get("tax_amount")) for r in rows] == [("tab_payment", 50.0, 0.0)]
        assert rows[0]["payment_id"] and "Video Help Session" in rows[0]["description"]
        # Finance gives video sessions a line of their own (it used to be lumped
        # into "Invoice / Account Payments"), told by the session the row paid for.
        assert rows[0]["video_booking_id"] == booked["id"]
        assert server._finance_income_category(rows[0]) == "video_sessions"
        assert server.FINANCE_INCOME_CATEGORY_LABELS["video_sessions"] == "Video Sessions"
        assert server._finance_income_category({"source_kind": "tab_payment", "amount": 20.0}) == "account_payments"
        after = _video_line(today)
        assert (round(after[0] - before[0], 2), after[1] - before[1], round(after[2] - before[2], 2)) == (50.0, 1, 50.0)
        # "Session done" closes it with no money on the booking: nothing is counted twice.
        run(server.db.bookings.update_one({"id": booked["id"]}, {"$set": {"date": server.business_today().isoformat()}}))
        done = run(server.admin_video_session_done(booked["id"], OWNER))
        row = _row(booked)
        assert done["state"] == "done" and row["payment_status"] == "paid" and row["actual_price"] == 0.0
        assert server._cash_revenue(row) == 0.0 and not row.get("paid_at")
        assert len(run(server.db.retail_sales.find({"shop_order_id": order["id"]}).to_list(10))) == 1


def test_the_amount_comes_from_the_booking_never_from_the_cart():
    with _buyer() as user, _buyer() as stranger:
        mine, theirs = _book(user, _wednesday()), _book(stranger, _wednesday())
        _refused(lambda: _checkout(user, [_line(theirs)]), 404)                         # someone else's booking
        _refused(lambda: _checkout(user, [server.ShopCartItemIn(kind="video_session", ref_id="vs:", quantity=1)]), 404)
        _refused(lambda: _checkout(user, [server.ShopCartItemIn(kind="video_session", ref_id=_line(mine).ref_id, quantity=2)]), 422)
        _refused(lambda: run(server._price_shop_cart([_line(mine)], client_id=None, is_guest=True)), 403)
        # A price change after booking does not change what this booking owes.
        svc = run(sessions.service(G))
        run(server.db.services.update_one({"id": svc["id"]}, {"$set": {"base_price": 80.0}}))
        priced = run(server._price_shop_cart([_line(mine)], client_id=user["client_id"]))
        assert priced["total"] == 50.0 and priced["discount_amount"] == 0 and priced["lines"][0]["taxable"] is False
        _pay(user, mine)
        e = _refused(lambda: _checkout(user, [_line(mine)]), 409)                       # already paid
        assert "already paid" in e.detail


def test_who_can_book_and_when():
    with _buyer() as user, _buyer(client_status="rejected") as barred, _buyer() as other:
        day = _wednesday()
        e = _refused(lambda: _book(barred, day), 400)
        assert e.block["code"] == "account_not_eligible"
        _refused(lambda: run(server.portal_book_video_session(
            server.VideoBookIn(dog_id=other["dog_id"], date=day, time="10:00"), user)), 404)   # not their dog
        assert _refused(lambda: _book(user, day, "07:00"), 409).block["code"] == "outside_hours"   # before the saved hours
        _refused(lambda: run(server.portal_book_video_session(
            server.VideoBookIn(dog_id=user["dog_id"], date=day, time="10:00"), OWNER)), 403)   # staff use their own screen
        # No call link saved: nothing is offered.
        run(server.admin_save_video_session_settings(server.VideoSettingsIn(
            enabled=True, join_url="", hours=sessions.default_hours()), OWNER))
        assert _refused(lambda: _book(user, day), 409).block["code"] == "service_not_online"
        assert run(server.db.bookings.count_documents({"client_id": user["client_id"]})) == 0


def test_a_free_priced_session_needs_no_payment(sent):
    with _buyer() as user:
        svc = run(sessions.service(G))
        run(server.db.services.update_one({"id": svc["id"]}, {"$set": {"base_price": 0.0}}))
        booked = _book(user, _wednesday())
        assert booked["state"] == "confirmed" and booked["free"] is True and booked["pay"] is None
        assert [m["slug"] for m in sent] == ["client_booking_approved"]
        _refused(lambda: _checkout(user, [_line(booked)]), 409)


# ───────────────────────────── the hold

def test_an_unpaid_booking_holds_its_time_only_until_the_hold_runs_out():
    with _buyer() as user, _buyer() as other:
        day = _wednesday()
        booked = _book(user, day, "11:00")
        assert _refused(lambda: _book(other, day, "11:30"), 409).block["code"] == "slot_taken"
        _lapse(booked)
        grid = {s["time"]: s["available"] for s in run(server.video_session_slots(date_str=day, user=other))["slots"]}
        assert grid["11:00"] is True
        assert _row(booked) is None, "a booking never paid for is taken off the lists"
        # ...through the deletion log, so a merge restore of an older backup can't bring the hold back.
        assert run(server.db.deleted_records.find_one({"collection": "bookings", "record_id": booked["id"]}))
        theirs = _book(other, day, "11:00")
        assert theirs["state"] == "awaiting_payment"
        e = _refused(lambda: _checkout(user, [_line(booked)]), 404)   # the first booking is gone
        assert "pick a time again" in e.detail


def test_a_lesson_can_take_the_time_once_the_hold_runs_out():
    with _buyer() as user:
        day = _wednesday()
        booked = _book(user, day, "12:00")
        lesson = server.BookingIn(dog_id=user["dog_id"], date=day, service_type="training", time="12:00")
        _refused(lambda: run(server._assert_capacity_available(lesson, run(server.get_settings()), None)), 409)
        _lapse(booked)   # still on file, but no longer holding anything
        run(server._assert_capacity_available(lesson, run(server.get_settings()), None))


def test_opening_the_card_page_keeps_the_time_until_that_page_is_gone():
    with _buyer() as user:
        booked = _book(user, _wednesday())
        first = _row(booked)["video"]["hold_until"]
        _checkout(user, [_line(booked)])
        stretched = _row(booked)["video"]["hold_until"]
        page_gone = (datetime.now(timezone.utc) + timedelta(seconds=server.STRIPE_CHECKOUT_EXPIRES_SECONDS)).isoformat()
        assert stretched > first and stretched > page_gone
        _lapse(booked)
        e = _refused(lambda: _checkout(user, [_line(booked)]), 409)
        assert "hold has run out" in e.detail


def test_picking_a_new_time_lets_the_old_unpaid_one_go():
    with _buyer() as user:
        day = _wednesday()
        first = _book(user, day, "10:00")
        second = _book(user, day, "13:00")
        assert _row(first) is None and _row(second)["time"] == "13:00"
        _pay(user, second)
        third = _book(user, day, "14:00")   # a paid one is never let go
        assert _row(second)["video"]["paid"] is True and _row(third)["time"] == "14:00"


def test_an_unpaid_hold_can_be_let_go_at_any_time_and_leaves_nothing_behind():
    with _buyer() as user, _buyer() as stranger:
        # Tomorrow morning: inside the 24-hour cancel notice a PAID session would be held to.
        run(server.admin_save_video_session_settings(server.VideoSettingsIn(
            enabled=True, join_url=LINK, min_lead_hours=0, max_advance_days=365,
            hours={d: {"open": "00:00", "close": "23:30", "closed": False} for d in sessions.DAYS}), OWNER))
        tomorrow = (server.business_today() + timedelta(days=1)).isoformat()
        booked = _book(user, tomorrow, "00:30")
        _refused(lambda: run(server.cancel_booking(booked["id"], False, stranger)), 403)
        assert run(server.cancel_booking(booked["id"], False, user))["ok"] is True
        assert _row(booked) is None, "never paid for: no cancelled booking is left in the client's history"


def test_an_unpaid_hold_is_not_listed_as_a_booking_until_it_is_paid():
    with _buyer() as user:
        day = _wednesday()
        booked = _book(user, day)

        def listed(who):
            rows = run(server.list_bookings(user=who, start_date=day, end_date=day))
            return [b for b in rows if (b["id"] if isinstance(b, dict) else b.id) == booked["id"]]
        assert listed(user) == [] and listed(OWNER) == []
        events = run(server.calendar_events(OWNER, day, day))
        assert next(e for e in events if e["id"] == booked["id"])["title"] == "Biscuit (video session · not paid yet)"
        _pay(user, booked)
        mine = listed(user)
        assert len(mine) == 1 and len(listed(OWNER)) == 1
        assert mine[0].is_video_session is True   # so the portal can call it a video session, not "other"
        events = run(server.calendar_events(OWNER, day, day))
        assert next(e for e in events if e["id"] == booked["id"])["title"] == "Biscuit (video session)"


# ───────────────────────────── payments that land late or wrong

def _needs_attention(out):
    order, _, _ = _land(out)
    assert order["status"] == "paid" and order["fulfillment_status"] == "needs_attention"
    return order["lines"][0]["fulfillment_error"]


def test_a_payment_for_a_booking_that_is_gone_or_cancelled_goes_to_needs_attention(sent):
    with _buyer() as user:
        gone = _book(user, _wednesday())
        out = _checkout(user, [_line(gone)])
        run(server.db.bookings.delete_one({"id": gone["id"]}))
        assert "booking is gone" in _needs_attention(out)

        cancelled = _book(user, _wednesday())
        out = _checkout(user, [_line(cancelled)])
        run(server.db.bookings.update_one({"id": cancelled["id"]}, {"$set": {"status": "cancelled"}}))
        assert "cancelled or finished" in _needs_attention(out)
        assert not _row(cancelled)["video"].get("paid")
        assert not sent, "no confirmation for a session that was not confirmed"


def test_a_late_payment_confirms_only_if_the_time_is_still_free():
    with _buyer() as user, _buyer() as other:
        day = _wednesday()
        still_free = _book(user, day, "10:00")
        out = _checkout(user, [_line(still_free)])
        _lapse(still_free)
        order, _, _ = _land(out)
        assert order["fulfillment_status"] == "fulfilled" and _row(still_free)["video"]["paid"] is True

        taken = _book(other, day, "13:00")
        out = _checkout(other, [_line(taken)])
        _lapse(taken)
        run(server.db.bookings.insert_one({   # a lesson booked into the time after the hold ran out
            "id": f"{TAG}-lesson-{uuid.uuid4().hex[:6]}", "client_id": user["client_id"], "dog_id": user["dog_id"], "dog_name": "Biscuit",
            "date": day, "time": "13:30", "duration_minutes": 60, "service_type": "training", "status": "approved"}))
        assert "lost its time" in _needs_attention(out)
        assert not _row(taken)["video"].get("paid")


# ───────────────────────────── cancelling and refunding a paid one

def test_cancelling_a_paid_session_that_cannot_be_refunded_here_goes_to_a_person():
    # No Stripe payment id on this payment, so the automatic refund has nothing to
    # send back to (the automatic path itself: test_video_session_refund.py).
    with _buyer() as user:
        booked = _book(user, _wednesday())
        order, _, _ = _pay(user, booked)
        assert run(server.cancel_booking(booked["id"], False, user))["ok"] is True
        fresh = run(server.db.shop_orders.find_one({"id": order["id"]}, {"_id": 0}))
        assert fresh["fulfillment_status"] == "needs_attention"
        assert "$50.00 was paid" in fresh["lines"][0]["fulfillment_error"]
        req = [server.ShopRefundLineIn(item_id=fresh["lines"][0]["item_id"], quantity=1)]
        assert run(server._build_shop_refund_plan(fresh, req))["amount"] == 50.0   # and it can be refunded


def test_a_refund_cancels_the_session_and_is_blocked_once_it_is_done():
    with _buyer() as user:
        day = _wednesday()
        booked = _book(user, day, "10:00")
        order, attempt, _ = _pay(user, booked)
        line = order["lines"][0]
        run(shop_line.revoke_line(order, line, "refund-1"))
        run(shop_line.revoke_line(order, line, "refund-1"))
        row = _row(booked)
        assert row["status"] == "cancelled" and row["video"]["refunded"] == "refund-1"
        assert run(server.db.shop_orders.find_one({"id": order["id"]}, {"_id": 0}))["lines"][0]["fulfillment_status"] == "refunded"
        run(server._apply_shop_payment(attempt, None))   # a Retry Fulfillment after the refund must not confirm it again
        assert _row(booked)["status"] == "cancelled"
        assert _book(user, day, "10:00")["state"] == "awaiting_payment"   # the time is free again

        done = _book(user, _wednesday())
        order2, _, _ = _pay(user, done)
        run(server.db.bookings.update_one({"id": done["id"]}, {"$set": {"status": "completed"}}))
        req = [server.ShopRefundLineIn(item_id=order2["lines"][0]["item_id"], quantity=1)]
        assert "already done" in _refused(lambda: run(server._build_shop_refund_plan(order2, req)), 409).detail


# ───────────────────────────── emails

def test_a_free_session_scheduled_by_staff_is_confirmed_by_email_with_the_link(sent):
    with _buyer() as user:
        run(server.admin_schedule_video_session(server.VideoScheduleIn(
            client_id=user["client_id"], dog_id=user["dog_id"], date=_wednesday(), time="10:00", free=True), OWNER))
        mail = [m for m in sent if m["slug"] == "client_booking_approved"]
        assert len(mail) == 1 and mail[0]["rows"]["Join the call"] == LINK and "video call" in mail[0]["rows"]["Where"]


def test_the_day_before_reminder_goes_only_to_a_confirmed_session(sent):
    with _buyer() as user, _buyer() as other:
        tomorrow = (daily_jobs._today_local() + timedelta(days=1)).isoformat()
        paid = _book(user, _wednesday(), "10:00")
        _pay(user, paid)
        unpaid = _book(other, _wednesday(), "11:00")
        run(server.db.bookings.update_many({"id": {"$in": [paid["id"], unpaid["id"]]}}, {"$set": {"date": tomorrow}}))
        sent.clear()
        run(daily_jobs.run_appointment_reminder_job(server.db))
        mine = [m for m in sent if m["slug"] == "client_appointment_reminder" and m["rows"].get("Join the call")]
        assert len(mine) == 1 and mine[0]["rows"]["Service"] == "Video Help Session" and mine[0]["rows"]["Join the call"] == LINK
