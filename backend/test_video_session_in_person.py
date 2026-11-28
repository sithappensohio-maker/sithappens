"""A video session paid for in person (domains/video_sessions/in_person.py).

Was a gap (told to the owner 2026-11-28): a paid session could only be paid
online by the client. Pins:

  * staff who take payments can book a session and take the money in one
    step, or take it for one a client booked and hasn't paid for;
  * the amount is the session's price, never typed in;
  * it follows the desk's cash rules: the register day must be open, cash
    needs the cash handed over, and cash moves the drawer's expected total by
    exactly the price (not by what was handed over);
  * the income is counted once, on Finance's "Video Sessions" line, and never
    touches the client's account balance;
  * pressing twice takes nothing twice; a closed register takes no time;
  * a cancelled one can't be refunded by the app, so staff are shown the
    money to hand back, and "Money given back" records it once (cash comes
    back out of the drawer's expected total);
  * a forfeited session owes nothing back unless the owner chooses Refund.

Disposable tag TEST_VIDEO_PAY (the shared helpers' own).
"""
import uuid
from datetime import timedelta

import pytest

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from test_video_session_payment import (  # noqa: F401
    OWNER, _book, _buyer, _refused, _row, _wednesday, sent, stripe_and_settings,
)

G = vars(server)
# Front desk: books and takes payments, but doesn't set prices.
DESK = {"id": "video-desk-pay", "role": "employee", "staff_role": "front_desk", "name": "Dee Desk",
        "permission_overrides": {"booking_edit": True, "take_payments": True, "pricing": False}}
TRAINER = {"id": "video-trainer", "role": "employee", "staff_role": "trainer", "name": "Tam Trainer",
           "permission_overrides": {"booking_edit": True, "take_payments": False}}


@pytest.fixture
def register_open():
    """Today's register day, opened (as the desk does each morning)."""
    day = server.business_today().isoformat()
    marker = f"TEST_VIDEO_PAY-register-{uuid.uuid4()}"
    before = run(server.db.cash_drawer_sessions.find_one_and_update(
        {"date": day}, {"$setOnInsert": {"date": day, "opening_cash": 0.0, "opened_at": server.now_iso(),
                                         "opened_by": marker, "opened_by_name": "TEST_VIDEO_PAY", "notes": "TEST_VIDEO_PAY"}},
        upsert=True, projection={"_id": 0}))
    yield day
    if before is None:
        run(server.db.cash_drawer_sessions.delete_one({"date": day, "opened_by": marker}))


@pytest.fixture(autouse=True)
def _tidy():
    yield
    run(server.db.retail_sales.delete_many({"client_name": {"$regex": "^TEST_VIDEO_PAY"}}))


def _expected_cash(day):
    return round(float(run(server._register_day_summary(day))["totals"]["expected_cash"]), 2)


def _schedule_paid(user, staff=DESK, when="10:00", day=None, **payment):
    body = server.VideoScheduleIn(client_id=user["client_id"], dog_id=user["dog_id"], date=day or _wednesday(), time=when,
                                  payment=server.VideoPayIn(**{"method": "cash", "tendered_amount": 60.0, **payment}))
    return run(server.admin_schedule_video_session(body, staff))


def _income(user):
    rows = run(server.db.retail_sales.find({"client_id": user["client_id"]}, {"_id": 0}).to_list(20))
    return sorted((r.get("source_kind"), r["amount"], r.get("payment_method")) for r in rows)


def test_staff_book_a_session_and_take_cash_for_it_in_one_step(register_open, sent):
    with _buyer() as user:
        before = _expected_cash(register_open)
        made = _schedule_paid(user)
        assert made["state"] == "confirmed" and made["paid"] is True and made["free"] is False and made["paid_how"] == "cash"
        assert made["taken"]["amount"] == 50.0 and made["taken"]["change"] == 10.0 and made["taken"]["pos_open_drawer_token"]

        row = _row(made)
        assert row["estimated_price"] == 0.0 and row["video"]["paid_in_person"]["method"] == "cash"
        assert row["video"]["paid_in_person"]["tendered_amount"] == 60.0 and "hold_until" not in row["video"]
        # Counted once, as a video session, the day it was taken; the drawer goes up by the PRICE.
        assert _income(user) == [("tab_payment", 50.0, "cash")]
        income = run(server.db.retail_sales.find_one({"client_id": user["client_id"]}, {"_id": 0}))
        assert income["date"] == register_open and income["tax_amount"] == 0.0
        assert server._finance_income_category(income) == "video_sessions"
        assert round(_expected_cash(register_open) - before, 2) == 50.0
        # It is not a payment toward a tab: the client's balance is untouched.
        assert not run(server.db.clients.find_one({"id": user["client_id"]}, {"_id": 0})).get("account_balance")
        assert run(server.db.payment_ledger.count_documents({"client_id": user["client_id"]})) == 0
        # The client is told, with the call link, like any confirmed session.
        assert [m["rows"]["Service"] for m in sent if m["slug"] == "client_booking_approved"] == ["Video Help Session"]

        # "Session done" adds nothing.
        run(server.db.bookings.update_one({"id": made["id"]}, {"$set": {"date": register_open}}))
        run(server.admin_video_session_done(made["id"], OWNER))
        assert _income(user) == [("tab_payment", 50.0, "cash")] and server._cash_revenue(_row(made)) == 0.0


