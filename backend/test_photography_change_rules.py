"""Changing a booked photography session (domains/photography/change_rules.py,
client_changes.py, moving.client_move).

A session type can say: a cancellation with less than N hours' notice gets
only part of its fee back, and a client may move the session online a set
number of times. These pin the money and the limits:

  * a session keeps the terms it was booked under; one booked before these
    rules existed gets everything back, as before;
  * cancelled late, only the due share goes back, whichever way it was paid
    (online card, card reader, cash), the income is reversed by that share
    only, and the kept share is never sent back by a later refund;
  * a client is refused until they have been shown the amounts, and nothing
    is cancelled by the refusal; with enough notice everything comes back;
  * a session type with no such rule still stops at the usual online cutoff;
  * staff choose: keep the late share, or refund in full;
  * a fee that was never paid owes nothing;
  * a client may move a session online only as often as its terms include,
    only with enough notice, only to a time they could book, and a refused
    move uses nothing up.

Stripe is faked (the helpers of the session-fee tests).
"""
import datetime as dt

import pytest

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from domains.photography import change_rules
from test_photography_session_fee import (  # noqa: F401
    DESK, OWNER, _checkout, _family, _fee, _income, _land, _line, _refused, _row, _service, reader,
    register_open, sent, stripe_and_settings, stripe_refunds,
)
from test_photography_session_fee import _book as _book_at

TAG = "TEST_PHOTO_FEE"   # the helpers' own tag
HALF = {"change_notice_hours": 24, "late_cancel_refund_pct": 50, "client_moves_included": 1}
_days = iter(range(8, 55))   # this file's own run of days: the helpers' run is shared with the tests it came from


def _open_day():
    """A day of its own for each call, on which photography is open 9 to 4."""
    settings = run(server.get_settings())
    closed = set(settings.get("closed_dates") or [])
    while True:
        day = server.business_today() + dt.timedelta(days=next(_days))
        row = server._service_hours_for_date(settings, "photography", day)
        if not row.get("closed") and day.isoformat() not in closed and row.get("open", "09:00") <= "09:00" and row.get("close", "17:00") >= "16:00":
            return day.isoformat()


@pytest.fixture(scope="module", autouse=True)
def _tidy():
    yield
    run(server.db.services.delete_many({"tag": TAG}))
    run(server.db.stripe_refund_attempts.delete_many({"idempotency_key": {"$regex": "^photo_refund:"}}))


def _soon(booked, hours):
    """Put the session `hours` from now (business time), whatever day that is."""
    start = dt.datetime.now(server.BUSINESS_TZ) + dt.timedelta(hours=hours)
    run(server.db.bookings.update_many(
        {"$or": [{"id": booked["id"]}, {"group_id": booked.get("group_id") or "-"}]},
        {"$set": {"date": start.date().isoformat(), "time": start.strftime("%H:%M")}}))


def _pay_online(user, booked):
    out = _checkout(user, [_line(booked)])
    intent = "pi_" + booked["id"].replace("-", "")[:12]
    run(server.db.shop_payment_attempts.update_one({"shop_order_id": out["order_id"]}, {"$set": {"stripe_payment_intent_id": intent}}))
    order, _a, _s = _land(out)
    return order, intent


def _order(order):
    return run(server.db.shop_orders.find_one({"id": order["id"]}, {"_id": 0}))


def _mine(user):
    out = run(server.portal_photo_sessions(user))
    return (out["upcoming"] + out["past"])[0]


def _cancel(booked, user, agreed):
    return run(server.portal_photo_session_cancel(booked["id"], server.PhotoClientCancelIn(agreed=agreed), user))


def _move(booked, user, day, time):
    return run(server.portal_photo_session_move(booked["id"], server.PhotoMoveIn(date=day, time=time), user))


# ───────────────────────────── the terms a session is booked under

