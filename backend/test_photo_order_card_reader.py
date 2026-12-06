"""A photo order paid on the card reader (domains/photo_orders/engine.py).

The order's checkout hands the reader's charge to the ordinary register sale,
which is what re-checks it with Stripe and uses it once. What these pin:

  * a charge that went through for the order's total pays it, and the sale
    carries the charge; sending the same charge again changes nothing;
  * one charge never pays two orders;
  * a charge that did not go through, or is for a different amount, pays
    nothing and is not used up;
  * a card charged for an order that was paid another way meanwhile is NOT
    reported as paid: the desk is told it was not used, and it is left free
    to be refunded;
  * with the reader switched off, or no charge named, nothing is taken;
  * "card" is still only a record: it never needs or keeps a charge.
"""
import uuid
from unittest.mock import patch

import pytest

import _test_env  # noqa: F401 — must run before `import server`
import server
from _test_loop import run
from test_photo_special_orders import _auth, _cleanup, _create, _email, _http, _reserve, _staff  # noqa: F401
from test_stripe_terminal_pos import _FakeStripe, _noop, _open_register_day, _terminal_enabled

READER = "stripe_terminal"


@pytest.fixture(autouse=True)
def _tidy():
    made = []
    yield made
    sales = [o["pos_sale_id"] for o in run(server.db.photo_special_orders.find({"id": {"$in": made}}, {"_id": 0, "pos_sale_id": 1}).to_list(50)) if o.get("pos_sale_id")]
    run(server.db.stripe_terminal_payment_claims.delete_many({"pos_sale_id": {"$in": sales}}))
    run(server.db.pos_sale_claims.delete_many({"pos_sale_id": {"$in": sales}}))
    run(server.db.retail_sales.delete_many({"pos_sale_id": {"$in": sales}}))
    run(server.db.pos_sales.delete_many({"id": {"$in": sales}}))


def _order(made, owner, sp=None):
    sp = sp or _create(owner)
    base = f"/api/admin/photo-specials/{sp['id']}/photo-orders"
    r = run(_http.post(base, headers=_auth(owner), json={"primary_contact": "Pat Reader", "email": _email(), "dogs": ["Biscuit"],
                                                         "package_key": sp["photo_packages"][0]["key"]}))
    assert r.status_code == 200, r.text
    order = r.json()["order"]
    made.append(order["id"])
    total = run(_http.post(f"{base}/{order['id']}/preview", headers=_auth(owner))).json()["total"]
    return sp, base, order, total


def _pay(base, order, user, tender, key=None):
    return run(_http.post(f"{base}/{order['id']}/checkout", headers=_auth(user),
                          json={"tenders": [tender], "idempotency_key": key or f"reader-{tender.get('provider_ref') or uuid.uuid4().hex}"}))


def _status(order):
    return run(server.db.photo_special_orders.find_one({"id": order["id"]}, {"_id": 0}))["status"]


def _claim(pi):
    return run(server.db.stripe_terminal_payment_claims.find_one({"payment_intent_id": pi}, {"_id": 0}))


def _cents(total):
    return int(round(total * 100))


def test_a_charge_that_went_through_pays_the_order_once(_tidy):
    owner = _staff()
    sp, base, order, total = _order(_tidy, owner)
    _, _, second, _ = _order(_tidy, owner, sp)
    pi = f"pi_{uuid.uuid4().hex[:12]}"
    tender = {"method": READER, "amount": total, "provider_ref": pi}
    fake = _FakeStripe({pi: {"status": "succeeded", "amount_received": _cents(total)}})
    with _open_register_day(), _terminal_enabled(), patch.object(server, "stripe", fake), patch.object(server, "_issue_pos_token", new=_noop):
        paid = _pay(base, order, owner, tender)
        assert paid.status_code == 200, paid.text
        got = paid.json()["order"]
        assert got["status"] == "paid" and got["receipt_number"] and got["total"] == total
        sale = run(server.db.pos_sales.find_one({"id": got["pos_sale_id"]}, {"_id": 0}))
        assert [(t["method"], t["amount"], t["provider_ref"]) for t in sale["tenders"]] == [(READER, total, pi)]
        assert _claim(pi)["pos_sale_id"] == got["pos_sale_id"], "the charge is used up by this sale"
        assert paid.json()["pos"]["pos_open_drawer_token"] is None, "a card sale does not open the cash drawer"

        # The screen sends the same charge again (a second press, or "Save the payment again"): nothing changes.
        again = _pay(base, order, owner, tender)
        assert again.status_code == 200 and again.json()["order"]["pos_sale_id"] == got["pos_sale_id"]
        assert run(server.db.pos_sales.count_documents({"tenders.provider_ref": pi})) == 1

        # The same charge can never pay a different order.
        other = _pay(base, second, owner, tender, key=f"reader-{pi}-b")
        assert other.status_code == 409 and "already applied" in other.json()["detail"]
        assert _status(second) == "ordered"
    assert fake.refunds == [] and fake.created_intents == [], "the order's checkout never charges or refunds a card itself"


