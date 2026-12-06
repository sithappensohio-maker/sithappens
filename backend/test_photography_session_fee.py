"""A photography session's fee (domains/photography/fee.py, fee_online.py).

The fee is paid apart from the visit, the way a Video Help Session is. These
pin the money:

  * the bookings carry no money; the session has ONE fee, however many dogs;
  * a client's pay-to-book session holds its time unpaid for a few minutes,
    paying confirms it once and files the income once under Photography
    Sessions, and a hold that runs out frees the time and is deleted;
  * the fee can be taken at the desk (cash with change, a split, the card
    reader), once, with a receipt, or waived with a reason;
  * check-out refuses while the fee is owed and then charges $0 for the
    session, so the money is never counted twice;
  * cancelling the session gives the money back, and there is no
    cancellation charge;
  * taking the fee needs the take-payments permission, waiving it needs the
    pricing one, and a client only ever sees their own session's fee.

Stripe is faked (the helpers of the Video Session tests).
"""
import contextlib
import datetime as dt
import uuid

import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import email_service
import server
from _test_loop import run
from domains.photography import fee as fees, fee_online, service_fields, sessions
from test_video_session_in_person import DESK, TRAINER, _expected_cash, reader, register_open  # noqa: F401
from test_video_session_payment import OWNER, _checkout, _land, _refused, stripe_and_settings  # noqa: F401
from test_video_session_refund import stripe_refunds  # noqa: F401

TAG = "TEST_PHOTO_FEE"
G = vars(server)
VACCINES = {"rabies": "2035-01-01", "dhpp": "2035-01-01", "bordetella": "2035-01-01"}
_days = iter(range(8, 55))


def _open_day():
    """A day of its own for each call, on which photography is open 9 to 4."""
    settings = run(server.get_settings())
    closed = set(settings.get("closed_dates") or [])
    while True:
        day = server.business_today() + dt.timedelta(days=next(_days))
        row = server._service_hours_for_date(settings, "photography", day)
        if not row.get("closed") and day.isoformat() not in closed and row.get("open", "09:00") <= "09:00" and row.get("close", "17:00") >= "16:00":
            return day.isoformat()


def _service(**photo):
    fields = {"included_pets": 1, "max_pets": 3, "extra_pet_fee": 15, **photo}
    doc = {"id": str(uuid.uuid4()), "slug": f"{TAG.lower()}-{uuid.uuid4().hex[:6]}", "name": f"{TAG} Studio Portrait",
           "service_type": "photography", "base_price": 50.0, "duration_minutes": 30, "capacity_per_slot": 1, "active": True,
           "tag": TAG, "photo": service_fields.clean(service_fields.PhotoServiceIn(**fields).model_dump(), "photography")}
    run(server.db.services.insert_one(dict(doc)))
    return doc


@contextlib.contextmanager
def _family(dogs=("Biscuit",)):
    cid = f"{TAG}-c-{uuid.uuid4().hex[:8]}"
    run(server.db.clients.insert_one({"id": cid, "name": f"{TAG} Robin Vale", "email": f"{uuid.uuid4().hex[:8]}@example.com",
                                      "client_status": "active", "created_at": "2026-01-01T00:00:00Z"}))
    run(server.db.waiver_signatures.insert_one({"id": f"{TAG}-w-{uuid.uuid4().hex[:8]}", "client_id": cid,
                                                "waiver_version": 99, "signed_at": server.now_iso()}))
    ids = []
    for name in dogs:
        did = f"{TAG}-d-{uuid.uuid4().hex[:8]}"
        run(server.db.dogs.insert_one({"id": did, "name": name, "owner_id": cid, "vaccines": VACCINES}))
        ids.append(did)
    try:
        yield {"id": f"u-{cid}", "role": "client", "client_id": cid, "name": "Robin", "dog_ids": ids, "dog_id": ids[0]}
    finally:
        orders = [o["id"] for o in run(server.db.shop_orders.find({"client_id": cid}, {"_id": 0, "id": 1}).to_list(50))]
        keys = [sessions.key_of(b) for b in run(server.db.bookings.find({"client_id": cid}, {"_id": 0, "id": 1, "group_id": 1}).to_list(50))]
        for coll in ("shop_orders", "shop_checkout_claims", "shop_payment_attempts", "payments", "bookings", "retail_sales",
                     "waiver_signatures"):
            run(server.db[coll].delete_many({"client_id": cid}))
        run(server.db.retail_sales.delete_many({"shop_order_id": {"$in": orders}}))
        run(server.db.photo_sessions.delete_many({"session_key": {"$in": keys}}))
        # The session's emails: what went (notification_log) and what is still waiting (email_outbox).
        run(server.db.notification_log.delete_many({"session_key": {"$in": keys}}))
        run(server.db.email_outbox.delete_many({"on_success.meta.session_key": {"$in": keys}}))
        run(server.db.dogs.delete_many({"owner_id": cid}))
        run(server.db.clients.delete_many({"id": cid}))


