"""A desk money action is recorded once, however many times it is sent.

Sweep finding 6 (2026-11-29): selling credit packs, taking a tab payment,
selling a program and the Register's refund / cash payout had no protection
against a second press or a retry after a slow or lost answer — one payment
could become 20 credits instead of 10, with the income doubled too.

Each now takes an `idempotency_key` (server._recorded_once): the same key gets
the first answer back; the same key with different values is refused; a
request that failed frees its key; no key behaves as before.
"""
import uuid

import pytest
from fastapi import HTTPException

import _test_env  # noqa: F401 — must run before `import server`, see its docstring
import server
from _test_loop import run

from test_credit_pack_display_fields import _OpenRegisterDay, _admin_user, _client, _pack

TAG = "TEST_DESK_ONCE"


def _credits(client_id):
    doc = run(server.db.clients.find_one({"id": client_id}, {"_id": 0, "credits": 1})) or {}
    return float(doc.get("credits") or 0)


def _balance(client_id):
    doc = run(server.db.clients.find_one({"id": client_id}, {"_id": 0, "account_balance": 1})) or {}
    return round(float(doc.get("account_balance") or 0), 2)


def _lots(client_id):
    return run(server.db.credit_lots.find({"client_id": client_id}, {"_id": 0}).to_list(50))


def _sale(pack, key, quantity=1):
    return server.SellCreditPacksBulkIn(
        items=[server.SellCreditPackItem(pack_id=pack["id"], quantity=quantity)], idempotency_key=key)


def teardown_function(_fn):
    run(server.db.desk_action_claims.delete_many({"kind": {"$exists": True}, "idempotency_key": {"$regex": TAG}}))


def _key():
    return f"{TAG}-{uuid.uuid4().hex}"


def test_a_pack_sale_sent_twice_gives_the_credits_once():
    with _client() as client, _pack(qty=10, price=300.0) as pack, _OpenRegisterDay(TAG):
        key, before = _key(), _credits(client["id"])
        first = run(server.sell_credit_packs_bulk(client["id"], _sale(pack, key), _admin_user()))
        again = run(server.sell_credit_packs_bulk(client["id"], _sale(pack, key), _admin_user()))
        assert _credits(client["id"]) - before == 10, "ten credits, not twenty"
        assert len(_lots(client["id"])) == 1
        assert again.get("replayed") is True
        assert again["receipt"]["lines"] == first["receipt"]["lines"], "the retry gets the first answer"


def test_the_same_key_with_a_different_sale_is_refused():
    with _client() as client, _pack(qty=10, price=300.0) as pack, _OpenRegisterDay(TAG):
        key = _key()
        run(server.sell_credit_packs_bulk(client["id"], _sale(pack, key), _admin_user()))
        with pytest.raises(HTTPException) as e:
            run(server.sell_credit_packs_bulk(client["id"], _sale(pack, key, quantity=2), _admin_user()))
        assert e.value.status_code == 409
        assert len(_lots(client["id"])) == 1


def test_a_sale_that_failed_can_be_sent_again_with_the_same_key():
    with _client() as client, _pack(qty=10, price=300.0) as pack, _OpenRegisterDay(TAG):
        key, before = _key(), _credits(client["id"])
        missing = server.SellCreditPacksBulkIn(
            items=[server.SellCreditPackItem(pack_id=f"{TAG}-no-such-pack", quantity=1)], idempotency_key=key)
        with pytest.raises(HTTPException):
            run(server.sell_credit_packs_bulk(client["id"], missing, _admin_user()))
        assert run(server.db.desk_action_claims.find_one({"idempotency_key": f"sell-packs:{key}"})) is None
        run(server.sell_credit_packs_bulk(client["id"], _sale(pack, key), _admin_user()))   # the corrected sale goes through
        assert _credits(client["id"]) - before == 10


