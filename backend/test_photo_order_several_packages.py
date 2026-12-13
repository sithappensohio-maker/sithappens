"""One photo order can hold several packages — e.g. a digital package plus a
print add-on. What these pin:

  * the order keeps every package with its own qty, and the flat fields
    every list, count and report reads add them up (name joined, list total,
    digitals, prints → print to make);
  * the register sale has one line per package, each taxed by its own
    package's switch, and one receipt;
  * an order with one package keeps exactly the shape it always had;
  * the same package twice, or an unknown one, is refused.
"""
import _test_env  # noqa: F401 — must run before `import server`
from unittest.mock import patch

import pytest
import server
from _test_loop import run
from test_photo_special_orders import TAG, _auth, _cleanup, _create, _email, _http, _staff  # noqa: F401

RATE = 6.75
PACKAGES = [
    {"name": "Santa Photos", "price": 20, "digitals": 3, "taxable": False},
    {"name": "8x10 Christmas Print", "price": 10, "digitals": 0, "print": "8×10"},
]


@pytest.fixture(autouse=True)
def _tax_on():
    prev = run(server.db.settings.find_one({}, {"_id": 0, "sales_tax": 1})) or {}
    run(server.db.settings.update_one({}, {"$set": {"sales_tax": {"enabled": True, "rate_pct": RATE, "label": "Sales Tax"}}}, upsert=True))
    yield
    run(server.db.settings.update_one({}, {"$set": {"sales_tax": prev.get("sales_tax") or {"enabled": False}}}, upsert=True))


def _post(base, owner, **body):
    return run(_http.post(base, json={"primary_contact": "Walk Up", "email": _email(), **body}, headers=_auth(owner)))


def test_two_packages_on_one_order_ring_up_as_two_lines_on_one_sale():
    owner = _staff()
    sp = _create(owner, photo_packages=PACKAGES)
    base = f"/api/admin/photo-specials/{sp['id']}/photo-orders"
    r = _post(base, owner, packages=[{"key": "santa-photos", "qty": 1}, {"key": "8x10-christmas-print", "qty": 2}])
    assert r.status_code == 200, r.text
    o = r.json()["order"]
    assert [(i["key"], i["qty"]) for i in o["items"]] == [("santa-photos", 1), ("8x10-christmas-print", 2)]
    assert o["package_name"] == "Santa Photos + 8x10 Christmas Print × 2"
    assert (o["qty"], o["list_total"], o["digitals"], o["print"], o["print_status"]) == (1, 40.0, 3, "8×10", "pending")
    assert r.json()["summary"]["unpaid"] == 1

    # Digitals untaxed, the print taxed: 20 + 20 × 1.0675.
    pre = run(_http.post(f"{base}/{o['id']}/preview", headers=_auth(owner))).json()
    assert (pre["subtotal"], pre["tax_amount"], pre["total"]) == (40.0, 1.35, 41.35)

    run(server.db.cash_drawer_sessions.insert_one({"date": server.business_today().isoformat(), "opened_by": TAG,
                                                   "opening_cash": 100.0, "opened_at": server.now_iso()}))

    async def _noop(*a, **k):
        return None
    with patch.object(server, "_issue_pos_token", new=_noop):
        pay = run(_http.post(f"{base}/{o['id']}/checkout", headers=_auth(owner),
                             json={"tenders": [{"method": "cash", "amount": 41.35, "tendered_amount": 50}], "idempotency_key": "several-pk-0001"}))
    assert pay.status_code == 200, pay.text
    paid = pay.json()["order"]
    assert (paid["status"], paid["total"]) == ("paid", 41.35)
    sale = run(server.db.pos_sales.find_one({"id": paid["pos_sale_id"]}, {"_id": 0}))
    lines = [(li["product_id"], li["qty"], li["taxable"]) for li in sale["line_items"]]
    assert lines == [(o["items"][0]["product_id"], 1, False), (o["items"][1]["product_id"], 2, True)]
    summary = run(_http.get(f"{base}/summary", headers=_auth(owner))).json()
    assert (summary["prints_pending"], summary["to_send"]) == (1, 1)


def test_one_package_keeps_the_shape_it_always_had():
    owner = _staff()
    sp = _create(owner, photo_packages=PACKAGES)
    base = f"/api/admin/photo-specials/{sp['id']}/photo-orders"
    old = _post(base, owner, package_key="santa-photos", qty=2).json()["order"]
    new = _post(base, owner, packages=[{"key": "santa-photos", "qty": 2}]).json()["order"]
    for o in (old, new):
        assert (o["package_name"], o["package_price"], o["qty"], o["list_total"], o["print_status"]) == ("Santa Photos", 20.0, 2, 40.0, "none")


def test_the_same_package_twice_or_an_unknown_one_is_refused():
    owner = _staff()
    sp = _create(owner, photo_packages=PACKAGES)
    base = f"/api/admin/photo-specials/{sp['id']}/photo-orders"
    assert _post(base, owner, packages=[{"key": "santa-photos"}, {"key": "santa-photos"}]).status_code == 422
    assert _post(base, owner, packages=[{"key": "santa-photos"}, {"key": "nope"}]).status_code == 422
    assert _post(base, owner).status_code == 422