@pytest.fixture
def sent(monkeypatch):
    """Emails caught instead of sent, each stamped as delivered the way a real
    send is, so "this goes once" is decided by the real rule (the stamp)."""
    out = []

    async def capture(*, slug, to_email, ctx=None, rows=None, on_success=None, **kw):
        out.append({"slug": slug, "to": to_email, "ctx": ctx or {}, "rows": dict(rows or [])})
        if on_success:
            await email_service._apply_outbox_success(on_success)
        return True
    monkeypatch.setattr(email_service, "_dispatch", capture)
    return out


@pytest.fixture(scope="module", autouse=True)
def _tidy():
    yield
    run(server.db.services.delete_many({"tag": TAG}))
    run(server.db.stripe_refund_attempts.delete_many({"idempotency_key": {"$regex": "^photo_refund:"}}))


def _book(user, svc, day, when="10:00", *, by=None):
    body = server.BookingIn(dog_id=user["dog_id"], date=day, service_type="photography", service_id=svc["id"], time=when)
    return run(server.create_booking(body=body, user=by or user))


def _row(booked):
    return run(server.db.bookings.find_one({"id": booked["id"]}, {"_id": 0}))


def _fee(booked):
    return (run(server.db.photo_sessions.find_one({"session_key": sessions.key_of(booked)}, {"_id": 0})) or {}).get("fee") or {}


def _line(booked):
    return server.ShopCartItemIn(kind="photo_session", ref_id=fee_online.ref_id_for(sessions.key_of(booked)), quantity=1)


def _income(user):
    rows = run(server.db.retail_sales.find({"client_id": user["client_id"]}, {"_id": 0}).to_list(20))
    return sorted((r.get("source_kind"), r["amount"], r.get("payment_method")) for r in rows)


def _check_in(booked):
    run(server.db.bookings.update_one({"id": booked["id"]}, {"$set": {"checked_in_at": server.now_iso(), "checked_in_by": "test"}}))


def _lapse(booked):
    past = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=1)).isoformat()
    run(server.db.bookings.update_many({"$or": [{"id": booked["id"]}, {"group_id": booked.get("group_id") or "-"}]},
                                       {"$set": {fees.HOLD: past}}))


def _listed(user, day):
    """The booking lists staff see for that day."""
    rows = [b if isinstance(b, dict) else b.model_dump() for b in run(server.list_bookings(user=OWNER, start_date=day, end_date=day))]
    return [b["id"] for b in rows if b.get("client_id") == user["client_id"]]


# ───────────────────────────── book, pay online, confirmed

