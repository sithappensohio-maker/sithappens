"""Photo session credits: a prepaid photography pack, and paying a session's fee with it.

"From Paws to Grown" is $125 for three studio sessions. These pin the money
and the walls around it:

  * a photography pack sold ANY way (the client's page, one at a time, the
    register, the online Shop) becomes photography credits, never daycare
    ones, and the Credit Audit sees them as an ordinary pool that balances;
  * one credit pays for one session of a type that takes credits, writes no
    income (the pack's sale was the income) and confirms the session;
  * each pet past the ones the price covers still pays the extra-pet fee, in
    money, the usual ways, and only that money is income;
  * the credit comes back whole when the session is cancelled, however late,
    and when an unpaid hold runs out before the rest was paid;
  * a photo credit can never pay for anything else, no other credit can pay
    for a session, only the payer's own credit is used, and two presses at
    the same moment spend one credit.

Stripe is faked (the helpers of the Video Session tests).
"""
import asyncio
import contextlib
import datetime as dt
import uuid

import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`
import email_service
import server
from _test_loop import run
from domains.photography import fee as fees, fee_online, service_fields, session_credit, sessions
from test_credit_pack_display_fields import _OpenRegisterDay, _pack
from test_video_session_in_person import DESK, TRAINER, register_open  # noqa: F401
from test_video_session_payment import OWNER, _checkout, _land, _refused, stripe_and_settings  # noqa: F401

TAG = "TEST_PHOTO_CREDIT"
G = vars(server)
VACCINES = {"rabies": "2035-01-01", "dhpp": "2035-01-01", "bordetella": "2035-01-01"}
_days = iter(range(9, 56))
PACK = dict(qty=3, price=125.0, service_type="photography")


def _open_day():
    """A day of its own for each call, on which photography is open 9 to 4."""
    settings = run(server.get_settings())
    closed = set(settings.get("closed_dates") or [])
    while True:
        day = server.business_today() + dt.timedelta(days=next(_days))
        row = server._service_hours_for_date(settings, "photography", day)
        if not row.get("closed") and day.isoformat() not in closed and row.get("open", "09:00") <= "09:00" and row.get("close", "17:00") >= "16:00":
            return day.isoformat()


def _service(name="Sit Pretty", **photo):
    fields = {"included_pets": 1, "max_pets": 3, "extra_pet_fee": 15, "accepts_credit": True, **photo}
    doc = {"id": str(uuid.uuid4()), "slug": f"{TAG.lower()}-{uuid.uuid4().hex[:6]}", "name": f"{TAG} {name}",
           "service_type": "photography", "base_price": 50.0, "duration_minutes": 30, "capacity_per_slot": 1, "active": True,
           "tag": TAG, "photo": service_fields.clean(service_fields.PhotoServiceIn(**fields).model_dump(), "photography")}
    run(server.db.services.insert_one(dict(doc)))
    return doc


@contextlib.contextmanager
def _family(dogs=("Biscuit",), **client_fields):
    cid = f"{TAG}-c-{uuid.uuid4().hex[:8]}"
    run(server.db.clients.insert_one({"id": cid, "name": f"{TAG} Robin Vale", "email": f"{uuid.uuid4().hex[:8]}@example.com",
                                      "client_status": "active", "created_at": "2026-01-01T00:00:00Z", **client_fields}))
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
                     "waiver_signatures", "credit_lots", "credit_adjustments", "pos_sales"):
            run(server.db[coll].delete_many({"client_id": cid}))
        run(server.db.retail_sales.delete_many({"shop_order_id": {"$in": orders}}))
        run(server.db.photo_sessions.delete_many({"session_key": {"$in": keys}}))
        run(server.db.notification_log.delete_many({"session_key": {"$in": keys}}))
        run(server.db.email_outbox.delete_many({"on_success.meta.session_key": {"$in": keys}}))
        run(server.db.dogs.delete_many({"owner_id": cid}))
        run(server.db.clients.delete_many({"id": cid}))


@pytest.fixture
def sent(monkeypatch):
    """Emails caught instead of sent, each stamped as delivered the way a real send is."""
    out = []

    async def capture(*, slug, to_email, ctx=None, rows=None, on_success=None, **kw):
        out.append({"slug": slug, "to": to_email})
        if on_success:
            await email_service._apply_outbox_success(on_success)
        return True
    monkeypatch.setattr(email_service, "_dispatch", capture)
    return out


@pytest.fixture(scope="module", autouse=True)
def _tidy():
    yield
    run(server.db.services.delete_many({"tag": TAG}))


def _sell(user, pack, quantity=1):
    """The pack sold from the client's page, the way staff usually sell one."""
    body = server.SellCreditPacksBulkIn(items=[server.SellCreditPackItem(pack_id=pack["id"], quantity=quantity)], payment_method="card")
    return run(server.sell_credit_packs_bulk(user["client_id"], body, OWNER))


def _balances(user):
    c = run(server.db.clients.find_one({"id": user["client_id"]}, {"_id": 0})) or {}
    return {k: float(c.get(k) or 0) for k in ("credits", "training_credits", "boarding_credits", "photography_credits")}


def _photo(user):
    return _balances(user)["photography_credits"]


def _lots(user):
    """What is left on the client's photography lots (the ledger the balance must equal)."""
    rows = run(server.db.credit_lots.find({"client_id": user["client_id"], "service_type": "photography"}, {"_id": 0}).to_list(50))
    return round(sum(float(r.get("qty_remaining") or 0) for r in rows), 2)


def _income(user):
    rows = run(server.db.retail_sales.find({"client_id": user["client_id"]}, {"_id": 0}).to_list(50))
    return sorted((r.get("source_kind"), r["amount"]) for r in rows)


def _book(user, svc, day, when="10:00", *, by=None):
    body = server.BookingIn(dog_id=user["dog_id"], date=day, service_type="photography", service_id=svc["id"], time=when)
    return run(server.create_booking(body=body, user=by or user))


def _book_all(user, svc, day, when="11:00", *, by=None):
    body = server.BookingGroupIn(dogs=[{"dog_id": d} for d in user["dog_ids"]], date=day, service_type="photography",
                                 service_id=svc["id"], time=when)
    made = run(server.create_booking_group(body=body, user=by or user))
    return {"id": made["bookings"][0]["id"], "group_id": made["group_id"], "ids": [b["id"] for b in made["bookings"]]}


def _row(booking_id):
    return run(server.db.bookings.find_one({"id": booking_id}, {"_id": 0}))


def _fee(booked):
    return (run(server.db.photo_sessions.find_one({"session_key": sessions.key_of(booked)}, {"_id": 0})) or {}).get("fee") or {}


def _lapse(booked):
    past = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=1)).isoformat()
    run(server.db.bookings.update_many({"$or": [{"id": booked["id"]}, {"group_id": booked.get("group_id") or "-"}]},
                                       {"$set": {fees.HOLD: past}}))


# ───────────────────────────── the pack is a photography credit, however it is sold

def test_a_photography_pack_is_photography_credits_however_it_is_sold_and_the_audit_balances():
    with _family() as user, _pack(name=f"{TAG} From Paws to Grown", **PACK) as pack, _OpenRegisterDay(TAG):
        assert pack["service_type"] == "photography" and pack["value_each"] == round(125 / 3, 2)

        # 1. From the client's page (the usual way).
        out = _sell(user, pack)
        assert _balances(user) == {"credits": 0.0, "training_credits": 0.0, "boarding_credits": 0.0, "photography_credits": 3.0}
        assert out["receipt"]["totals"]["photography"] == {"qty": 3, "price": 125.0} and out["receipt"]["totals"]["daycare"]["qty"] == 0
        # 2. One at a time.
        run(server.sell_credit_pack(user["client_id"], server.SellCreditPackIn(pack_id=pack["id"], payment_method="card"), OWNER))
        assert _balances(user)["photography_credits"] == 6.0 and _balances(user)["credits"] == 0.0
        # 3. At the Front Desk register, and voiding that sale takes exactly those back.
        sale = run(server.create_pos_sale(server.PosSaleIn(
            client_id=user["client_id"], lines=[server.PosSaleLineIn(kind="credit_pack", pack_id=pack["id"], qty=1)],
            tenders=[server.PosSaleTenderIn(method="card", amount=125.0)], idempotency_key=f"{TAG}-{uuid.uuid4()}"), OWNER))
        assert _balances(user)["photography_credits"] == 9.0 and _balances(user)["credits"] == 0.0
        run(server.void_pos_sale(sale["pos_sale_id"], server.PosSaleVoidIn(reason=f"{TAG} rung wrong", idempotency_key=f"{TAG}-void-{uuid.uuid4()}"), OWNER))
        assert _balances(user)["photography_credits"] == 6.0 and _balances(user)["credits"] == 0.0
        # 4. In the online Shop (the step that grants the credits once the card is paid).
        order = {"id": str(uuid.uuid4()), "client_id": user["client_id"]}
        line = {"item_id": str(uuid.uuid4()), "ref_id": pack["id"], "quantity": 1, "unit_price": 125.0, "list_unit_price": 125.0}
        run(server._fulfill_shop_credit_pack_line(order, line))
        run(server._fulfill_shop_credit_pack_line(order, line))   # the same order arriving twice grants once
        assert _balances(user) == {"credits": 0.0, "training_credits": 0.0, "boarding_credits": 0.0, "photography_credits": 9.0}

        # Every lot says what it is, the ledger equals the balance, and the money was income once, at each sale.
        lots = run(server.db.credit_lots.find({"client_id": user["client_id"]}, {"_id": 0}).to_list(50))
        assert {lot["service_type"] for lot in lots} == {"photography"} and _lots(user) == 9.0
        assert all(kind == "credit_pack_sale" for kind, _amount in _income(user) if kind != "pos_sale_void")

        # The Credit Audit sees an ordinary pool that balances, not "unknown" lots.
        row = next(r for r in run(server._credit_reconciliation_report())["clients"] if r["id"] == user["client_id"])
        assert row["overall_status"] == "match" and row["issues"] == [] and row["unknown_lots"]["lot_count"] == 0
        assert (row["pools"]["photography"]["displayed"], row["pools"]["photography"]["lot_remaining"], row["pools"]["photography"]["variance"]) == (9.0, 9.0, 0.0)
        assert row["pools"]["daycare"]["displayed"] == 0.0

        # Staff can add or take one by hand, and it stays a real, backed credit.
        run(server.adjust_client_credits(user["client_id"], server.CreditAdjustIn(photography=1, note="A gift session"), OWNER))
        assert (_photo(user), _lots(user)) == (10.0, 10.0)
        run(server.adjust_client_credits(user["client_id"], server.CreditAdjustIn(photography=-2, note="Entered twice"), OWNER))
        assert (_photo(user), _lots(user), _balances(user)["credits"]) == (8.0, 8.0, 0.0)
        # ...and the audit's repair tool accepts the pool.
        run(server.repair_client_credit_ledger_route(user["client_id"], server.CreditLedgerRepairIn(service_type="photography", target_balance=3, note="test"), OWNER))
        assert (_photo(user), _lots(user)) == (3.0, 3.0)
        with pytest.raises(HTTPException) as err:
            run(server.repair_client_credit_ledger_route(user["client_id"], server.CreditLedgerRepairIn(service_type="grooming", target_balance=1), OWNER))
        assert err.value.status_code == 400


# ───────────────────────────── one credit pays one session

def test_one_credit_pays_a_session_confirms_it_and_writes_no_income(sent):
    svc = _service()
    with _family() as user, _pack(name=f"{TAG} From Paws to Grown", **PACK) as pack, _OpenRegisterDay(TAG):
        _sell(user, pack)
        day = _open_day()
        booked = _book(user, svc, day)
        assert _row(booked["id"])[fees.HOLD], "a pay-to-book session starts as an unpaid hold"

        # The services list and the session both tell the client a credit can pay for it.
        listed = {s["id"]: s for s in run(server.list_services(user=user))}[svc["id"]]
        assert listed["photo_session_credits"] == 3 and listed["session_fee"]["accepts_credit"] is True and listed["session_fee"]["credit_covers"] == 50.0
        shown = run(server.portal_photo_fee(booked["id"], user))
        assert shown["use_credit"] == {"available": 3, "covers": 50.0, "remaining": 0.0} and shown["price"] == 50.0
        mine = run(server.portal_photo_sessions(user))
        assert mine["studio"]["session_credits"] == 3 and mine["upcoming"][0]["fee"]["use_credit"]["covers"] == 50.0

        paid = run(server.portal_photo_fee_credit(booked["id"], user))
        assert (paid["state"], paid["paid_how"], paid["price"], paid["credit_value"], paid["full_price"]) == ("paid", "credit", 0.0, 50.0, 50.0)
        assert paid["pay"] is None and paid["use_credit"] is None and paid["hold_until"] is None
        assert fees.HOLD not in _row(booked["id"]), "it is a real booking now, not a hold"
        assert (_photo(user), _lots(user)) == (2.0, 2.0)
        assert [m["slug"] for m in sent].count("photo_session_confirmed") == 1

        # The money was income once, the day the pack was sold. The session adds none.
        assert _income(user) == [("credit_pack_sale", 125.0)]
        fee = _fee(booked)
        assert fee["paid"] is True and fee["paid_amount"] == 0.0 and fee["credit"]["value"] == 50.0 and fee["credit"]["by_client"] is True
        assert len(fee["credit"]["redemptions"]) == 1 and fee["credit"]["redemptions"][0]["qty"] == 1

        # Pressing it again, by the client or the desk, spends nothing more.
        again = run(server.portal_photo_fee_credit(booked["id"], user))
        assert again["state"] == "paid" and run(server.admin_photo_fee_credit(booked["id"], DESK))["state"] == "paid"
        assert (_photo(user), _lots(user)) == (2.0, 2.0) and [m["slug"] for m in sent].count("photo_session_confirmed") == 1
        # Staff see how it was paid, and check-out has nothing left to charge for the session.
        studio = run(server.admin_photo_session(booked["id"], OWNER))
        assert (studio["fee"]["state"], studio["fee"]["paid_how"], studio["fee"]["credit_value"]) == ("paid", "credit", 50.0)
        assert "fee_paid_credit" in [e["kind"] for e in studio["timeline"]]
        assert run(fees.at_checkout(G, _row(booked["id"]))) is True
        assert _income(user) == [("credit_pack_sale", 125.0)] and _photo(user) == 2.0


def test_each_extra_pet_still_pays_its_fee_in_money_and_only_that_money_is_income(register_open, sent):
    svc = _service(pay_when="at_session")   # $50 covers one pet, +$15 for each pet after
    with _family(dogs=("Biscuit", "Clover")) as user, _pack(name=f"{TAG} From Paws to Grown", **PACK) as pack:
        _sell(user, pack)
        booked = _book_all(user, svc, _open_day(), by=OWNER)
        before = run(server.admin_photo_fee(booked["id"], DESK))
        assert (before["price"], before["use_credit"]) == (65.0, {"available": 3, "covers": 50.0, "remaining": 15.0})

        # Who may: taking payment is the permission, as for money.
        assert _refused(lambda: run(server.admin_photo_fee_credit(booked["id"], TRAINER)), 403)
        part = run(server.admin_photo_fee_credit(booked["id"], DESK))
        assert (part["state"], part["price"], part["credit_value"], part["full_price"], part["use_credit"]) == ("unpaid", 15.0, 50.0, 65.0, None)
        assert (_photo(user), _lots(user)) == (2.0, 2.0)
        # Check-out refuses while the extra-pet fee is owed, and says the right amount.
        assert "$15.00 session fee hasn't been paid" in _refused(lambda: run(fees.at_checkout(G, _row(booked["id"]))), 409).detail

        # The rest is taken the usual way; a second credit is not offered or taken.
        took = run(server.admin_photo_fee_pay(booked["id"], server.PhotoFeePayIn(method="cash", tendered_amount=20.0), DESK))
        assert (took["state"], took["paid_amount"], took["taken"]["amount"], took["taken"]["change"]) == ("paid", 15.0, 15.0, 5.0)
        assert _income(user) == [("credit_pack_sale", 125.0), ("photo_session_fee", 15.0)]
        assert _photo(user) == 2.0

        # Cancelling it: the credit comes back, and the $15 is what staff hand back.
        done = run(server.cancel_booking(booked["ids"][0], False, OWNER))
        assert "refund" not in done or not done.get("refund"), "one dog leaving a two-dog session moves nothing"
        assert _photo(user) == 2.0
        done = run(server.cancel_booking(booked["ids"][1], False, OWNER))
        assert done["refund"]["credits_returned"] == 1 and (done["refund"]["state"], done["refund"]["amount"]) == ("manual", 15.0)
        assert (_photo(user), _lots(user)) == (3.0, 3.0)
        assert run(server.admin_photo_session(booked["id"], OWNER))["fee"]["credit_returned"] is True


def test_paying_the_rest_online_charges_only_the_extra_pet_fee(sent):
    svc = _service()
    with _family(dogs=("Biscuit", "Clover")) as user, _pack(name=f"{TAG} From Paws to Grown", **PACK) as pack, _OpenRegisterDay(TAG):
        _sell(user, pack)
        booked = _book_all(user, svc, _open_day())
        part = run(server.portal_photo_fee_credit(booked["id"], user))
        assert (part["state"], part["price"]) == ("unpaid", 15.0) and part["hold_until"], "the time is still only held until the rest is paid"
        assert part["pay"] == {"kind": "photo_session", "ref_id": f"ps:{booked['group_id']}", "amount": 15.0}
        assert "photo_session_confirmed" not in [m["slug"] for m in sent], "not confirmed until the rest is paid"
        line = server.ShopCartItemIn(kind="photo_session", ref_id=fee_online.ref_id_for(sessions.key_of(booked)), quantity=1)
        order, _a, _s = _land(_checkout(user, [line]))
        assert order["total"] == 15.0
        fee = _fee(booked)
        assert fee["paid"] is True and fee["paid_amount"] == 15.0 and fee["credit"]["value"] == 50.0
        assert _income(user) == [("credit_pack_sale", 125.0), ("photo_session_fee", 15.0)]
        assert [m["slug"] for m in sent].count("photo_session_confirmed") == 1 and _photo(user) == 2.0


# ───────────────────────────── the credit comes back

def test_the_credit_comes_back_whole_when_the_session_is_cancelled_however_late(sent):
    # A session type that keeps half the fee when cancelled with less than 30 days' notice: a credit is never "kept".
    svc = _service(change_notice_hours=720, late_cancel_refund_pct=50)
    with _family() as user, _pack(name=f"{TAG} From Paws to Grown", **PACK) as pack, _OpenRegisterDay(TAG):
        _sell(user, pack)
        booked = _book(user, svc, _open_day())
        run(server.portal_photo_fee_credit(booked["id"], user))
        assert _photo(user) == 2.0
        offered = run(server.portal_photo_sessions(user))["upcoming"][0]["change"]
        assert offered["can_cancel"] and offered["cancel"]["late"] is False and offered["cancel"]["kept"] == 0.0
        assert offered["cancel"]["words"] == "Your photo session credit goes back on your account."

        out = run(server.portal_photo_session_cancel(booked["id"], server.PhotoClientCancelIn(agreed=False), user))
        assert out["session_cancelled"] is True and out["refund"] == {"state": "credit", "amount": 0.0, "credits_returned": 1}
        assert out["message"] == "Your session is cancelled. Your photo session credit is back on your account."
        assert (_photo(user), _lots(user)) == (3.0, 3.0)
        fee = _fee(booked)
        assert fee["credit"]["returned_at"] and "refunded" not in fee and "refund_parts" not in fee
        assert _income(user) == [("credit_pack_sale", 125.0)], "no money moved, so no refund is written"
        # It went back to the lot it came from, and only once.
        assert run(session_credit.give_back(G, sessions.key_of(booked), fee, None, "again")) is False
        assert (_photo(user), _lots(user)) == (3.0, 3.0)
        lots = run(server.db.credit_lots.find({"client_id": user["client_id"]}, {"_id": 0}).to_list(10))
        assert len(lots) == 1 and lots[0]["qty_remaining"] == 3

        # The same session type can be booked again with the credit that came back.
        again = _book(user, svc, _open_day())
        assert run(server.portal_photo_fee_credit(again["id"], user))["state"] == "paid" and _photo(user) == 2.0


def test_a_credit_on_a_hold_that_runs_out_before_the_rest_is_paid_comes_back():
    svc = _service()
    with _family(dogs=("Biscuit", "Clover")) as user, _pack(name=f"{TAG} From Paws to Grown", **PACK) as pack, _OpenRegisterDay(TAG):
        _sell(user, pack)
        booked = _book_all(user, svc, _open_day())
        run(server.portal_photo_fee_credit(booked["id"], user))
        assert (_photo(user), _fee(booked)["price"]) == (2.0, 15.0)
        _lapse(booked)
        assert run(fees.release_lapsed(G)) == 2, "both dogs' rows are let go"
        assert (_photo(user), _lots(user)) == (3.0, 3.0)
        assert run(server.db.bookings.count_documents({"client_id": user["client_id"]})) == 0
        assert run(server.db.photo_sessions.count_documents({"session_key": booked["group_id"]})) == 0

        # A pet leaving so the credit covers everything settles it (and it stops being a hold that can run out).
        again = _book_all(user, svc, _open_day())
        run(server.portal_photo_fee_credit(again["id"], user))
        run(server.cancel_booking(again["ids"][1], False, user))
        settled = run(server.portal_photo_fee(again["ids"][0], user))
        assert (settled["state"], settled["paid_how"], settled["price"]) == ("paid", "credit", 0.0)
        assert fees.HOLD not in _row(again["ids"][0]) and _photo(user) == 2.0
        assert run(fees.release_lapsed(G)) == 0 and _row(again["ids"][0])["status"] == "approved"


# ───────────────────────────── the walls around it

def test_a_photo_credit_only_ever_pays_an_eligible_photography_session():
    takes, plain = _service("Takes credits"), _service("No credits", accepts_credit=False)
    with _family() as user, _family(credits=5, boarding_credits=4, training_credits=3) as other, \
            _pack(name=f"{TAG} From Paws to Grown", **PACK) as pack, _OpenRegisterDay(TAG):
        _sell(user, pack)
        # Daycare, boarding and training credits can't pay a session: `other` has those and no photo credit.
        run(server.db.credit_lots.insert_many([
            {"id": str(uuid.uuid4()), "client_id": other["client_id"], "service_type": kind, "qty_total": n, "qty_remaining": n,
             "value_each": 30.0, "purchased_at": server.now_iso()} for kind, n in (("daycare", 5), ("boarding", 4), ("training", 3))]))
        theirs = _book(other, takes, _open_day())
        assert run(server.portal_photo_fee(theirs["id"], other))["use_credit"] is None
        assert "no photo session credit" in _refused(lambda: run(server.portal_photo_fee_credit(theirs["id"], other)), 409).detail
        assert _balances(other) == {"credits": 5.0, "training_credits": 3.0, "boarding_credits": 4.0, "photography_credits": 0.0}
        assert _fee(theirs).get("credit") is None and _fee(theirs)["price"] == 50.0

        # A session type that does not take credits is not offered one and refuses one.
        no = _book(user, plain, _open_day())
        assert run(server.portal_photo_fee(no["id"], user))["use_credit"] is None
        assert "can't be paid for with a photo session credit" in _refused(lambda: run(server.portal_photo_fee_credit(no["id"], user)), 409).detail
        assert "photo_session_credits" not in {s["id"]: s for s in run(server.list_services(user=user))}[plain["id"]]
        assert (_photo(user), _lots(user)) == (3.0, 3.0)

        # Nobody else can spend this client's credit, and nobody can spend it on someone else's session.
        mine = _book(user, takes, _open_day())
        with pytest.raises(HTTPException) as err:
            run(server.portal_photo_fee_credit(mine["id"], other))
        assert err.value.status_code == 404 and _photo(user) == 3.0

        # A photo credit is never taken for a visit: not at check-out, not by Log Service.
        assert server._service_base_credit_units_for_booking({"service_type": "photography", "date": mine["date"]}) == 0
        assert run(server._consume_credit_lots(user["client_id"], 1, "daycare"))[2] == 0, "a photography lot is not a daycare lot"
        dog = run(server.db.dogs.find_one({"id": user["dog_id"]}, {"_id": 0}))
        assert "doesn't use credits" in _refused(lambda: run(server._spend_credit_on_logged_service(dog, takes)), 400).detail
        assert (_photo(user), _lots(user)) == (3.0, 3.0)

        # Two presses at the very same moment spend one credit.
        async def both():
            return await asyncio.gather(session_credit.use(G, mine["id"], user), session_credit.use(G, mine["id"], user),
                                        return_exceptions=True)
        results = run(both())
        assert not any(isinstance(r, Exception) and not isinstance(r, HTTPException) for r in results), results
        assert (_photo(user), _lots(user)) == (2.0, 2.0) and _fee(mine)["paid"] is True

        # A fee that is already paid or waived takes no credit.
        waived = _book(user, takes, _open_day(), by=OWNER)
        run(server.admin_photo_fee_waive(waived["id"], server.PhotoFeeWaiveIn(reason="A gift"), OWNER))
        assert "already paid (or waived)" in _refused(lambda: run(server.admin_photo_fee_credit(waived["id"], DESK)), 409).detail
        assert (_photo(user), _lots(user)) == (2.0, 2.0)


def test_the_session_type_setting_is_saved_and_off_unless_chosen():
    assert service_fields.PhotoServiceIn().accepts_credit is False, "a credit bought for one session type must not buy every type"
    svc = _service("Editable", accepts_credit=False)
    body = server.ServiceIn(name=svc["name"], service_type="photography", base_price=50.0, duration_minutes=30,
                            photo=service_fields.PhotoServiceIn(included_pets=2, max_pets=3, extra_pet_fee=15, accepts_credit=True))
    run(server.update_service(svc["id"], body, OWNER))
    saved = run(server.db.services.find_one({"id": svc["id"]}, {"_id": 0}))
    assert service_fields.accepts_credit(saved) is True
    # A credit pays the session with the pets its price covers: two here, so only the third pays extra.
    assert service_fields.credit_cover(saved) == 50.0
    assert session_credit.split(saved, 2) == {"full": 50.0, "covers": 50.0, "remaining": 0.0}
    assert session_credit.split(saved, 3) == {"full": 65.0, "covers": 50.0, "remaining": 15.0}
    assert fees.describe(saved)["accepts_credit"] is True and fees.describe(svc)["accepts_credit"] is False
