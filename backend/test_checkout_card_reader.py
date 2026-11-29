"""Checking a dog out with the Stripe Terminal card reader (owner,
2026-10-18: "checking out a dog doesnt offer our card reader").

Booking checkout never had a real card-processor integration — "Card" was
always just a manual label, the same as it still is for every OTHER payment
method here. This wires up the real thing: the browser's claim that a
PaymentIntent succeeded, and for how much, is never trusted — every
checkout re-asks Stripe directly (server._verify_and_claim_booking_stripe_
terminal_charge) and consumes the PaymentIntent exactly once via a unique-
indexed claim, the same non-negotiable discipline POS's own stripe_terminal
tender already uses (see test_stripe_terminal_pos.py). Pickup merchandise
bought in the same checkout is a SEPARATE real charge — it rides the
existing POS sale-creation path, which already re-verifies independently.

A refund of a stripe_terminal-paid checkout, when there's exactly one
matching original charge, calls Stripe for a real refund before any local
record is touched; anything messier refuses rather than guessing.

Self-contained fixtures (never import another test module, including
test_stripe_terminal_pos.py) — this file defines its own minimal Stripe
fake. Disposable tag TEST_CHECKOUT_CARD_READER.
"""
import uuid
from unittest.mock import patch

import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`, see its docstring
import server
from _test_loop import run

TAG = "TEST_CHECKOUT_CARD_READER"
OWNER = {"id": f"{TAG}-owner", "role": "admin", "name": "Pat Owner"}
VAX = {"rabies": "2030-01-01", "dhpp": "2030-01-01", "bordetella": "2030-01-01"}


class _Obj(dict):
    """Same pattern test_stripe_terminal_pos.py uses — a dict subclass with
    attribute access, since the real stripe-python SDK object is NOT
    dict-like and server.py reads `pi.status`/`pi.amount_received`."""
    def __getattr__(self, item):
        try:
            return self[item]
        except KeyError as e:
            raise AttributeError(item) from e


class _StripeError(Exception):
    def __init__(self, user_message):
        super().__init__(user_message)
        self.user_message = user_message


class _FakeStripe:
    """PaymentIntent.retrieve answers from `intents` (id -> status/amount_
    received dict, or an Exception to raise). Refund.create is tracked in
    self.refunds and fails if "refund" is in `fail`."""

    def __init__(self, intents=None, fail=None):
        intents = intents or {}
        fail = fail or set()
        self.refunds = []
        outer = self

        class PaymentIntent:
            @staticmethod
            def retrieve(pi_id):
                val = intents.get(pi_id)
                if isinstance(val, Exception):
                    raise val
                return _Obj(val or {"status": "succeeded", "amount_received": 0})

        class Refund:
            @staticmethod
            def create(**kw):
                if "refund" in fail:
                    raise _StripeError("Could not refund the charge.")
                refund = {"id": f"re_{uuid.uuid4().hex[:10]}", **kw}
                outer.refunds.append(refund)
                return _Obj(refund)

        class _ErrorModule:
            StripeError = _StripeError

        self.PaymentIntent = PaymentIntent
        self.Refund = Refund
        self.error = _ErrorModule


def _terminal_enabled():
    return patch.multiple(
        server, STRIPE_TERMINAL_ENABLED=True, STRIPE_TERMINAL_READER_ID="tmr_test123", STRIPE_SECRET_KEY="sk_test_fake",
    )


def _day():
    return server.business_today().isoformat()


def _daycare_service(price=40.0):
    sid = f"{TAG}-daycare-{uuid.uuid4().hex[:6]}"
    run(server.db.services.insert_one({"id": sid, "name": f"{TAG} Daycare", "service_type": "daycare",
                                       "base_price": price, "active": True, "is_default": True}))
    return sid


def _family():
    cid = str(uuid.uuid4())
    run(server.db.clients.insert_one({"id": cid, "name": f"{TAG} family", "email": f"{uuid.uuid4().hex[:8]}@example.com",
                                      "client_status": "active", "account_balance": 0.0, "credits": 0}))
    did = str(uuid.uuid4())
    run(server.db.dogs.insert_one({"id": did, "name": f"{TAG} dog", "owner_id": cid, "breed": "Mix",
                                   "age_y": 3, "vaccines": dict(VAX)}))
    return cid, did


def _visit(svc, dog_id, hours=8):
    from datetime import datetime, timedelta, timezone
    made = run(server.create_booking(server.BookingIn(dog_id=dog_id, date=_day(), service_type="daycare", service_id=svc,
                                                       override_capacity=True, override_vaccines=True), OWNER))
    bid = made["id"]
    run(server.check_in(bid, server.CheckInIn(vaccine_ack=True), OWNER))
    ts = (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat()
    run(server.db.bookings.update_one({"id": bid}, {"$set": {"checked_in_at": ts}}))
    return bid


def _row(bid):
    return run(server.db.bookings.find_one({"id": bid}, {"_id": 0}))


def _bill(bid):
    return run(server.db.invoices.find_one({"booking_ids": bid, "status": {"$ne": "VOID"}}, {"_id": 0}))


def _payments(invoice_id):
    return run(server.db.payments.find({"invoice_id": invoice_id}, {"_id": 0}).to_list(20))


def _product(price=20.0, **overrides):
    doc = {
        "id": str(uuid.uuid4()), "name": f"{TAG} product", "description": "", "sku": "",
        "category": "", "price": price, "active": True, "archived": False,
        "show_at_register": True, "track_inventory": False, "stock_on_hand": 0,
        "category_id": None, "subcategory_id": None, "featured": False, "image_id": None,
        "taxable": False,
    }
    doc.update(overrides)
    run(server.db.pos_products.insert_one(dict(doc)))
    return doc


_made = {"clients": [], "dogs": [], "products": []}


@pytest.fixture(autouse=True)
def _open_register_day():
    """Any paid (non-credit) checkout needs today's register day open —
    same disposable fixture style test_checkout_discount.py uses, made
    self-contained here rather than relying on another test file in this
    session having already opened one."""
    day = server.business_today().isoformat()
    marker = f"{TAG}-register-{uuid.uuid4()}"
    before = run(server.db.cash_drawer_sessions.find_one_and_update(
        {"date": day}, {"$setOnInsert": {"date": day, "opening_cash": 0.0, "opened_at": server.now_iso(),
                                         "opened_by": marker, "opened_by_name": TAG, "notes": TAG}},
        upsert=True, projection={"_id": 0}))
    yield
    if before is None:
        run(server.db.cash_drawer_sessions.delete_one({"date": day, "opened_by": marker}))


def setup_function(_fn):
    run(server.db.settings.update_one({"id": "global"}, {"$set": {"sales_tax.enabled": False}}, upsert=True))


def teardown_function(_fn):
    go = _cleanup_all()
    run(go)


async def _cleanup_all():
    cids = _made["clients"]
    dids = _made["dogs"]
    if cids:
        await server.db.bookings.delete_many({"client_id": {"$in": cids}})
        for coll in ("invoices", "payments", "payment_ledger", "credit_lots", "checkout_groups", "retail_sales", "pos_sales"):
            await server.db[coll].delete_many({"client_id": {"$in": cids}})
        await server.db.clients.delete_many({"id": {"$in": cids}})
    if dids:
        await server.db.dogs.delete_many({"id": {"$in": dids}})
    if _made["products"]:
        await server.db.pos_products.delete_many({"id": {"$in": _made["products"]}})
    await server.db.booking_checkout_stripe_terminal_claims.delete_many({"booking_id": {"$exists": True}, "amount": {"$exists": True}})
    # The default daycare service each test makes: left behind, it becomes the
    # "default" price for whichever test file runs next.
    await server.db.services.delete_many({"id": {"$regex": f"^{TAG}-daycare-"}})
    _made["clients"] = []
    _made["dogs"] = []
    _made["products"] = []


def _setup_visit(price=40.0):
    svc = _daycare_service(price)
    cid, did = _family()
    _made["clients"].append(cid)
    _made["dogs"].append(did)
    bid = _visit(svc, did)
    return bid, cid


def _reader_checkout(extra=None):
    fields = {"use_credits": False, "payment_method": "stripe_terminal",
              "payment_status": "paid", "payment_provider_ref": "pi_test1"}
    fields.update(extra or {})
    return server.CheckoutIn(**fields)


# ───────────────────────────────────────────────────── stay-only checkout ──

def test_a_matching_succeeded_charge_checks_the_dog_out_and_records_the_real_processor_ref():
    bid, _ = _setup_visit(40.0)
    fake = _FakeStripe({"pi_test1": {"status": "succeeded", "amount_received": 4000}})
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        run(server.check_out(bid, _reader_checkout(), OWNER))
    row = _row(bid)
    assert row["payment_status"] == "paid"
    assert row["payment_method"] == "stripe_terminal"
    assert row["payment_provider_ref"] == "pi_test1"
    bill = _bill(bid)
    pays = _payments(bill["id"])
    cash_row = next(p for p in pays if p["amount"] > 0)
    assert cash_row["method"] == "stripe_terminal"
    assert cash_row["processor"] == "stripe_terminal"
    assert cash_row["processor_payment_id"] == "pi_test1"
    # The exact validation FastAPI performs on the way out to the browser —
    # calling server.check_out directly (as every test above does) skips
    # straight past it, which is exactly how a real prod bug shipped: the
    # DB write succeeded, but BookingOut.payment_method's own Literal had
    # never been taught "stripe_terminal", so the response itself 500'd on
    # a real, successfully-charged checkout (ResponseValidationError).
    validated = server.BookingOut.model_validate(row)
    assert validated.payment_method == "stripe_terminal"


def test_an_amount_mismatch_refuses_and_checks_out_nothing():
    bid, _ = _setup_visit(40.0)
    # The reader actually charged $30, but the stay is $40 — the server must
    # never trust the client's say-so about what matches what.
    fake = _FakeStripe({"pi_test1": {"status": "succeeded", "amount_received": 3000}})
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        with pytest.raises(HTTPException) as e:
            run(server.check_out(bid, _reader_checkout(), OWNER))
    assert e.value.status_code == 400 and "doesn't match" in e.value.detail
    assert _row(bid)["status"] != "completed"
    assert _bill(bid) is None


def test_an_unsuccessful_payment_intent_is_refused():
    bid, _ = _setup_visit(40.0)
    fake = _FakeStripe({"pi_test1": {"status": "requires_payment_method", "amount_received": 0}})
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        with pytest.raises(HTTPException) as e:
            run(server.check_out(bid, _reader_checkout(), OWNER))
    assert e.value.status_code == 400 and "has not completed" in e.value.detail


def test_a_missing_provider_ref_is_refused():
    bid, _ = _setup_visit(40.0)
    fake = _FakeStripe({})
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        with pytest.raises(HTTPException) as e:
            run(server.check_out(bid, _reader_checkout(extra={"payment_provider_ref": None}), OWNER))
    assert e.value.status_code == 400 and "Missing" in e.value.detail


def test_the_same_payment_intent_cannot_pay_for_two_different_checkouts():
    bid1, _ = _setup_visit(40.0)
    bid2, _ = _setup_visit(40.0)
    fake = _FakeStripe({"pi_test1": {"status": "succeeded", "amount_received": 4000}})
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        run(server.check_out(bid1, _reader_checkout(), OWNER))
        with pytest.raises(HTTPException) as e:
            run(server.check_out(bid2, _reader_checkout(), OWNER))
    assert e.value.status_code == 400 and "already applied" in e.value.detail
    assert _row(bid2)["status"] != "completed"


def test_feature_gate_off_refuses_even_a_real_looking_charge():
    bid, _ = _setup_visit(40.0)
    fake = _FakeStripe({"pi_test1": {"status": "succeeded", "amount_received": 4000}})
    with patch.multiple(server, STRIPE_TERMINAL_ENABLED=False), patch.object(server, "stripe", fake):
        with pytest.raises(HTTPException) as e:
            run(server.check_out(bid, _reader_checkout(), OWNER))
    assert e.value.status_code == 400 and "not enabled" in e.value.detail


def test_the_reader_cannot_be_split_against_a_partial_tab_payment():
    bid, _ = _setup_visit(40.0)
    fake = _FakeStripe({"pi_test1": {"status": "succeeded", "amount_received": 2000}})
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        with pytest.raises(HTTPException) as e:
            run(server.check_out(bid, _reader_checkout(extra={
                "payment_status": "paid_partial", "amount_paid": 20.0,
            }), OWNER))
    assert e.value.status_code == 400 and "full amount" in e.value.detail


# ─────────────────────────────────────────── pickup merchandise, own charge ─

def test_merchandise_bought_at_pickup_is_its_own_separately_verified_charge():
    bid, _ = _setup_visit(40.0)
    product = _product(price=20.0)
    _made["products"].append(product["id"])
    fake = _FakeStripe({
        "pi_stay": {"status": "succeeded", "amount_received": 4000},
        "pi_goods": {"status": "succeeded", "amount_received": 2000},
    })
    body = server.CheckoutIn(
        use_credits=False, payment_method="stripe_terminal", payment_status="paid",
        payment_provider_ref="pi_stay",
        retail_payment_method="stripe_terminal", retail_payment_provider_ref="pi_goods",
        retail_lines=[server.PosSaleLineIn(kind="retail", product_id=product["id"], qty=1)],
        retail_idempotency_key=f"{TAG}-{uuid.uuid4().hex}",
    )
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        run(server.check_out(bid, body, OWNER))
    row = _row(bid)
    assert row["payment_provider_ref"] == "pi_stay"  # the stay never claims the goods' PaymentIntent
    sale = run(server.db.pos_sales.find_one({}, {"_id": 0}, sort=[("created_at", -1)]))
    assert sale["tenders"][0]["method"] == "stripe_terminal"
    assert sale["tenders"][0]["provider_ref"] == "pi_goods"
    assert sale["tenders"][0]["amount"] == 20.0


def test_the_goods_charge_is_independently_amount_checked_too():
    bid, _ = _setup_visit(40.0)
    product = _product(price=20.0)
    _made["products"].append(product["id"])
    fake = _FakeStripe({
        "pi_stay": {"status": "succeeded", "amount_received": 4000},
        # The reader actually charged $5 for a $20 item — the goods' own
        # verification (inside the ordinary POS sale path) must catch this
        # independently of the stay's own (correct) charge.
        "pi_goods": {"status": "succeeded", "amount_received": 500},
    })
    body = server.CheckoutIn(
        use_credits=False, payment_method="stripe_terminal", payment_status="paid",
        payment_provider_ref="pi_stay",
        retail_payment_method="stripe_terminal", retail_payment_provider_ref="pi_goods",
        retail_lines=[server.PosSaleLineIn(kind="retail", product_id=product["id"], qty=1)],
        retail_idempotency_key=f"{TAG}-{uuid.uuid4().hex}",
    )
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        with pytest.raises(HTTPException) as e:
            run(server.check_out(bid, body, OWNER))
    assert e.value.status_code == 400
    # Pickup merchandise is validated BEFORE the stay is touched at all.
    assert _row(bid)["status"] != "completed"


# ──────────────────────────────────────────────────────── refund wiring ──

def test_refunding_a_reader_paid_checkout_calls_stripe_for_real():
    bid, _ = _setup_visit(40.0)
    fake = _FakeStripe({"pi_test1": {"status": "succeeded", "amount_received": 4000}})
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        run(server.check_out(bid, _reader_checkout(), OWNER))
        run(server.booking_refund(bid, server.BookingRefundIn(
            amount=15.0, payment_method="stripe_terminal", reason="Courtesy partial refund"), OWNER))
    assert len(fake.refunds) == 1
    assert fake.refunds[0]["payment_intent"] == "pi_test1"
    assert fake.refunds[0]["amount"] == 1500
    bill = _bill(bid)
    pays = _payments(bill["id"])
    refund_row = next(p for p in pays if p["amount"] < 0)
    assert refund_row["processor"] == "stripe_terminal"
    assert refund_row["processor_payment_id"] == fake.refunds[0]["id"]


def test_a_failed_stripe_refund_leaves_nothing_recorded():
    bid, _ = _setup_visit(40.0)
    fake = _FakeStripe({"pi_test1": {"status": "succeeded", "amount_received": 4000}}, fail={"refund"})
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        run(server.check_out(bid, _reader_checkout(), OWNER))
        before = _row(bid)
        with pytest.raises(HTTPException) as e:
            run(server.booking_refund(bid, server.BookingRefundIn(
                amount=15.0, payment_method="stripe_terminal", reason="Courtesy partial refund"), OWNER))
    assert e.value.status_code == 400 and "try again" in e.value.detail.lower()
    assert _row(bid).get("financial_refund_total") == before.get("financial_refund_total")


def test_refunding_as_stripe_terminal_with_no_matching_original_charge_refuses_rather_than_guesses():
    # Checked out with plain cash — there is no card-reader charge to find.
    bid, _ = _setup_visit(40.0)
    run(server.check_out(bid, server.CheckoutIn(use_credits=False, payment_method="cash", payment_status="paid"), OWNER))
    with pytest.raises(HTTPException) as e:
        run(server.booking_refund(bid, server.BookingRefundIn(
            amount=10.0, payment_method="stripe_terminal", reason="Trying to auto-refund a cash visit"), OWNER))
    assert e.value.status_code == 400 and "Could not automatically find" in e.value.detail


# ───────────────────────────── a household: one swipe pays for every dog ──
# (owner, 2026-11-29: "the reader worked took the payment but didnt check
# the dogs out" — two dogs, one $150 charge. Each dog used to check the whole
# charge against its own share, so a household could never check out.)

def _household(price=40.0):
    svc = _daycare_service(price)
    cid, d1 = _family()
    d2 = str(uuid.uuid4())
    run(server.db.dogs.insert_one({"id": d2, "name": f"{TAG} dog two", "owner_id": cid, "breed": "Mix",
                                   "age_y": 3, "vaccines": dict(VAX)}))
    _made["clients"].append(cid)
    _made["dogs"].extend([d1, d2])
    return _visit(svc, d1), _visit(svc, d2)


def test_one_reader_charge_checks_out_a_whole_household():
    b1, b2 = _household(40.0)
    real = server._verify_and_claim_booking_stripe_terminal_charge
    asked = []

    async def spy(**kw):
        asked.append(kw["amount"])
        return await real(**kw)

    # The wrong amount first: refused, and nobody is checked out.
    fake = _FakeStripe({"pi_test1": {"status": "succeeded", "amount_received": 1}})
    with _terminal_enabled(), patch.object(server, "stripe", fake), \
            patch.object(server, "_verify_and_claim_booking_stripe_terminal_charge", spy):
        with pytest.raises(HTTPException) as e:
            run(server.check_out_group(b1, _reader_checkout(), OWNER))
    assert e.value.status_code == 400 and "doesn't match" in e.value.detail
    assert len(asked) == 1, "the charge is checked once for the household, not once per dog"
    total = asked[0]
    assert total >= 40.0, "checked against both dogs together, not one dog's share"
    for bid in (b1, b2):
        assert _row(bid)["status"] != "completed"

    # The household's real total: both dogs leave on the one charge.
    fake = _FakeStripe({"pi_test1": {"status": "succeeded", "amount_received": int(round(total * 100))}})
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        out = run(server.check_out_group(b1, _reader_checkout(), OWNER))
    assert out["count"] == 2
    for bid in (b1, b2):
        row = _row(bid)
        assert row["status"] == "completed" and row["payment_status"] == "paid"
        assert row["payment_method"] == "stripe_terminal" and row["payment_provider_ref"] == "pi_test1"
    claims = run(server.db.booking_checkout_stripe_terminal_claims.find(
        {"payment_intent_id": "pi_test1"}, {"_id": 0}).to_list(5))
    assert len(claims) == 1 and abs(claims[0]["amount"] - total) < 0.005
    bill = _bill(b1)
    assert bill and b2 in bill["booking_ids"], "one bill for the household"
    card_rows = [p for p in _payments(bill["id"]) if p["method"] == "stripe_terminal"]
    assert abs(sum(p["amount"] for p in card_rows) - total) < 0.005
    assert {p["processor_payment_id"] for p in card_rows} == {"pi_test1"}

    # Refunding one dog back to the card: the bill has a payment row per dog,
    # but they are one charge — that used to be refused as "can't find the one".
    assert len(card_rows) == 2
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        run(server.booking_refund(b2, server.BookingRefundIn(
            amount=10.0, payment_method="stripe_terminal", reason="Courtesy partial refund"), OWNER))
    assert len(fake.refunds) == 1
    assert fake.refunds[0]["payment_intent"] == "pi_test1" and fake.refunds[0]["amount"] == 1000


def test_a_checkout_that_fails_after_the_card_was_checked_frees_the_charge_for_the_retry(monkeypatch):
    bid, _ = _setup_visit(40.0)
    real = server._check_out_locked

    async def fails_at_the_end(*a, **kw):
        await real(*a, **kw)
        raise HTTPException(status_code=500, detail="Something broke after the card was checked.")

    fake = _FakeStripe({"pi_test1": {"status": "succeeded", "amount_received": 4000}})
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        monkeypatch.setattr(server, "_check_out_locked", fails_at_the_end)
        with pytest.raises(HTTPException):
            run(server.check_out(bid, _reader_checkout(), OWNER))
        assert _row(bid)["status"] != "completed"
        monkeypatch.setattr(server, "_check_out_locked", real)
        run(server.check_out(bid, _reader_checkout(), OWNER))   # used to be "already applied to a different checkout"
    assert _row(bid)["payment_provider_ref"] == "pi_test1"


# ─────────────────────────── finding a payment that was taken but not used ──

class _Listing:
    def __init__(self, rows):
        self.rows = rows

    def auto_paging_iter(self):
        return iter(self.rows)


def _pi(pi_id, cents, **over):
    doc = {"id": pi_id, "status": "succeeded", "amount_received": cents, "created": 1795000000,
           "payment_method_types": ["card_present"],
           "latest_charge": {"refunded": False, "amount_refunded": 0,
                             "payment_method_details": {"card_present": {"brand": "visa", "last4": "4242"}}}}
    doc.update(over)
    return doc


def test_unused_reader_payments_are_found_by_amount_and_used_ones_are_left_out():
    bid, _ = _setup_visit(40.0)
    fake = _FakeStripe({"pi_used": {"status": "succeeded", "amount_received": 4000}})
    fake.PaymentIntent.list = staticmethod(lambda **kw: _Listing([
        _pi("pi_used", 4000),                                   # already paid for a checkout
        _pi("pi_free", 4000),                                   # taken, never used
        _pi("pi_other_amount", 5500),
        _pi("pi_online", 4000, payment_method_types=["card"]),  # not a reader payment
        _pi("pi_refunded", 4000, latest_charge={"refunded": True, "amount_refunded": 4000}),
        _pi("pi_waiting", 4000, status="requires_payment_method"),
    ]))
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        run(server.check_out(bid, _reader_checkout(extra={"payment_provider_ref": "pi_used"}), OWNER))
        out = run(server.list_unapplied_stripe_terminal_charges(amount=40.0, user=OWNER))
    assert [c["payment_intent_id"] for c in out["charges"]] == ["pi_free"]
    assert out["charges"][0]["amount"] == 40.0 and out["charges"][0]["card"] == "Visa ending 4242"


def test_a_household_on_a_holiday_is_shown_the_total_the_server_charges():
    """The holiday rate is added to EVERY dog at checkout. The screen used to add
    it for the pressed dog only, so the reader was charged too little and the
    checkout was refused after the card went through."""
    before = run(server.db.settings.find_one({"id": "global"}, {"_id": 0, "day_to_day": 1})) or {}
    run(server.db.settings.update_one({"id": "global"}, {"$set": {
        "day_to_day.seasonal.holiday_surcharges": [{"date": _day(), "multiplier": 1.25, "label": f"{TAG} holiday"}],
        "day_to_day.seasonal.peak_season_ranges": [],
        "day_to_day.money.round_to_dollar": False,
        "day_to_day.money.late_pickup_fee_per_15min": 0,
    }}, upsert=True))
    try:
        for press in (0, 1):   # whichever dog's button is pressed, the total is the same
            pair = _household(40.0)
            pressed_id, other_id = pair[press], pair[1 - press]
            preview = run(server.checkout_group_preview(pressed_id, OWNER))
            mine = next(r for r in preview["bookings"] if r["id"] == pressed_id)
            others = [r for r in preview["bookings"] if r["id"] != pressed_id]
            assert len(others) == 1 and others[0]["checkout_preview_modifier"] > 0, "the other dog's holiday rate is in the preview"
            # What the checkout screen adds up: every dog's price, the pressed dog's
            # surcharge (the preview's own figure when its sibling discount is already
            # in the preview), and each other dog's surcharge.
            my_surcharge = (mine["checkout_preview_modifier"] if mine["checkout_preview_discount"] > 0
                            else run(server.money_modifier_preview(pressed_id, OWNER))["modifier_total"])
            screen_total = round(
                sum(float(r["checkout_preview_total"]) for r in preview["bookings"])
                + float(my_surcharge) + sum(float(r["checkout_preview_modifier"]) for r in others), 2)
            fake = _FakeStripe({"pi_test1": {"status": "succeeded", "amount_received": int(round(screen_total * 100))}})
            with _terminal_enabled(), patch.object(server, "stripe", fake):
                out = run(server.check_out_group(pressed_id, _reader_checkout(), OWNER))
            assert abs(out["total"] - screen_total) < 0.005
            assert _row(other_id)["status"] == "completed"
            run(server.db.booking_checkout_stripe_terminal_claims.delete_many({"payment_intent_id": "pi_test1"}))
    finally:
        if "day_to_day" in before:
            run(server.db.settings.update_one({"id": "global"}, {"$set": {"day_to_day": before["day_to_day"]}}))
        else:
            run(server.db.settings.update_one({"id": "global"}, {"$unset": {"day_to_day": ""}}))


# ───────── one card payment is never used twice, or offered to the wrong customer ──
# (sweep finding 5, 2026-11-29)

def test_a_payment_still_being_rung_up_elsewhere_is_not_offered_but_this_familys_own_is():
    import time
    bid, cid = _setup_visit(40.0)
    just_now = int(time.time()) - 60
    fake = _FakeStripe({})
    fake.PaymentIntent.list = staticmethod(lambda **kw: _Listing([
        _pi("pi_register_now", 4000, created=just_now, metadata={"started_from": "register"}),      # a sale open at the Register
        _pi("pi_other_family_now", 4000, created=just_now, metadata={"started_from": "checkout", "family_id": "someone-else"}),
        _pi("pi_mine_now", 4000, created=just_now, metadata={"started_from": "checkout", "family_id": cid}),
        _pi("pi_register_old", 4000, metadata={"started_from": "register"}),                        # long abandoned
        _pi("pi_before_tags", 4000),                                                                 # taken before charges were tagged
    ]))
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        out = run(server.list_unapplied_stripe_terminal_charges(amount=40.0, booking_id=bid, user=OWNER))
    got = {c["payment_intent_id"]: c["started_from"] for c in out["charges"]}
    assert got == {"pi_mine_now": "this_family", "pi_register_old": "register", "pi_before_tags": ""}


def test_a_charge_used_on_a_register_sale_cannot_pay_for_a_checkout():
    bid, _ = _setup_visit(40.0)
    run(server.db.stripe_terminal_payment_claims.insert_one(
        {"id": str(uuid.uuid4()), "payment_intent_id": "pi_test1", "pos_sale_id": f"{TAG}-sale", "amount": 40.0}))
    fake = _FakeStripe({"pi_test1": {"status": "succeeded", "amount_received": 4000}})
    try:
        with _terminal_enabled(), patch.object(server, "stripe", fake):
            with pytest.raises(HTTPException) as e:
                run(server.check_out(bid, _reader_checkout(), OWNER))
        assert e.value.status_code == 400 and "Register sale" in e.value.detail
        assert _row(bid)["status"] != "completed"
        assert run(server.db.booking_checkout_stripe_terminal_claims.find_one({"payment_intent_id": "pi_test1"})) is None
    finally:
        run(server.db.stripe_terminal_payment_claims.delete_many({"payment_intent_id": "pi_test1"}))


def test_a_short_daycare_visit_is_shown_the_half_day_price_the_server_charges():
    """Sweep finding 9 (2026-11-29): a daycare dog here five hours or less is
    charged the half-day rate, but the checkout screen showed the full day — so
    the reader was charged the full day and the checkout refused."""
    svc = _daycare_service(40.0)
    cid, did = _family()
    _made["clients"].append(cid)
    _made["dogs"].append(did)
    bid = _visit(svc, did, hours=3)
    preview = run(server.checkout_group_preview(bid, OWNER))
    [row] = preview["bookings"]
    assert row["daycare_half_day"] is True
    shown = float(row["checkout_preview_total"]) + float(row["checkout_preview_modifier"])
    assert shown == 20.0, "half of the $40 day"
    fake = _FakeStripe({"pi_test1": {"status": "succeeded", "amount_received": int(round(shown * 100))}})
    with _terminal_enabled(), patch.object(server, "stripe", fake):
        run(server.check_out(bid, _reader_checkout(), OWNER))
    assert _row(bid)["actual_price"] == shown


def test_a_full_daycare_day_is_not_marked_half():
    bid, _ = _setup_visit(40.0)   # checked in eight hours ago
    [row] = run(server.checkout_group_preview(bid, OWNER))["bookings"]
    assert row["daycare_half_day"] is False and float(row["checkout_preview_total"]) == 40.0


def test_an_undone_checkout_remembers_its_email_went_out(monkeypatch):
    """Sweep finding 15 (2026-11-29): a refused checkout put the booking back as
    it was, forgetting the Day-in-Pictures email had already gone — so the
    checkout done again sent the family the same email twice."""
    bid, _ = _setup_visit(40.0)
    real = server._check_out_locked

    async def emails_then_fails(*a, **kw):
        await real(*a, **kw)
        await server.db.bookings.update_one({"id": bid}, {"$set": {
            "report_card_email_attempted_at": "2026-11-29T15:00:00+00:00", "report_card_email_sent_at": "2026-11-29T15:00:01+00:00"}})
        raise HTTPException(status_code=400, detail="Refused after the email went out.")

    monkeypatch.setattr(server, "_check_out_locked", emails_then_fails)
    with pytest.raises(HTTPException):
        run(server.check_out(bid, server.CheckoutIn(use_credits=False, payment_method="check", payment_status="paid"), OWNER))
    row = _row(bid)
    assert row["status"] != "completed" and not row.get("checked_out_at"), "the checkout is undone"
    assert row["report_card_email_attempted_at"] == "2026-11-29T15:00:00+00:00", "but the email is remembered"
    assert run(server._maybe_send_report_card_email(row))["reason"] == "already attempted"