def test_a_client_books_holds_the_time_and_paying_online_confirms_it_once(sent):
    svc = _service()
    with _family() as user:
        day = _open_day()
        booked = _book(user, svc, day)
        row = _row(booked)
        assert row["status"] == "approved" and row[fees.FLAG] is True and row[fees.HOLD]
        assert row["estimated_price"] == 0.0 and row["pricing_snapshot"]["unit_price"] == 0.0, "no money on the booking"
        assert _listed(user, day) == [], "a hold is not a booking staff plan around yet"
        assert not sent, "nobody is told until it is paid"

        shown = run(server.portal_photo_fee(booked["id"], user))
        assert (shown["state"], shown["price"], shown["pets"], shown["pay_when"]) == ("unpaid", 50.0, 1, "online")
        assert shown["pay"] == {"kind": "photo_session", "ref_id": f"ps:{booked['id']}", "amount": 50.0} and shown["hold_until"]
        assert "receipt_id" not in shown, "staff details stay with staff"

        out = _checkout(user, [_line(booked)])
        assert _row(booked)[fees.HOLD] > row[fees.HOLD], "the card page stretches the hold"
        order, attempt, session = _land(out)
        assert order["total"] == 50.0 and order["tax_amount"] == 0 and order["discount_amount"] == 0
        assert order["status"] == "paid" and order["fulfillment_status"] == "fulfilled" and order["lines"][0]["taxable"] is False
        paid = _fee(booked)
        assert paid["paid"] is True and paid["paid_amount"] == 50.0 and paid["paid_how"] == "online" and paid["paid_order_id"] == order["id"]
        assert fees.HOLD not in _row(booked) and _listed(user, day) == [booked["id"]]

        income = run(server.db.retail_sales.find_one({"client_id": user["client_id"]}, {"_id": 0}))
        assert (income["source_kind"], income["amount"], income["tax_amount"], income["photo_session_key"]) == ("photo_session_fee", 50.0, 0.0, booked["id"])
        assert server._finance_income_category(income) == "photography_sessions"
        assert server.FINANCE_INCOME_CATEGORY_LABELS["photography_sessions"] == "Photography Sessions"
        assert [m["slug"] for m in sent].count("photo_session_confirmed") == 1

        after = run(server.portal_photo_fee(booked["id"], user))
        assert (after["state"], after["pay"], after["hold_until"]) == ("paid", None, None)
        # Payment status and production status are two different things.
        studio = run(server.admin_photo_session(booked["id"], OWNER))
        assert (studio["status"], studio["fee"]["state"], studio["fee"]["paid_how"]) == ("confirmed", "paid", "online")

        # The same payment delivered again (webhook replay, Retry Fulfillment) changes nothing.
        run(server._apply_shop_payment(attempt, session))
        run(fee_online.fulfill_line(order, order["lines"][0]))
        assert _fee(booked) == paid and len(_income(user)) == 1
        assert [m["slug"] for m in sent].count("photo_session_confirmed") == 1
        # ...and it can't be paid a second time.
        assert "already paid" in _refused(lambda: _checkout(user, [_line(booked)]), 409).detail


def test_the_amount_and_the_session_come_from_the_server_never_the_cart():
    svc = _service()
    with _family() as user, _family() as stranger:
        booked = _book(user, svc, _open_day())
        assert _refused(lambda: _checkout(stranger, [_line(booked)]), 404).detail.startswith("That photography session wasn't found")
        two = server.ShopCartItemIn(kind="photo_session", ref_id=f"ps:{booked['id']}", quantity=2)
        assert _refused(lambda: _checkout(user, [two]), 422).detail == "A photography session is paid for once."
        nothing = server.ShopCartItemIn(kind="photo_session", ref_id="ps:no-such-session", quantity=1)
        _refused(lambda: _checkout(user, [nothing]), 404)
        with pytest.raises(HTTPException) as err:
            run(server.portal_photo_fee(booked["id"], stranger))
        assert err.value.status_code == 404