def test_a_check_or_venmo_leaves_the_cash_drawer_alone(register_open):
    with _buyer() as user:
        before = _expected_cash(register_open)
        made = _schedule_paid(user, method="venmo", tendered_amount=None)
        assert made["paid_how"] == "venmo" and made["taken"]["change"] is None and made["taken"]["pos_open_drawer_token"] is None
        assert _income(user) == [("tab_payment", 50.0, "venmo")]
        assert round(_expected_cash(register_open) - before, 2) == 0.0


def test_taking_payment_is_its_own_permission_and_follows_the_desks_cash_rules(register_open):
    with _buyer() as user:
        assert _refused(lambda: _schedule_paid(user, staff=TRAINER), 403).detail == "Missing permission: take_payments"
        assert "how much cash" in _refused(lambda: _schedule_paid(user, tendered_amount=None), 400).detail
        assert "less than the amount due" in _refused(lambda: _schedule_paid(user, tendered_amount=40.0), 400).detail
        assert "only applies to a cash" in _refused(lambda: _schedule_paid(user, method="check", tendered_amount=50.0), 400).detail
        assert "how they paid" in _refused(lambda: _schedule_paid(user, method="bitcoin", tendered_amount=None), 400).detail
        body = server.VideoScheduleIn(client_id=user["client_id"], dog_id=user["dog_id"], date=_wednesday(), time="10:00",
                                      free=True, free_reason="x", payment=server.VideoPayIn(method="check"))
        assert "not both" in _refused(lambda: run(server.admin_schedule_video_session(body, OWNER)), 400).detail
        # None of those took a time, or any money.
        assert run(server.db.bookings.count_documents({"client_id": user["client_id"]})) == 0 and _income(user) == []


def test_a_closed_register_takes_no_money_and_no_time():
    day = server.business_today().isoformat()
    saved = run(server.db.cash_drawer_sessions.find_one({"date": day}, {"_id": 0}))
    run(server.db.cash_drawer_sessions.delete_many({"date": day}))
    try:
        with _buyer() as user:
            _refused(lambda: _schedule_paid(user), 400)
            assert run(server.db.bookings.count_documents({"client_id": user["client_id"]})) == 0 and _income(user) == []
    finally:
        if saved:
            run(server.db.cash_drawer_sessions.insert_one(saved))


def test_one_a_client_booked_and_has_not_paid_for_can_be_paid_at_the_desk_once(register_open):
    with _buyer() as user:
        booked = _book(user, _wednesday())
        assert booked["state"] == "awaiting_payment"
        pay = lambda: run(server.admin_video_session_pay(booked["id"], server.VideoPayIn(method="check"), DESK))  # noqa: E731
        first = pay()
        assert first["state"] == "confirmed" and first["paid_how"] == "check" and first["taken"]["amount"] == 50.0
        again = pay()   # pressed twice
        assert again["state"] == "confirmed" and _income(user) == [("tab_payment", 50.0, "check")]
        # ...and the online payment for it is now refused: it is not paid twice.
        from domains.video_sessions import shop_line
        refused = _refused(lambda: run(shop_line.price_line(user["client_id"], shop_line.ref_id_for(booked["id"]), 1)), 409)
        assert "already paid" in refused.detail
        # A free or already-paid session has nothing to take.
        free = run(server.admin_schedule_video_session(server.VideoScheduleIn(
            client_id=user["client_id"], dog_id=user["dog_id"], date=_wednesday(), time="13:00", free=True, free_reason="gift"), OWNER))
        assert "already paid" in _refused(lambda: run(server.admin_video_session_pay(free["id"], server.VideoPayIn(method="check"), DESK)), 409).detail