@pytest.mark.parametrize("intent,said", [
    ({"status": "requires_payment_method", "amount_received": 0}, "has not completed"),
    ({"status": "succeeded", "amount_received": 100}, "doesn't match"),
])
def test_a_charge_that_did_not_go_through_or_is_the_wrong_amount_pays_nothing(_tidy, intent, said):
    owner = _staff()
    _, base, order, total = _order(_tidy, owner)
    pi = f"pi_{uuid.uuid4().hex[:12]}"
    with _open_register_day(), _terminal_enabled(), patch.object(server, "stripe", _FakeStripe({pi: intent})), patch.object(server, "_issue_pos_token", new=_noop):
        r = _pay(base, order, owner, {"method": READER, "amount": total, "provider_ref": pi})
    assert r.status_code == 400 and said in r.json()["detail"], r.text
    assert _status(order) == "ordered" and _claim(pi) is None


def test_a_card_charged_for_an_order_paid_another_way_meanwhile_is_not_called_paid(_tidy):
    owner = _staff()
    _, base, order, total = _order(_tidy, owner)
    pi = f"pi_{uuid.uuid4().hex[:12]}"
    fake = _FakeStripe({pi: {"status": "succeeded", "amount_received": _cents(total)}})
    with _open_register_day(), _terminal_enabled(), patch.object(server, "stripe", fake), patch.object(server, "_issue_pos_token", new=_noop):
        # Someone else took a check for it while the customer was at the reader.
        assert _pay(base, order, owner, {"method": "check", "amount": total}, key=f"check-{uuid.uuid4().hex}").status_code == 200
        late = _pay(base, order, owner, {"method": READER, "amount": total, "provider_ref": pi})
        assert late.status_code == 409, late.text
        assert "already paid another way" in late.json()["detail"] and "Refund it to the card" in late.json()["detail"]
        assert _claim(pi) is None, "left unused, so the desk can refund it"
        # ...and the desk's refund of that unused charge goes through.
        back = run(_http.post(f"/api/pos/terminal/charges/{pi}/refund-unused", headers=_auth(owner)))
        assert back.status_code == 200 and back.json()["refunded"] is True
        assert [r["payment_intent"] for r in fake.refunds] == [pi]
    run(server.db.stripe_terminal_payment_claims.delete_many({"payment_intent_id": pi}))
    assert run(server.db.pos_sales.count_documents({"id": run(server.db.photo_special_orders.find_one({"id": order["id"]}))["pos_sale_id"]})) == 1


def test_no_charge_named_or_the_reader_switched_off_takes_nothing(_tidy):
    owner = _staff()
    _, base, order, total = _order(_tidy, owner)
    pi = f"pi_{uuid.uuid4().hex[:12]}"
    fake = _FakeStripe({pi: {"status": "succeeded", "amount_received": _cents(total)}})
    with _open_register_day(), patch.object(server, "stripe", fake), patch.object(server, "_issue_pos_token", new=_noop):
        with _terminal_enabled():
            missing = _pay(base, order, owner, {"method": READER, "amount": total})
            assert missing.status_code == 400 and "payment reference" in missing.json()["detail"]
        with patch.multiple(server, STRIPE_TERMINAL_ENABLED=False):
            off = _pay(base, order, owner, {"method": READER, "amount": total, "provider_ref": pi})
            assert off.status_code == 400 and "not enabled" in off.json()["detail"]
    assert _status(order) == "ordered" and _claim(pi) is None


def test_card_is_still_only_a_record_and_keeps_no_charge(_tidy):
    owner, viewer = _staff(), _staff(role="employee", staff_role="read_only")
    _, base, order, total = _order(_tidy, owner)
    pi = f"pi_{uuid.uuid4().hex[:12]}"
    fake = _FakeStripe({pi: Exception("the register must not ask Stripe about a recorded card")})
    assert _pay(base, order, viewer, {"method": READER, "amount": total, "provider_ref": pi}).status_code == 403
    with _open_register_day(), patch.object(server, "stripe", fake), patch.object(server, "_issue_pos_token", new=_noop):
        r = _pay(base, order, owner, {"method": "card", "amount": total, "provider_ref": pi}, key=f"card-{uuid.uuid4().hex}")
    assert r.status_code == 200, r.text
    sale = run(server.db.pos_sales.find_one({"id": r.json()["order"]["pos_sale_id"]}, {"_id": 0}))
    assert [(t["method"], t["provider_ref"]) for t in sale["tenders"]] == [("card", None)]
    assert _claim(pi) is None