def test_one_fee_for_the_whole_session_and_each_extra_pet_adds_its_fee(sent):
    svc = _service()   # $50 covers one pet, +$15 for each pet after
    with _family(dogs=("Biscuit", "Clover")) as user:
        day = _open_day()
        body = server.BookingGroupIn(dogs=[{"dog_id": d} for d in user["dog_ids"]], date=day, service_type="photography",
                                     service_id=svc["id"], time="11:00")
        made = run(server.create_booking_group(body=body, user=user))
        first, second = made["bookings"]
        assert run(server.db.photo_sessions.count_documents({"session_key": made["group_id"]})) == 1
        fee = _fee({"id": first["id"], "group_id": made["group_id"]})
        assert (fee["price"], fee["pets"]) == (65.0, 2)
        order, _a, _s = _land(_checkout(user, [_line({"id": first["id"], "group_id": made["group_id"]})]))
        assert order["total"] == 65.0
        assert all(fees.HOLD not in _row(b) for b in (first, second)), "both dogs' rows are let go of together"
        assert _income(user) == [("photo_session_fee", 65.0, "stripe_online")]
        assert run(server.portal_photo_fee(second["id"], user))["state"] == "paid", "either dog's booking is the same session"


def test_the_service_list_tells_the_booking_screen_how_the_fee_is_priced_paid_and_what_it_covers():
    online, later = _service(), _service(pay_when="at_session", fee_includes="3 edited digital images")
    plain = {"id": str(uuid.uuid4()), "slug": f"{TAG.lower()}-old-{uuid.uuid4().hex[:6]}", "name": f"{TAG} Old Style",
             "service_type": "photography", "base_price": 80.0, "duration_minutes": 30, "active": True, "tag": TAG}
    run(server.db.services.insert_one(dict(plain)))
    with _family() as user:
        listed = {s["id"]: s for s in run(server.list_services(user=user))}
        fee = listed[online["id"]]["session_fee"]
        assert (fee["base_price"], fee["included_pets"], fee["max_pets"], fee["extra_pet_fee"], fee["pay_when"], fee["hold_minutes"]) == \
            (50.0, 1, 3, 15.0, "online", 15)
        assert "not included" in fee["notice"] and "gallery" in fee["notice"]
        assert listed[online["id"]]["payment"]["enforced"] is True and listed[online["id"]]["books_as"] == "approved"
        at_session = listed[later["id"]]
        assert at_session["session_fee"]["pay_when"] == "at_session" and at_session["payment"]["short"] == "Pay at your session"
        assert "includes 3 edited digital images" in at_session["session_fee"]["notice"]
        assert "session_fee" not in listed[plain["id"]], "a service with no session fields says nothing new"


# ───────────────────────────── a hold that runs out

def test_an_unpaid_hold_frees_its_time_when_it_runs_out_and_is_then_deleted():
    svc = _service()
    with _family() as user, _family() as other:
        day = _open_day()
        booked = _book(user, svc, day, "13:00")
        with pytest.raises(HTTPException):
            _book(other, svc, day, "13:00")       # held: taken
        _lapse(booked)
        assert "hold has run out" in _refused(lambda: _checkout(user, [_line(booked)]), 409).detail
        taken = _book(other, svc, day, "13:00")   # the time is free the moment the hold lapses
        assert taken["time"] == "13:00"
        assert run(fees.release_lapsed(G)) >= 1
        assert _row(booked) is None and run(server.db.photo_sessions.find_one({"session_key": booked["id"]})) is None
        assert run(server.db.deleted_records.find_one({"collection": "bookings", "record_id": booked["id"]}))
        assert _row(taken)[fees.HOLD], "someone else's live hold is untouched"


def test_a_payment_landing_after_the_time_was_lost_goes_to_a_person_not_onto_someone_elses_slot():
    svc = _service()
    with _family() as user, _family() as other:
        day = _open_day()
        booked = _book(user, svc, day, "14:00")
        out = _checkout(user, [_line(booked)])
        _lapse(booked)
        _book(other, svc, day, "14:00")
        order, _a, _s = _land(out)
        assert order["fulfillment_status"] == "needs_attention" and "lost its time" in order["lines"][0]["fulfillment_error"]
        assert _fee(booked).get("paid") is not True


# ───────────────────────────── paying at the desk, and check-out