def test_a_cancelled_one_shows_the_money_to_hand_back_and_records_it_once(register_open):
    with _buyer() as user:
        made = _schedule_paid(user)
        before = _expected_cash(register_open)
        done = run(server.cancel_booking(made["id"], False, OWNER))
        assert done["refund"] == {"state": "manual", "amount": 50.0, "in_person": True, "method": "cash"}
        listed = next(s for s in run(server.admin_video_sessions(DESK))["sessions"] if s["id"] == made["id"])
        assert listed["owed_back"] == 50.0 and listed["refund_state"] == "manual" and listed["paid_how"] == "cash"
        assert _income(user) == [("tab_payment", 50.0, "cash")], "nothing is reversed until the money is actually handed back"

        give = lambda staff=DESK: run(server.admin_video_session_money_given_back(made["id"], server.VideoPayIn(method="cash"), staff))  # noqa: E731
        assert _refused(lambda: give(TRAINER), 403).detail == "Missing permission: take_payments"
        back = give()
        assert back["owed_back"] == 0.0 and back["refund_state"] == "sent" and back["taken"]["pos_open_drawer_token"]
        give()   # pressed twice
        assert _income(user) == [("refund", -50.0, "cash"), ("tab_payment", 50.0, "cash")]
        assert round(_expected_cash(register_open) - before, 2) == -50.0
        refund_row = run(server.db.retail_sales.find_one({"client_id": user["client_id"], "source_kind": "refund"}, {"_id": 0}))
        assert server._finance_income_category(refund_row) == "refunds_reversals"


def test_money_is_only_given_back_for_a_cancelled_session_that_is_owed_it(register_open):
    with _buyer() as user:
        made = _schedule_paid(user, method="check", tendered_amount=None)
        give = lambda: run(server.admin_video_session_money_given_back(made["id"], server.VideoPayIn(method="check"), DESK))  # noqa: E731
        assert "Cancel the session first" in _refused(give, 409).detail
        # Missed twice → forfeited: the payment is kept, so nothing is owed back...
        past = (server.business_today() - timedelta(days=1)).isoformat()
        for _ in range(2):
            run(server.db.bookings.update_one({"id": made["id"]}, {"$set": {"date": past}, "$unset": {"video.needs_new_time": ""}}))
            run(server.admin_video_session_missed(made["id"], OWNER))
        assert _row(made)["video"].get("forfeited") is True
        assert "No money is owed back" in _refused(give, 409).detail
        # ...until the owner chooses Refund.
        run(server.admin_override_video_session(made["id"], server.VideoOverrideIn(action="refund", reason="family emergency"), OWNER))
        assert give()["refund_state"] == "sent"
        assert _income(user) == [("refund", -50.0, "check"), ("tab_payment", 50.0, "check")]

        # One paid online is refunded to the card, never "given back" at the desk.
        online = _book(user, _wednesday(), "13:00")
        from test_video_session_payment import _pay
        _pay(user, online)
        refuse = _refused(lambda: run(server.admin_video_session_money_given_back(online["id"], server.VideoPayIn(method="cash"), DESK)), 409)
        assert "wasn't paid for in person" in refuse.detail


# ───────────────────────────── the card reader
#
# The screen charges the reader first (the Register's own /pos/terminal routes), so by
# the time `pay` runs the card HAS been charged. What these pin: the charge is proved
# with Stripe, used once, and a session is never left unpaid with a card charged.

class _Obj(dict):
    __getattr__ = dict.__getitem__


class _StripeError(Exception):
    def __init__(self, user_message):
        super().__init__(user_message)
        self.user_message = user_message


class _Reader:
    """Stripe, as far as a card-reader payment needs it. `intents` maps a
    payment id to what Stripe says about it; refunds made are in `refunds`."""

    def __init__(self, intents, refuse_refunds=False):
        outer = self
        self.refunds = []

        class PaymentIntent:
            @staticmethod
            def retrieve(pi_id):
                if pi_id not in intents:
                    raise _StripeError("No such payment.")
                return _Obj(intents[pi_id])

        class Refund:
            @staticmethod
            def create(**kw):
                if refuse_refunds:
                    raise _StripeError("Could not refund the charge.")
                outer.refunds.append(kw)
                return _Obj(id=f"re_{uuid.uuid4().hex[:8]}", **kw)

        class _Errors:
            StripeError = _StripeError

        self.PaymentIntent, self.Refund, self.error = PaymentIntent, Refund, _Errors