def test_a_session_keeps_the_terms_it_was_booked_under():
    svc = _service(pay_when="at_session", **HALF)
    with _family() as user:
        booked = _book_at(user, svc, _open_day(), by=OWNER)
        assert _fee(booked)["terms"] == {"notice_hours": 24, "late_refund_pct": 50, "client_moves": 1}
        # The owner makes the type stricter afterwards: this booking is not touched.
        run(server.db.services.update_one({"id": svc["id"]}, {"$set": {"photo.late_cancel_refund_pct": 0, "photo.client_moves_included": 0}}))
        run(server.admin_photo_fee(booked["id"], DESK))
        assert _fee(booked)["terms"]["late_refund_pct"] == 50
    # A session type saved before these rules, and a session booked before them, read as the old behaviour.
    assert change_rules.terms({}) == change_rules.terms(None) == {"notice_hours": 24, "late_refund_pct": 100, "client_moves": 0}
    assert server.photo_service_fields.change_terms({"photo": {"max_pets": 2}}) == change_rules.OLD
    listed = server.photo_fee.describe({"service_type": "photography", "base_price": 50, "photo": {"max_pets": 1, **HALF}})
    assert listed["change_terms"] == {"notice_hours": 24, "late_refund_pct": 50, "client_moves": 1}


# ───────────────────────────── cancelling late, paid online

def test_a_client_cancelling_late_is_shown_the_amounts_first_and_gets_only_the_due_share(stripe_refunds, sent):
    svc = _service(**HALF)
    with _family() as user:
        booked = _book_at(user, svc, _open_day(), "15:00")
        order, intent = _pay_online(user, booked)
        _soon(booked, 3)

        shown = _mine(user)["change"]
        assert shown["can_cancel"] and shown["cancel"]["late"] and (shown["cancel"]["refund"], shown["cancel"]["kept"]) == (25.0, 25.0)
        assert shown["cancel"]["words"].startswith("$25.00 of your $50.00 session fee is refunded and $25.00 is kept, because")

        # Not yet agreed: refused from either door, and nothing is cancelled or refunded.
        said = _refused(lambda: run(server.cancel_booking(booked["id"], False, user)), 409)
        assert said.block["code"] == "photo_late_cancel" and said.detail.startswith("$25.00 of your $50.00 session fee is refunded")
        assert _refused(lambda: _cancel(booked, user, False), 409).block["code"] == "photo_late_cancel"
        assert _row(booked)["status"] == "approved" and stripe_refunds["calls"] == [] and "late_cancel" not in _fee(booked)

        done = _cancel(booked, user, True)
        assert done["session_cancelled"] and done["refund"] == {"state": "sent", "amount": 25.0, "kept": 25.0}
        assert done["message"] == ("Your session is cancelled. $25.00 has been refunded. $25.00 of your $50.00 session fee "
                                   "was kept, because the session was less than 24 hours away.")
        assert [(c["payment_intent"], c["amount"]) for c in stripe_refunds["calls"]] == [(intent, 2500)]
        fee = _fee(booked)
        assert fee["refunded"] and (fee["late_cancel"]["kept"], fee["late_cancel"]["refund"], fee["refund"]["amount"]) == (25.0, 25.0, 25.0)
        assert fee["late_cancel"]["by_client"] is True and _row(booked)["status"] == "cancelled"
        assert sorted(a for _k, a, _m in _income(user)) == [-25.0, 50.0], "the kept half stays income"
        line = _order(order)["lines"][0]
        assert (line["amount_refunded"], line["quantity_refunded"], line["fulfillment_status"]) == (25.0, 1, "refunded")

        seen = run(server.admin_photo_session(booked["id"], OWNER))["fee"]
        assert (seen["state"], seen["refund_amount"], seen["kept_amount"], seen["kept_notice_hours"]) == ("refunded", 25.0, 25.0, 24)
        told = [m for m in sent if m["slug"] == "photo_session_cancelled"][-1]["rows"]["Session fee"]
        assert "$25.00 has been refunded" in told and "$25.00 of your $50.00 session fee was kept" in told

        # The kept half can't be sent back by pressing refund on the order afterwards.
        again = server.ShopStripeRefundIn(lines=[server.ShopRefundLineIn(item_id=line["item_id"], quantity=1)],
                                          reason="Second try", idempotency_key="photo-test-second-" + booked["id"][:8])
        _refused(lambda: run(server.create_shop_stripe_refund(order["id"], again, OWNER)), 400)
        assert len(stripe_refunds["calls"]) == 1