def test_a_pay_at_the_session_fee_is_taken_at_the_desk_and_checkout_then_charges_nothing(register_open, sent):
    svc = _service(pay_when="at_session")
    with _family() as user:
        booked = _book(user, svc, _open_day(), by=OWNER)
        row = _row(booked)
        assert row["status"] == "approved" and fees.HOLD not in row and row["estimated_price"] == 0.0
        assert run(server.admin_photo_fee(booked["id"], DESK))["state"] == "unpaid"

        _check_in(booked)
        owed = _refused(lambda: run(server.check_out(booked["id"], server.CheckoutIn(), OWNER)), 409)
        assert "$50.00 session fee hasn't been paid" in owed.detail
        assert _row(booked)["status"] == "approved", "nothing was half checked out"

        before = _expected_cash(register_open)
        paid = run(server.admin_photo_fee_pay(booked["id"], server.PhotoFeePayIn(method="cash", tendered_amount=60.0), DESK))
        assert (paid["state"], paid["paid_how"], paid["paid_by_name"]) == ("paid", "cash", "Dee Desk")
        assert paid["taken"]["amount"] == 50.0 and paid["taken"]["change"] == 10.0 and paid["taken"]["pos_open_drawer_token"]
        assert _income(user) == [("photo_session_fee", 50.0, "cash")]
        assert round(_expected_cash(register_open) - before, 2) == 50.0, "the cash is in the drawer's count"
        assert [m["slug"] for m in sent].count("photo_session_confirmed") == 1

        receipt = run(server._build_tab_payment_receipt_payload(paid["receipt_id"]))
        assert receipt["payment_amount"] == 50.0 and receipt["change_given"] == 10.0 and receipt["payment_method"] == "Cash"
        assert "Photography session fee" in receipt["line_items"][0]["description"]
        assert run(server._receipt_owner_client_id("tab_payment", paid["receipt_id"])) == user["client_id"]

        # Pressed twice: nothing more is taken.
        again = run(server.admin_photo_fee_pay(booked["id"], server.PhotoFeePayIn(method="cash", tendered_amount=60.0), DESK))
        assert again["taken"]["receipt_id"] == paid["receipt_id"] and len(_income(user)) == 1

        done = run(server.check_out(booked["id"], server.CheckoutIn(), OWNER))
        assert done["status"] == "completed" and float(done.get("actual_price") or 0) == 0.0
        assert float(done.get("cash_revenue") or 0) == 0.0 and float(done.get("balance_due") or 0) == 0.0
        assert _income(user) == [("photo_session_fee", 50.0, "cash")], "counted once: the fee, not the visit"
        assert run(server.admin_photo_session(booked["id"], OWNER))["status"] == "shoot_completed"


def test_a_split_payment_and_who_may_take_or_waive_the_fee(register_open):
    svc = _service(pay_when="at_session")
    with _family() as user:
        booked = _book(user, svc, _open_day(), by=OWNER)
        short = server.PhotoFeePayIn(tenders=[{"method": "cash", "amount": 20}, {"method": "check", "amount": 25}])
        assert "add up to $45.00" in _refused(lambda: run(server.admin_photo_fee_pay(booked["id"], short, DESK)), 400).detail
        assert _refused(lambda: run(server.admin_photo_fee_pay(booked["id"], server.PhotoFeePayIn(method="check"), TRAINER)), 403).detail \
            == "Missing permission: take_payments"
        assert _refused(lambda: run(server.admin_photo_fee_waive(booked["id"], server.PhotoFeeWaiveIn(reason="Friend"), DESK)), 403).detail \
            == "Missing permission: pricing"
        split = server.PhotoFeePayIn(tenders=[{"method": "cash", "amount": 20}, {"method": "check", "amount": 30}])
        paid = run(server.admin_photo_fee_pay(booked["id"], split, DESK))
        assert paid["paid_how"] == "split" and paid["paid_parts"] == [{"method": "cash", "amount": 20.0}, {"method": "check", "amount": 30.0}]
        assert _income(user) == [("photo_session_fee", 20.0, "cash"), ("photo_session_fee", 30.0, "check")]
        assert "already paid" in _refused(lambda: run(server.admin_photo_fee_waive(booked["id"], server.PhotoFeeWaiveIn(reason="x"), OWNER)), 409).detail


