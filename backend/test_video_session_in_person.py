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


# ───────────────────────────── paying more than one way (a split)

def _schedule_split(user, tenders, staff=DESK, when="10:00"):
    body = server.VideoScheduleIn(client_id=user["client_id"], dog_id=user["dog_id"], date=_wednesday(), time=when,
                                  payment=server.VideoPayIn(tenders=tenders))
    return run(server.admin_schedule_video_session(body, staff))


def test_a_payment_can_be_split_and_each_part_is_counted_the_way_it_was_paid(register_open):
    with _buyer() as user:
        before = _expected_cash(register_open)
        made = _schedule_split(user, [{"method": "cash", "amount": 20}, {"method": "check", "amount": 30}])
        assert made["state"] == "confirmed" and made["paid_how"] == "split"
        assert made["paid_parts"] == [{"method": "cash", "amount": 20.0}, {"method": "check", "amount": 30.0}]
        assert made["taken"]["amount"] == 50.0 and made["taken"]["pos_open_drawer_token"], "there is cash, so the drawer opens"
        # Two income rows that are together the one $50 payment; the drawer only gets the cash part.
        assert _income(user) == [("tab_payment", 20.0, "cash"), ("tab_payment", 30.0, "check")]
        rows = run(server.db.retail_sales.find({"client_id": user["client_id"]}, {"_id": 0}).to_list(5))
        assert {server._finance_income_category(r) for r in rows} == {"video_sessions"}
        assert round(_expected_cash(register_open) - before, 2) == 20.0
        assert _row(made)["video"]["paid_amount"] == 50.0

        # Cancelled: the whole $50 is owed back, and giving it back is recorded once.
        assert run(server.cancel_booking(made["id"], False, OWNER))["refund"]["amount"] == 50.0
        back = run(server.admin_video_session_money_given_back(made["id"], server.VideoPayIn(method="cash"), DESK))
        assert back["refund_state"] == "sent" and back["owed_back"] == 0.0
        assert ("refund", -50.0, "cash") in _income(user)


def test_if_one_part_of_a_split_cannot_be_recorded_nothing_is_left_half_done(register_open, monkeypatch):
    """The cash part's income row is written, then the check part's fails. The
    cash row is taken back out, and through the deletion log: a backup taken in
    that moment must not bring it back later as income nobody received."""
    from domains.video_sessions import in_person

    class _CheckPartFails(dict):
        def __getitem__(self, key):
            if key == "check":
                raise RuntimeError("the database went away")
            return super().__getitem__(key)

    monkeypatch.setattr(in_person, "LABELS", _CheckPartFails(in_person.LABELS))
    logged = lambda: run(server.db.deleted_records.count_documents({"collection": "retail_sales"}))   # noqa: E731
    with _buyer() as user:
        before = logged()
        failed = _refused(lambda: _schedule_split(user, [{"method": "cash", "amount": 20}, {"method": "check", "amount": 30}]), 503)
        assert "not marked paid" in failed.detail
        assert _income(user) == [], "the cash part's row is gone too"
        assert run(server.db.bookings.count_documents({"client_id": user["client_id"], "video.paid": True})) == 0
        assert logged() == before + 1, "its removal is on the deletion log"


def test_the_parts_of_a_split_must_add_up_to_the_price(register_open):
    with _buyer() as user:
        short = _refused(lambda: _schedule_split(user, [{"method": "cash", "amount": 20}, {"method": "check", "amount": 25}]), 400)
        assert short.detail == "The ways of paying add up to $45.00, but the session is $50.00."
        over = _refused(lambda: _schedule_split(user, [{"method": "venmo", "amount": 30}, {"method": "check", "amount": 30}]), 400)
        assert "add up to $60.00" in over.detail
        twice = _refused(lambda: _schedule_split(user, [{"method": "cash", "amount": 20}, {"method": "cash", "amount": 30}]), 400)
        assert "all the cash in one part" in twice.detail
        short_cash = [{"method": "cash", "amount": 20, "tendered_amount": 10}, {"method": "check", "amount": 30}]
        assert "less than the amount due" in _refused(lambda: _schedule_split(user, short_cash), 400).detail
        assert run(server.db.bookings.count_documents({"client_id": user["client_id"]})) == 0 and _income(user) == []