def test_without_a_key_nothing_changes_two_sales_are_two_sales():
    with _client() as client, _pack(qty=10, price=300.0) as pack, _OpenRegisterDay(TAG):
        before = _credits(client["id"])
        for _ in range(2):
            run(server.sell_credit_packs_bulk(client["id"], _sale(pack, None), _admin_user()))
        assert _credits(client["id"]) - before == 20


def test_a_tab_payment_sent_twice_is_taken_once():
    with _client() as client, _OpenRegisterDay(TAG):
        run(server.db.clients.update_one({"id": client["id"]}, {"$set": {"account_balance": 50.0}}))
        key = _key()
        body = server.TabPaymentIn(amount=20.0, method="check", idempotency_key=key)
        first = run(server.apply_tab_payment(client["id"], body, _admin_user()))
        again = run(server.apply_tab_payment(client["id"], body, _admin_user()))
        assert _balance(client["id"]) == 30.0, "twenty came off once, not twice"
        assert again.get("replayed") is True and (again.get("row") or {}).get("id") == (first.get("row") or {}).get("id")
        rows = run(server.db.payment_ledger.find({"client_id": client["id"]}, {"_id": 0}).to_list(20))
        assert len([r for r in rows if abs(float(r.get("amount") or 0)) == 20.0]) == 1
        run(server.db.payment_ledger.delete_many({"client_id": client["id"]}))
        run(server.db.retail_sales.delete_many({"client_id": client["id"]}))


def test_every_desk_money_form_takes_the_key():
    for model in (server.TabPaymentIn, server.SellCreditPacksBulkIn, server.SellProgramIn,
                  server.RegisterRefundIn, server.RegisterCashPayoutIn):
        assert "idempotency_key" in model.model_fields, model.__name__
    for fn in (server.apply_tab_payment, server.sell_credit_packs_bulk, server.sell_training_program,
               server.admin_register_refund, server.admin_register_cash_payout):
        assert hasattr(fn, "__wrapped__"), f"{fn.__name__} is recorded once"


# Sweep finding 16 (2026-11-29): a pack sale that failed part-way left the lots
# without the credits (or the tab charged with no packs). It is all or nothing now.

def test_a_pack_sale_that_fails_part_way_leaves_nothing_behind(monkeypatch):
    with _client() as client, _pack(qty=10, price=300.0) as pack, _OpenRegisterDay(TAG):
        cid = client["id"]
        before_credits, before_balance = _credits(cid), _balance(cid)
        real, calls = server.resolve_client_price, {"n": 0}

        async def fails_late(*a, **kw):
            calls["n"] += 1
            if calls["n"] == 2:   # the receipt step: every money step has already been written
                raise RuntimeError("database hiccup")
            return await real(*a, **kw)

        monkeypatch.setattr(server, "resolve_client_price", fails_late)
        partial = server.SellCreditPacksBulkIn(
            items=[server.SellCreditPackItem(pack_id=pack["id"], quantity=1)], payment_method="check", amount_paid=100.0)
        with pytest.raises(RuntimeError):
            run(server.sell_credit_packs_bulk(cid, partial, _admin_user()))
        assert calls["n"] == 2
        assert _lots(cid) == [], "no packs left behind"
        assert _credits(cid) == before_credits, "no credits given"
        assert _balance(cid) == before_balance, "the tab is as it was"
        assert run(server.db.payment_ledger.count_documents({"client_id": cid})) == 0
        assert run(server.db.retail_sales.count_documents({"client_id": cid})) == 0

        monkeypatch.setattr(server, "resolve_client_price", real)
        run(server.sell_credit_packs_bulk(cid, partial, _admin_user()))   # sent again: one clean sale
        assert _credits(cid) - before_credits == 10 and len(_lots(cid)) == 1
        assert _balance(cid) - before_balance == 200.0, "the unpaid $200 is on the tab once"
        run(server.db.payment_ledger.delete_many({"client_id": cid}))
        run(server.db.retail_sales.delete_many({"client_id": cid}))
