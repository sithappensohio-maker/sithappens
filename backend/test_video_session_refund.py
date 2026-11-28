"""A cancelled paid video session is refunded to the card by itself.

Was a gap (told to the owner 2026-11-28): cancelling a paid session, or the
owner's "refund" on a missed one, only FLAGGED the Shop order; a person then
had to open Shop → Online Orders and press the refund. Now the money goes
back through the Shop's own refund path, and the flag is only the fallback.

Pins:

  * the refund is for exactly what the session cost, to the payment that
    paid for it, once — however many times Cancel is pressed;
  * the income is reversed and the order's line is marked refunded, and the
    order is NOT left "needs attention";
  * when Stripe can't do it (refuses, card payments switched off, no card
    payment on record) the cancel still stands and the order is put in front
    of a person, saying why;
  * a refund Stripe has only accepted ("pending") is finished by Stripe's
    own later message;
  * a free session has nothing to refund.

Stripe is faked. Disposable tag TEST_VIDEO_PAY (the helpers' own).
"""
import uuid
from datetime import timedelta

import pytest

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from test_video_session_payment import (  # noqa: F401
    OWNER, _book, _buyer, _checkout, _land, _line, _row, _wednesday, sent, stripe_and_settings,
)


class _Obj(dict):
    __getattr__ = dict.__getitem__

    def to_dict(self):
        return dict(self)


@pytest.fixture
def stripe_refunds(monkeypatch):
    """Stripe's refund call. `mode`: succeeded · pending · refuse."""
    state = {"mode": "succeeded", "calls": []}

    def create(**kw):
        state["calls"].append(kw)
        if state["mode"] == "refuse":
            raise RuntimeError("card_declined")
        return _Obj(id="re_" + uuid.uuid4().hex[:8], status=state["mode"])
    monkeypatch.setattr(server.stripe.Refund, "create", create)
    return state


def _pay_by_card(user, booked):
    """Pay online the way a real card payment lands: with Stripe's payment id on record."""
    out = _checkout(user, [_line(booked)])
    intent = "pi_" + uuid.uuid4().hex[:10]
    run(server.db.shop_payment_attempts.update_one({"shop_order_id": out["order_id"]}, {"$set": {"stripe_payment_intent_id": intent}}))
    order, _, _ = _land(out)
    return order, intent


def _order(order):
    return run(server.db.shop_orders.find_one({"id": order["id"]}, {"_id": 0}))


def _income(order):
    rows = run(server.db.retail_sales.find({"client_id": order["client_id"]}, {"_id": 0}).to_list(20))
    return sorted((r.get("source_kind"), r["amount"]) for r in rows)


@pytest.fixture(autouse=True)
def _tidy():
    yield
    run(server.db.stripe_refund_attempts.delete_many({"idempotency_key": {"$regex": "^video_refund:"}}))
    run(server.db.retail_sales.delete_many({"client_name": {"$regex": "^TEST_VIDEO_PAY"}}))


def test_a_client_cancelling_a_paid_session_gets_the_money_back_once(stripe_refunds):
    with _buyer() as user:
        booked = _book(user, _wednesday())
        order, intent = _pay_by_card(user, booked)

        done = run(server.cancel_booking(booked["id"], False, user))
        assert done["ok"] is True and done["refund"] == {"state": "sent", "amount": 50.0}
        assert [(c["payment_intent"], c["amount"]) for c in stripe_refunds["calls"]] == [(intent, 5000)]

        row = _row(booked)
        assert row["status"] == "cancelled" and row["video"]["refunded"] and row["video"]["refund"]["state"] == "sent"
        fresh = _order(order)
        assert fresh["lines"][0]["fulfillment_status"] == "refunded" and fresh["refund_status"] == "full"
        assert fresh["fulfillment_status"] != "needs_attention", "nobody has anything left to do"
        # The income is taken back: +50 when paid, -50 when refunded.
        assert _income(order) == [("stripe_refund", -50.0), ("tab_payment", 50.0)]

        # Cancel pressed again (a double tap, a retry): no second refund.
        assert run(server.cancel_booking(booked["id"], False, user))["ok"] is True
        assert len(stripe_refunds["calls"]) == 1
        # ...and the time is free for someone else.
        assert _book(user, row["date"], row["time"])["state"] == "awaiting_payment"


def test_staff_cancelling_it_refunds_it_too_and_the_staff_screen_says_so(stripe_refunds):
    with _buyer() as user:
        booked = _book(user, _wednesday())
        order, _ = _pay_by_card(user, booked)
        assert run(server.cancel_booking(booked["id"], False, OWNER))["refund"]["state"] == "sent"
        listed = next(s for s in run(server.admin_video_sessions(OWNER))["sessions"] if s["id"] == booked["id"])
        assert listed["refund_state"] == "sent" and listed["refund_amount"] == 50.0