def test_a_waived_fee_needs_a_reason_and_leaves_no_income():
    svc = _service(pay_when="at_session")
    with _family() as user:
        booked = _book(user, svc, _open_day(), by=OWNER)
        waived = run(server.admin_photo_fee_waive(booked["id"], server.PhotoFeeWaiveIn(reason="Reshoot after a camera fault"), OWNER))
        assert (waived["state"], waived["waived_reason"], waived["waived_by_name"]) == ("waived", "Reshoot after a camera fault", "Pat Owner")
        _check_in(booked)
        done = run(server.check_out(booked["id"], server.CheckoutIn(), OWNER))
        assert done["status"] == "completed" and float(done.get("actual_price") or 0) == 0.0 and _income(user) == []
        assert "already paid (or waived)" in _refused(
            lambda: run(server.admin_photo_fee_pay(booked["id"], server.PhotoFeePayIn(method="check"), DESK)), 409).detail


def test_the_card_reader_charge_is_proved_used_once_and_sent_back_if_the_fee_cant_take_it(register_open, reader):
    charge, stripe = reader
    svc = _service(pay_when="at_session")
    with _family() as user:
        booked = _book(user, svc, _open_day(), by=OWNER)
        pi = charge()
        paid = run(server.admin_photo_fee_pay(booked["id"], server.PhotoFeePayIn(method="stripe_terminal", provider_ref=pi), DESK))
        assert paid["paid_how"] == "stripe_terminal"
        income = run(server.db.retail_sales.find_one({"client_id": user["client_id"]}, {"_id": 0}))
        assert (income["source_kind"], income["processor_payment_id"]) == ("photo_session_fee", pi)
        # A second, different charge against a fee already paid is refused and goes straight back to the card.
        extra = charge()
        refused = _refused(lambda: run(server.admin_photo_fee_pay(booked["id"], server.PhotoFeePayIn(method="stripe_terminal", provider_ref=extra), DESK)), 409)
        assert "already paid" in refused.detail and "The card charge has been refunded." in refused.detail
        assert [r["payment_intent"] for r in stripe.refunds] == [extra] and len(_income(user)) == 1


# ───────────────────────────── cancelling

def test_cancelling_a_session_paid_online_sends_the_money_back_and_frees_the_time(stripe_refunds):
    svc = _service()
    with _family() as user, _family() as other:
        day = _open_day()
        booked = _book(user, svc, day, "15:00")
        out = _checkout(user, [_line(booked)])
        intent = "pi_" + uuid.uuid4().hex[:10]
        run(server.db.shop_payment_attempts.update_one({"shop_order_id": out["order_id"]}, {"$set": {"stripe_payment_intent_id": intent}}))
        order, _a, _s = _land(out)

        assert "no cancellation charge" in _refused(lambda: run(server.cancel_booking(booked["id"], True, OWNER)), 409).detail
        done = run(server.cancel_booking(booked["id"], False, OWNER))
        assert done["refund"] == {"state": "sent", "amount": 50.0}
        assert [(c["payment_intent"], c["amount"]) for c in stripe_refunds["calls"]] == [(intent, 5000)]
        fee = _fee(booked)
        assert fee["refunded"] and fee["refund"]["state"] == "sent" and _row(booked)["status"] == "cancelled"
        fresh = run(server.db.shop_orders.find_one({"id": order["id"]}, {"_id": 0}))
        assert fresh["lines"][0]["fulfillment_status"] == "refunded" and fresh["fulfillment_status"] != "needs_attention"
        assert sorted(a for _k, a, _m in _income(user)) == [-50.0, 50.0], "the income is taken back"
        assert run(server.admin_photo_session(booked["id"], OWNER))["fee"]["state"] == "refunded"
        assert _book(other, svc, day, "15:00")["time"] == "15:00"