def test_with_enough_notice_everything_comes_back_and_no_agreement_is_asked(stripe_refunds):
    svc = _service(**HALF)
    with _family() as user:
        booked = _book_at(user, svc, _open_day(), "15:00")
        _order_, intent = _pay_online(user, booked)
        shown = _mine(user)["change"]
        assert shown["can_cancel"] and not shown["cancel"]["late"] and shown["cancel"]["words"] == "Your $50.00 session fee is refunded in full."
        done = run(server.cancel_booking(booked["id"], False, user))
        assert done["refund"] == {"state": "sent", "amount": 50.0}
        assert [(c["payment_intent"], c["amount"]) for c in stripe_refunds["calls"]] == [(intent, 5000)]
        assert "late_cancel" not in _fee(booked)


def test_a_session_type_with_no_rule_still_stops_at_the_usual_online_cutoff(stripe_refunds):
    svc = _service()
    with _family() as user:
        booked = _book_at(user, svc, _open_day(), "15:00")
        _pay_online(user, booked)
        _soon(booked, 3)
        shown = _mine(user)["change"]
        assert not shown["can_cancel"] and shown["cancel_blocked"].startswith("Online cancellations close")
        assert not shown["can_move"] and shown["move_blocked"].startswith("To move this session")
        assert _refused(lambda: _cancel(booked, user, True), 400).block["code"] == "cancel_cutoff"
        assert _row(booked)["status"] == "approved" and stripe_refunds["calls"] == []
        # Staff cancel it: everything goes back, whatever they tick, because it has no late rule.
        done = run(server.cancel_booking(booked["id"], False, OWNER, False, True))
        assert done["refund"] == {"state": "sent", "amount": 50.0}


def test_the_order_s_own_refund_button_sends_back_only_the_due_share(stripe_refunds):
    svc = _service(**HALF)
    with _family() as user:
        booked = _book_at(user, svc, _open_day(), "15:00")
        order, intent = _pay_online(user, booked)
        _soon(booked, 3)
        stripe_refunds["mode"] = "refuse"          # the automatic refund can't be done
        done = run(server.cancel_booking(booked["id"], False, OWNER, False, True))
        assert done["refund"] == {"state": "manual", "amount": 25.0, "kept": 25.0}
        flagged = _order(order)
        assert flagged["fulfillment_status"] == "needs_attention"
        assert "$25.00 is kept and $25.00 goes back" in flagged["lines"][0]["fulfillment_error"]
        # A person presses refund on the order: the same $25, never the whole $50.
        stripe_refunds["mode"] = "succeeded"
        body = server.ShopStripeRefundIn(lines=[server.ShopRefundLineIn(item_id=order["lines"][0]["item_id"], quantity=1)],
                                         reason="Cancelled late", idempotency_key="photo-test-manual-" + booked["id"][:8])
        run(server.create_shop_stripe_refund(order["id"], body, OWNER))
        assert [(c["payment_intent"], c["amount"]) for c in stripe_refunds["calls"]][-1] == (intent, 2500)
        assert sorted(a for _k, a, _m in _income(user)) == [-25.0, 50.0] and _fee(booked)["refunded"]


# ───────────────────────────── cancelling late, paid at the desk