@pytest.fixture
def reader(monkeypatch):
    """A working card reader. Yields (make a paid charge → its id, the fake Stripe)."""
    intents, made = {}, []
    fake = _Reader(intents)
    monkeypatch.setattr(server, "stripe", fake)
    monkeypatch.setattr(server, "STRIPE_TERMINAL_ENABLED", True)
    monkeypatch.setattr(server, "STRIPE_TERMINAL_READER_ID", "tmr_test123")
    monkeypatch.setattr(server, "STRIPE_SECRET_KEY", "sk_test_fake")

    def charge(amount=50.0, status="succeeded"):
        pi = "pi_" + uuid.uuid4().hex[:12]
        intents[pi] = {"status": status, "amount_received": int(round(amount * 100)) if status == "succeeded" else 0}
        made.append(pi)
        return pi
    yield charge, fake
    run(server.db.booking_checkout_stripe_terminal_claims.delete_many({"payment_intent_id": {"$in": made}}))


def _hold(user, staff=DESK, when="10:00"):
    body = server.VideoScheduleIn(client_id=user["client_id"], dog_id=user["dog_id"], date=_wednesday(), time=when, hold_for_payment=True)
    return run(server.admin_schedule_video_session(body, staff))


def _pay_on_reader(held, pi, staff=DESK):
    return run(server.admin_video_session_pay(held["id"], server.VideoPayIn(method="stripe_terminal", provider_ref=pi), staff))


def test_the_session_is_booked_first_then_paid_on_the_card_reader(register_open, reader, sent):
    charge, stripe = reader
    with _buyer() as user, _buyer() as other:
        before = _expected_cash(register_open)
        held = _hold(user)
        assert held["state"] == "awaiting_payment" and held["paid"] is False and _row(held)["video"]["hold_until"]
        assert not sent, "nothing is confirmed until the card has gone through"

        pi = charge()
        paid = _pay_on_reader(held, pi)
        assert paid["state"] == "confirmed" and paid["paid_how"] == "stripe_terminal" and paid["taken"]["amount"] == 50.0
        row = _row(held)["video"]
        assert row["paid_in_person"]["provider_ref"] == pi and "hold_until" not in row
        income = run(server.db.retail_sales.find_one({"client_id": user["client_id"]}, {"_id": 0}))
        assert (income["source_kind"], income["amount"], income["payment_method"], income["processor_payment_id"]) == ("tab_payment", 50.0, "stripe_terminal", pi)
        assert server._finance_income_category(income) == "video_sessions"
        assert round(_expected_cash(register_open) - before, 2) == 0.0, "a card is not cash in the drawer"
        assert [m["rows"]["Service"] for m in sent if m["slug"] == "client_booking_approved"] == ["Video Help Session"]

        # Pressed twice: nothing more is taken.
        assert _pay_on_reader(held, pi)["state"] == "confirmed" and len(_income(user)) == 1
        # One swipe pays one session. Using it for another is refused, and (it being
        # the first session's money) nothing is refunded.
        second = _hold(other)
        assert "already applied" in _refused(lambda: _pay_on_reader(second, pi), 400).detail
        assert stripe.refunds == [] and _row(second)["video"].get("paid") is False
        # Who may hold a time for the reader: only a login that takes payments.
        assert _refused(lambda: _hold(other, staff=TRAINER, when="13:00"), 403).detail == "Missing permission: take_payments"


def test_a_charge_that_did_not_go_through_or_is_for_the_wrong_amount_pays_nothing(register_open, reader):
    charge, stripe = reader
    with _buyer() as user:
        held = _hold(user)
        for pi in (charge(status="requires_payment_method"), charge(amount=5.0), "pi_never_existed", ""):
            _refused(lambda: _pay_on_reader(held, pi), 400)
        assert _row(held)["video"].get("paid") is False and _income(user) == []
        assert stripe.refunds == [], "nothing was taken, so there is nothing to send back"
        # The reader is charged for a session that is already booked, never the other way round.
        body = server.VideoScheduleIn(client_id=user["client_id"], dog_id=user["dog_id"], date=_wednesday(), time="13:00",
                                      payment=server.VideoPayIn(method="stripe_terminal", provider_ref=charge()))
        assert "book the session first" in _refused(lambda: run(server.admin_schedule_video_session(body, DESK)), 400).detail
        assert run(server.db.bookings.count_documents({"client_id": user["client_id"]})) == 1 and stripe.refunds == []