def test_part_on_the_card_reader_and_part_in_cash(register_open, reader):
    charge, stripe = reader
    with _buyer() as user:
        held = _hold(user)
        # A charge for the whole price is not the charge for a $30 part.
        wrong = [{"method": "cash", "amount": 20}, {"method": "stripe_terminal", "amount": 30, "provider_ref": charge(50.0)}]
        _refused(lambda: run(server.admin_video_session_pay(held["id"], server.VideoPayIn(tenders=wrong), DESK)), 400)
        assert _row(held)["video"].get("paid") is False and _income(user) == []

        pi = charge(30.0)
        parts = [{"method": "cash", "amount": 20}, {"method": "stripe_terminal", "amount": 30, "provider_ref": pi}]
        paid = run(server.admin_video_session_pay(held["id"], server.VideoPayIn(tenders=parts), DESK))
        assert paid["state"] == "confirmed" and paid["paid_how"] == "split"
        assert _income(user) == [("tab_payment", 20.0, "cash"), ("tab_payment", 30.0, "stripe_terminal")]

        # Cancelled: the card part goes back to the card by itself; only the cash is left for a person.
        done = run(server.cancel_booking(held["id"], False, OWNER))
        assert [(r["payment_intent"], r["amount"]) for r in stripe.refunds] == [(pi, 3000)]
        assert done["refund"]["state"] == "manual" and done["refund"]["amount"] == 20.0
        listed = next(s for s in run(server.admin_video_sessions(DESK))["sessions"] if s["id"] == held["id"])
        assert listed["owed_back"] == 20.0
        assert ("refund", -30.0, "stripe_terminal") in _income(user)
        run(server.cancel_booking(held["id"], False, OWNER))            # again: the card is not refunded twice
        assert len(stripe.refunds) == 1
        back = run(server.admin_video_session_money_given_back(held["id"], server.VideoPayIn(method="cash"), DESK))
        assert back["refund_state"] == "sent" and back["refund_amount"] == 50.0 and back["taken"]["amount"] == 20.0
        assert sorted(a for k, a, _ in _income(user) if k == "refund") == [-30.0, -20.0]


def test_a_split_that_cannot_be_used_sends_its_card_part_back(register_open, reader):
    charge, stripe = reader
    with _buyer() as user:
        held = _hold(user)
        run(server.admin_video_session_pay(held["id"], server.VideoPayIn(method="check"), DESK))   # paid another way meanwhile
        pi = charge(30.0)
        parts = [{"method": "cash", "amount": 20}, {"method": "stripe_terminal", "amount": 30, "provider_ref": pi}]
        refused = _refused(lambda: run(server.admin_video_session_pay(held["id"], server.VideoPayIn(tenders=parts), DESK)), 409)
        assert refused.detail.endswith("The card charge has been refunded.")
        assert [(r["payment_intent"], r["amount"]) for r in stripe.refunds] == [(pi, 3000)]
        assert _income(user) == [("tab_payment", 50.0, "check")]


# ───────────────────────────── the receipt

def test_a_desk_payment_has_a_receipt_that_can_be_viewed_printed_and_emailed(register_open, monkeypatch):
    real = server.get_receipt_settings

    async def printing_off():   # so "prints by itself" (the next test) is its own question
        return {**await real(), "auto_print_receipts": False}
    monkeypatch.setattr(server, "get_receipt_settings", printing_off)
    with _buyer() as user, _buyer() as stranger:
        made = _schedule_paid(user)                      # $50 cash, $60 handed over
        rid = made["receipt_id"]
        assert rid and made["taken"]["receipt_id"] == rid and made["taken"]["pos_print_receipt_token"] is None
        receipt = run(server.view_receipt("tab_payment", rid, DESK))
        assert receipt["kind"] == "tab_payment" and receipt["receipt_number"] == rid[:8].upper()
        assert receipt["payment_amount"] == 50.0 and receipt["payment_method"] == "Cash"
        assert receipt["tendered_amount"] == 60.0 and receipt["change_given"] == 10.0
        assert [(li["amount"], "Video Help Session" in li["description"]) for li in receipt["line_items"]] == [(50.0, True)]
        assert receipt["client_name"].endswith("Robin Vale") and receipt["staff_name"] == "Dee Desk"
        # The client may see their own; nobody else's; and a made-up number is not a receipt.
        assert run(server.view_receipt("tab_payment", rid, user))["payment_amount"] == 50.0
        assert _refused(lambda: run(server.view_receipt("tab_payment", rid, stranger)), 403)
        assert _refused(lambda: run(server.view_receipt("tab_payment", "no-such-receipt", DESK)), 404)

        # Printed on the front-desk printer: a token the printer program swaps for this same receipt, once.
        assert _refused(lambda: run(server.admin_video_session_receipt_print_token(made["id"], TRAINER)), 403)
        token = run(server.admin_video_session_receipt_print_token(made["id"], DESK))["print_receipt_token"]
        printed = run(server.get_pos_receipt_payload(token))
        assert printed["kind"] == "tab_payment" and printed["payment_amount"] == 50.0 and printed["receipt_number"] == rid[:8].upper()
        assert _refused(lambda: run(server.get_pos_receipt_payload(token)), 409)

        # After the money has gone back, the receipt says so.
        run(server.cancel_booking(made["id"], False, OWNER))
        run(server.admin_video_session_money_given_back(made["id"], server.VideoPayIn(method="cash"), DESK))
        after = run(server.view_receipt("tab_payment", rid, DESK))
        assert [(li["description"], li["amount"]) for li in after["line_items"]][-1] == ("Refunded", -50.0)

        # A split says each part.
        split = _schedule_split(user, [{"method": "cash", "amount": 20}, {"method": "check", "amount": 30}], when="13:00")
        assert run(server.view_receipt("tab_payment", split["receipt_id"], DESK))["payment_method"] == "Cash $20.00 + Check $30.00"

        # A session with no desk payment has no receipt to print.
        free = run(server.admin_schedule_video_session(server.VideoScheduleIn(
            client_id=user["client_id"], dog_id=user["dog_id"], date=_wednesday(), time="15:00", free=True, free_reason="gift"), OWNER))
        assert free["receipt_id"] == ""
        assert _refused(lambda: run(server.admin_video_session_receipt_print_token(free["id"], DESK)), 404)