def test_staff_choose_to_keep_the_late_share_or_refund_in_full(register_open):
    svc = _service(pay_when="at_session", **HALF)
    cash = server.PhotoFeePayIn(method="cash", tendered_amount=50.0)
    with _family() as user:
        booked = _book_at(user, svc, _open_day(), by=OWNER)
        run(server.admin_photo_fee_pay(booked["id"], cash, DESK))
        assert run(server.admin_photo_fee(booked["id"], DESK))["cancel_now"]["late"] is False
        _soon(booked, 5)
        now = run(server.admin_photo_fee(booked["id"], DESK))["cancel_now"]
        assert (now["late"], now["refund"], now["kept"], now["notice_hours"]) == (True, 25.0, 25.0, 24)

        done = run(server.cancel_booking(booked["id"], False, OWNER, False, True))    # keep the late share
        assert done["refund"] == {"state": "manual", "amount": 25.0, "in_person": True, "method": "cash", "kept": 25.0}
        owed = run(server.admin_photo_fee(booked["id"], DESK))
        assert (owed["owed_back"], owed["kept_amount"]) == (25.0, 25.0)
        back = run(server.admin_photo_fee_given_back(booked["id"], server.PhotoFeePayIn(method="cash"), DESK))
        assert (back["state"], back["owed_back"], back["given_back"]["amount"], back["refund_amount"]) == ("refunded", 0.0, 25.0, 25.0)
        assert _income(user) == [("photo_session_fee", 50.0, "cash"), ("refund", -25.0, "cash")]
        kinds = [e["kind"] for e in run(server.admin_photo_session(booked["id"], OWNER))["timeline"]]
        assert "fee_kept_late" in kinds

    with _family() as user:
        booked = _book_at(user, svc, _open_day(), by=OWNER)
        run(server.admin_photo_fee_pay(booked["id"], cash, DESK))
        _soon(booked, 5)
        done = run(server.cancel_booking(booked["id"], False, OWNER))                 # the studio cancels: all of it
        assert (done["refund"]["state"], done["refund"]["amount"]) == ("manual", 50.0) and "kept" not in done["refund"]
        assert "late_cancel" not in _fee(booked)

    with _family() as user:
        booked = _book_at(user, svc, _open_day(), by=OWNER)
        run(server.admin_photo_fee_pay(booked["id"], cash, DESK))
        done = run(server.cancel_booking(booked["id"], False, OWNER, False, True))    # ticked, but there was enough notice
        assert (done["refund"]["state"], done["refund"]["amount"]) == ("manual", 50.0) and "late_cancel" not in _fee(booked)


def test_a_card_reader_payment_is_sent_back_only_what_is_due(register_open, reader):
    charge, stripe = reader
    svc = _service(pay_when="at_session", **HALF)
    with _family() as user:
        booked = _book_at(user, svc, _open_day(), by=OWNER)
        pi = charge()
        run(server.admin_photo_fee_pay(booked["id"], server.PhotoFeePayIn(method="stripe_terminal", provider_ref=pi), DESK))
        _soon(booked, 2)
        done = run(server.cancel_booking(booked["id"], False, OWNER, False, True))
        assert (done["refund"]["state"], done["refund"]["amount"], done["refund"]["kept"]) == ("sent", 25.0, 25.0)
        assert [(r["payment_intent"], r["amount"]) for r in stripe.refunds] == [(pi, 2500)]
        assert sorted(a for _k, a, _m in _income(user)) == [-25.0, 50.0]


def test_a_rule_that_keeps_everything_moves_no_money(register_open):
    svc = _service(pay_when="at_session", change_notice_hours=48, late_cancel_refund_pct=0)
    with _family() as user:
        booked = _book_at(user, svc, _open_day(), by=OWNER)
        run(server.admin_photo_fee_pay(booked["id"], server.PhotoFeePayIn(method="cash", tendered_amount=50.0), DESK))
        _soon(booked, 30)                                                            # 30 hours is late for a 48-hour rule
        words = _mine(user)["change"]["cancel"]["words"]
        assert words == "Your $50.00 session fee is not refunded, because the session is less than 48 hours away."
        done = _cancel(booked, user, True)
        assert done["refund"] == {"state": "kept", "amount": 0.0, "kept": 50.0}
        assert done["message"].endswith("Your $50.00 session fee was not refunded, because the session was less than 48 hours away.")
        seen = run(server.admin_photo_fee(booked["id"], DESK))
        assert (seen["state"], seen["owed_back"], seen["kept_amount"], seen["refund_state"]) == ("paid", 0.0, 50.0, "kept")
        assert _income(user) == [("photo_session_fee", 50.0, "cash")]
        assert "No money is owed back" in _refused(
            lambda: run(server.admin_photo_fee_given_back(booked["id"], server.PhotoFeePayIn(method="cash"), DESK)), 409).detail