@pytest.mark.parametrize("why", ["refuse", "switched_off", "no_card_payment"])
def test_when_it_cannot_be_refunded_the_cancel_stands_and_a_person_is_told(stripe_refunds, why):
    with _buyer() as user:
        booked = _book(user, _wednesday())
        if why == "no_card_payment":   # a payment with no Stripe payment id on record
            order, _, _ = _land(_checkout(user, [_line(booked)]))
        else:
            order, _ = _pay_by_card(user, booked)
        if why == "refuse":
            stripe_refunds["mode"] = "refuse"
        if why == "switched_off":
            server.STRIPE_ONLINE_ENABLED = False

        done = run(server.cancel_booking(booked["id"], False, user))
        assert done["ok"] is True and done["refund"] == {"state": "manual", "amount": 50.0}
        row = _row(booked)
        assert row["status"] == "cancelled" and not row["video"].get("refunded") and row["video"]["refund"]["state"] == "manual"
        fresh = _order(order)
        assert fresh["fulfillment_status"] == "needs_attention"
        said = fresh["lines"][0]["fulfillment_error"]
        assert "$50.00 was paid" in said and "couldn't be refunded automatically" in said
        assert _income(order) == [("tab_payment", 50.0)], "no money has moved, so no income is reversed"
        # The Shop's own refund screen can still send it back.
        req = [server.ShopRefundLineIn(item_id=fresh["lines"][0]["item_id"], quantity=1)]
        assert run(server._build_shop_refund_plan(fresh, req))["amount"] == 50.0


def test_a_refund_that_failed_is_tried_fresh_not_replayed(stripe_refunds):
    """The Shop's refund keeps one record per key and replays it. A try
    that failed must not make every later try 'fail' without asking Stripe."""
    from domains.video_sessions import shop_line
    with _buyer() as user:
        booked = _book(user, _wednesday())
        order, _ = _pay_by_card(user, booked)
        stripe_refunds["mode"] = "refuse"
        assert run(server.cancel_booking(booked["id"], False, user))["refund"]["state"] == "manual"
        stripe_refunds["mode"] = "succeeded"
        again = run(shop_line.refund_cancelled(vars(server), _row(booked), OWNER))
        assert again == {"state": "sent", "amount": 50.0} and len(stripe_refunds["calls"]) == 2
        assert _row(booked)["video"]["refunded"]


def test_a_refund_stripe_only_accepted_is_finished_by_stripes_later_message(stripe_refunds):
    with _buyer() as user:
        booked = _book(user, _wednesday())
        order, _ = _pay_by_card(user, booked)
        stripe_refunds["mode"] = "pending"
        assert run(server.cancel_booking(booked["id"], False, user))["refund"] == {"state": "pending", "amount": 50.0}
        row = _row(booked)
        assert row["status"] == "cancelled" and not row["video"].get("refunded") and row["video"]["refund"]["state"] == "pending"
        assert _order(order)["fulfillment_status"] != "needs_attention"

        run(server._finalize_stripe_refund(row["video"]["refund"]["attempt_id"]))   # what Stripe's "refund succeeded" message runs
        assert _row(booked)["video"]["refunded"]
        listed = next(s for s in run(server.admin_video_sessions(OWNER))["sessions"] if s["id"] == booked["id"])
        assert listed["refund_state"] == "sent"
        assert _income(order) == [("stripe_refund", -50.0), ("tab_payment", 50.0)]


def test_the_owners_refund_on_a_missed_session_sends_the_money_back(stripe_refunds):
    with _buyer() as user:
        booked = _book(user, _wednesday())
        order, intent = _pay_by_card(user, booked)
        yesterday = (server.business_today() - timedelta(days=1)).isoformat()
        run(server.db.bookings.update_one({"id": booked["id"]}, {"$set": {"date": yesterday}}))
        run(server.admin_video_session_missed(booked["id"], OWNER))
        after = run(server.admin_override_video_session(
            booked["id"], server.VideoOverrideIn(action="refund", reason="their internet was down all week"), OWNER))
        assert after["state"] == "cancelled" and after["refund_state"] == "sent" and after["refund_amount"] == 50.0
        assert [(c["payment_intent"], c["amount"]) for c in stripe_refunds["calls"]] == [(intent, 5000)]
        assert _order(order)["lines"][0]["fulfillment_status"] == "refunded"


def test_a_free_session_has_nothing_to_refund(stripe_refunds):
    with _buyer() as user:
        made = run(server.admin_schedule_video_session(server.VideoScheduleIn(
            client_id=user["client_id"], dog_id=user["dog_id"], date=_wednesday(), time="10:00", free=True,
            free_reason="long-time client"), OWNER))
        done = run(server.cancel_booking(made["id"], False, OWNER))
        assert done["ok"] is True and "refund" not in done and not stripe_refunds["calls"]