def test_cancelling_one_paid_in_cash_shows_staff_what_to_hand_back_and_records_it_once(register_open):
    svc = _service(pay_when="at_session")
    with _family() as user:
        booked = _book(user, svc, _open_day(), by=OWNER)
        run(server.admin_photo_fee_pay(booked["id"], server.PhotoFeePayIn(method="cash", tendered_amount=50.0), DESK))
        assert "Cancel the session first" in _refused(
            lambda: run(server.admin_photo_fee_given_back(booked["id"], server.PhotoFeePayIn(method="cash"), DESK)), 409).detail
        done = run(server.cancel_booking(booked["id"], False, OWNER))
        assert (done["refund"]["state"], done["refund"]["amount"]) == ("manual", 50.0)
        assert run(server.admin_photo_fee(booked["id"], DESK))["owed_back"] == 50.0
        back = run(server.admin_photo_fee_given_back(booked["id"], server.PhotoFeePayIn(method="cash"), DESK))
        assert (back["state"], back["owed_back"], back["given_back"]["amount"]) == ("refunded", 0.0, 50.0)
        assert _income(user) == [("photo_session_fee", 50.0, "cash"), ("refund", -50.0, "cash")]
        again = run(server.admin_photo_fee_given_back(booked["id"], server.PhotoFeePayIn(method="cash"), DESK))
        assert again["given_back"]["amount"] == 0.0 and len(_income(user)) == 2


def test_a_session_with_no_session_fields_is_paid_at_checkout_exactly_as_before():
    plain = {"id": str(uuid.uuid4()), "slug": f"{TAG.lower()}-plain-{uuid.uuid4().hex[:6]}", "name": f"{TAG} Classic Session",
             "service_type": "photography", "base_price": 80.0, "duration_minutes": 30, "active": True, "tag": TAG}
    run(server.db.services.insert_one(dict(plain)))
    with _family() as user:
        booked = _book(user, plain, _open_day(), by=OWNER)
        row = _row(booked)
        assert fees.FLAG not in row and row["estimated_price"] == 80.0
        assert run(server.admin_photo_session(booked["id"], OWNER))["fee"] == {"applies": False, "state": "none"}
        assert "no session fee" in _refused(
            lambda: run(server.admin_photo_fee_pay(booked["id"], server.PhotoFeePayIn(method="check"), DESK)), 409).detail
        _check_in(booked)
        done = run(server.check_out(booked["id"], server.CheckoutIn(payment_status="unpaid"), OWNER))
        assert done["actual_price"] == 80.0, "the visit itself carries the price, as it always has"


def test_refunding_one_session_s_line_leaves_another_session_paid_by_the_same_order_alone():
    """One card payment can cover two sessions' fees. Refunding one of them
    must cancel that session only: the other family slot stays booked and paid."""
    svc = _service()
    with _family() as user:
        day = _open_day()
        first, second = _book(user, svc, day, "10:00"), _book(user, svc, _open_day(), "11:00")
        order_id = f"TEST-ORDER-{uuid.uuid4().hex[:8]}"
        for booked in (first, second):
            run(server.db.bookings.update_one({"id": booked["id"]}, {"$unset": {fees.HOLD: ""}}))
            run(server.db.photo_sessions.update_one({"session_key": booked["id"]}, {"$set": {
                "fee.paid": True, "fee.paid_amount": 50.0, "fee.paid_how": "online", "fee.paid_order_id": order_id}}))
        order = {"id": order_id}
        line = {"item_id": "i1", "kind": "photo_session", "ref_id": f"ps:{first['id']}", "photo_session_key": first["id"]}
        run(fee_online.assert_refundable(order, line))
        run(fee_online.revoke_line(order, line, "attempt-1"))
        assert _row(first)["status"] == "cancelled" and _fee(first)["refunded"] == "attempt-1"
        assert _row(second)["status"] == "approved" and "refunded" not in _fee(second), "the other session is untouched"
        # The second session was photographed: only ITS line is then refused a refund, not the first's.
        run(server.db.bookings.update_one({"id": second["id"]}, {"$set": {"status": "completed"}}))
        run(fee_online.assert_refundable(order, line))
        other = {"item_id": "i2", "kind": "photo_session", "ref_id": f"ps:{second['id']}"}
        assert "already happened" in _refused(lambda: run(fee_online.assert_refundable(order, other)), 409).detail