def test_a_fee_that_was_never_paid_owes_nothing_and_a_started_session_is_not_cancelled_online():
    svc = _service(pay_when="at_session", **HALF)
    with _family() as user:
        booked = _book_at(user, svc, _open_day(), by=OWNER)
        _soon(booked, 3)
        shown = _mine(user)["change"]
        assert shown["can_cancel"] and not shown["cancel"]["late"] and shown["cancel"]["words"] == ""
        done = _cancel(booked, user, False)                                          # nothing to agree to
        assert done["session_cancelled"] and done["refund"] is None and done["message"] == "Your session is cancelled."
        assert _income(user) == [] and "late_cancel" not in _fee(booked)
    with _family() as user:
        booked = _book_at(user, svc, _open_day(), by=OWNER)
        _soon(booked, -1)
        assert _refused(lambda: _cancel(booked, user, True), 400).block["code"] == "photo_session_started"
        assert _row(booked)["status"] == "approved"


# ───────────────────────────── a client moving their session online

def test_a_client_moves_their_session_once_to_a_time_they_could_book():
    svc = _service(pay_when="at_session", **HALF)
    with _family() as user, _family() as other:
        first, second, third = _open_day(), _open_day(), _open_day()
        booked = _book_at(user, svc, first, "10:00", by=OWNER)
        _book_at(other, svc, second, "13:00", by=OWNER)                              # someone else's time
        shown = _mine(user)["change"]
        assert shown["can_move"] and shown["moves_left"] == 1 and shown["move_blocked"] == ""

        # Refused moves use nothing up: a taken time, a time not on the list, a day gone by.
        assert _refused(lambda: _move(booked, user, second, "13:00"), 409).block["code"] == "time_taken"
        assert _refused(lambda: _move(booked, user, second, "10:07"), 400).block["code"] == "invalid_time"
        gone = (server.business_today() - dt.timedelta(days=2)).isoformat()
        assert _refused(lambda: _move(booked, user, gone, "10:00"), 400).status_code == 400
        assert not run(server.db.photo_sessions.find_one({"session_key": booked["id"]}, {"_id": 0})).get("client_moves")
        assert (_row(booked)["date"], _row(booked)["time"]) == (first, "10:00")

        # Its own time is not "taken": half an hour later the same day is offered and accepted.
        grid = run(server.list_time_slots(date_str=first, service_type="photography", duration=None, service_id=svc["id"],
                                          user=user, moving_booking_id=booked["id"]))
        assert next(s for s in grid["slots"] if s["time"] == "10:00")["available"] is True
        strangers = run(server.list_time_slots(date_str=first, service_type="photography", duration=None, service_id=svc["id"],
                                               user=other, moving_booking_id=booked["id"]))
        assert next(s for s in strangers["slots"] if s["time"] == "10:00")["available"] is False

        assert _move(booked, user, third, "11:00") == {"ok": True}
        row = _row(booked)
        assert (row["date"], row["time"], row["rescheduled_from"]) == (third, "11:00", first)
        assert run(server.db.photo_sessions.find_one({"session_key": booked["id"]}, {"_id": 0}))["client_moves"] == 1
        after = _mine(user)["change"]
        assert not after["can_move"] and after["moves_left"] == 0 and "already been moved once" in after["move_blocked"]
        assert "already been moved once" in _refused(lambda: _move(booked, user, second, "10:00"), 409).detail

        # Staff moving it is not counted and is never limited.
        run(server.admin_photo_session_move(booked["id"], server.PhotoMoveIn(date=second, time="10:00"), OWNER))
        assert _row(booked)["date"] == second
        assert run(server.db.photo_sessions.find_one({"session_key": booked["id"]}, {"_id": 0}))["client_moves"] == 1

        # Nobody else can move it.
        assert _refused(lambda: _move(booked, other, third, "14:00"), 404).detail == "Photography session not found."


def test_a_move_needs_the_notice_and_a_session_type_that_includes_one():
    with _family() as user:
        booked = _book_at(user, _service(pay_when="at_session", **HALF), _open_day(), by=OWNER)
        _soon(booked, 6)
        assert "until 24 hours before it starts" in _mine(user)["change"]["move_blocked"]
        assert "until 24 hours before it starts" in _refused(lambda: _move(booked, user, _open_day(), "10:00"), 409).detail
    with _family() as user:
        booked = _book_at(user, _service(pay_when="at_session"), _open_day(), by=OWNER)
        assert "message us" in _refused(lambda: _move(booked, user, _open_day(), "10:00"), 409).detail
        assert _row(booked)["time"] == "10:00"