def test_the_receipt_prints_by_itself_when_receipts_are_set_to_print(register_open, monkeypatch):
    real = server.get_receipt_settings

    async def printing_on():
        return {**await real(), "auto_print_receipts": True}
    monkeypatch.setattr(server, "get_receipt_settings", printing_on)
    with _buyer() as user:
        made = _schedule_paid(user, method="check", tendered_amount=None)
        token = made["taken"]["pos_print_receipt_token"]
        assert token and run(server.get_pos_receipt_payload(token))["payment_method"] == "Check"


def test_an_ordinary_account_payment_receipt_is_untouched(register_open):
    with _buyer() as user:
        paid = run(server.apply_tab_payment(user["client_id"], server.TabPaymentIn(amount=15.0, method="check", notes="toward tab"), OWNER))
        try:
            receipt = run(server.view_receipt("tab_payment", paid["row"]["id"], OWNER))
            assert receipt["payment_amount"] == 15.0 and receipt["line_items"][0]["description"] == "toward tab"
        finally:
            run(server.db.payment_ledger.delete_many({"client_id": user["client_id"]}))


# ───────────────────────────── a dispute on a card-reader payment

def test_a_dispute_on_a_reader_payment_is_tied_to_the_session(register_open, reader):
    charge, _ = reader
    with _buyer() as user:
        held = _hold(user)
        pi = charge()
        _pay_on_reader(held, pi)
        payment = run(server.db.payments.find_one({"source.stripe_payment_intent_id": pi}, {"_id": 0}))
        assert payment and payment["amount"] == 50.0 and payment["client_id"] == user["client_id"]
        assert payment["source"]["video_booking_id"] == held["id"]

        dispute_id = "dp_" + uuid.uuid4().hex[:10]
        try:
            run(server._handle_stripe_dispute_event({"id": dispute_id, "payment_intent": pi, "amount": 5000, "currency": "usd",
                                                     "status": "needs_response", "reason": "fraudulent"}))
            saved = run(server.db.stripe_disputes.find_one({"id": dispute_id}, {"_id": 0}))
            assert saved["payment_id"] == payment["id"] and saved["client_id"] == user["client_id"]
            listed = next(s for s in run(server.admin_video_sessions(DESK))["sessions"] if s["id"] == held["id"])
            assert listed["dispute_status"] == "needs_response"

            # Lost: the money comes off the books, once, against this client.
            lost = {"id": dispute_id, "payment_intent": pi, "amount": 5000, "currency": "usd", "status": "lost", "reason": "fraudulent"}
            run(server._handle_stripe_dispute_event(lost))
            run(server._handle_stripe_dispute_event(lost))
            losses = run(server.db.retail_sales.find({"stripe_dispute_id": dispute_id}, {"_id": 0}).to_list(5))
            assert [(r["source_kind"], r["amount"], r["client_id"]) for r in losses] == [("stripe_dispute_loss", -50.0, user["client_id"])]
            listed = next(s for s in run(server.admin_video_sessions(DESK))["sessions"] if s["id"] == held["id"])
            assert listed["dispute_status"] == "lost"
        finally:
            run(server.db.stripe_disputes.delete_many({"id": dispute_id}))
            run(server.db.retail_sales.delete_many({"stripe_dispute_id": dispute_id}))