@pytest.mark.parametrize("meanwhile", ["paid another way", "cancelled", "hold ran out and it is gone"])
def test_if_the_session_cannot_take_the_payment_the_card_is_refunded_at_once(register_open, reader, meanwhile):
    charge, stripe = reader
    with _buyer() as user:
        held = _hold(user)
        if meanwhile == "paid another way":
            run(server.admin_video_session_pay(held["id"], server.VideoPayIn(method="check"), DESK))
        elif meanwhile == "cancelled":
            run(server.db.bookings.update_one({"id": held["id"]}, {"$set": {"status": "cancelled"}}))
        else:
            run(server.db.bookings.delete_one({"id": held["id"]}))
        pi = charge()
        refused = _refused(lambda: _pay_on_reader(held, pi), 404 if meanwhile.startswith("hold") else 409)
        assert refused.detail.endswith("The card charge has been refunded.")
        assert [(r["payment_intent"], r["amount"]) for r in stripe.refunds] == [(pi, 5000)]
        # No reader income was written for a payment that was sent back.
        assert not [r for r in _income(user) if r[2] == "stripe_terminal"]


def test_if_that_refund_fails_staff_are_told_loudly_which_charge_to_refund(register_open, reader, monkeypatch):
    charge, _ = reader
    with _buyer() as user:
        held = _hold(user)
        run(server.admin_video_session_pay(held["id"], server.VideoPayIn(method="check"), DESK))
        pi = charge()
        intents = {pi: {"status": "succeeded", "amount_received": 5000}}
        monkeypatch.setattr(server, "stripe", _Reader(intents, refuse_refunds=True))
        detail = _refused(lambda: _pay_on_reader(held, pi), 409).detail
        assert "THE CARD WAS CHARGED and could not be refunded automatically" in detail and pi in detail


def test_cancelling_one_paid_on_the_reader_refunds_that_card_by_itself(register_open, reader):
    charge, stripe = reader
    with _buyer() as user:
        held = _hold(user)
        pi = charge()
        _pay_on_reader(held, pi)
        done = run(server.cancel_booking(held["id"], False, user))   # the client cancels, ahead of the cutoff
        assert done["refund"] == {"state": "sent", "amount": 50.0, "in_person": True, "method": "stripe_terminal"}
        assert [(r["payment_intent"], r["amount"]) for r in stripe.refunds] == [(pi, 5000)]
        listed = next(s for s in run(server.admin_video_sessions(DESK))["sessions"] if s["id"] == held["id"])
        assert listed["refund_state"] == "sent" and listed["owed_back"] == 0.0, "nobody has money to hand back"
        assert _income(user) == [("refund", -50.0, "stripe_terminal"), ("tab_payment", 50.0, "stripe_terminal")]
        run(server.cancel_booking(held["id"], False, user))          # again: no second refund
        assert len(stripe.refunds) == 1 and len(_income(user)) == 2


def test_if_the_reader_refund_fails_on_cancel_it_becomes_money_to_give_back(register_open, reader, monkeypatch):
    charge, _ = reader
    with _buyer() as user:
        held = _hold(user)
        pi = charge()
        _pay_on_reader(held, pi)
        monkeypatch.setattr(server, "stripe", _Reader({pi: {"status": "succeeded", "amount_received": 5000}}, refuse_refunds=True))
        done = run(server.cancel_booking(held["id"], False, OWNER))
        assert done["ok"] is True and done["refund"]["state"] == "manual"
        listed = next(s for s in run(server.admin_video_sessions(DESK))["sessions"] if s["id"] == held["id"])
        assert listed["owed_back"] == 50.0 and _income(user) == [("tab_payment", 50.0, "stripe_terminal")]
        give = lambda how: run(server.admin_video_session_money_given_back(held["id"], server.VideoPayIn(method=how), DESK))  # noqa: E731
        assert "how you gave the money back" in _refused(lambda: give("stripe_terminal"), 400).detail   # the app's own job, not a button
        assert give("check")["refund_state"] == "sent"
        assert _income(user) == [("refund", -50.0, "check"), ("tab_payment", 50.0, "stripe_terminal")]
