"""A photo package's "charge sales tax" switch.

Every photo package used to be taxed like merchandise, with no way to say
otherwise. The owner decides per package now (their accountant's call: a
framed print is a taxable good, photos delivered only as downloads may not
be). What these pin:

  * a package is taxed unless its switch is off, and one saved before the
    switch existed is still taxed;
  * with the switch off the register charges no tax on that package and says
    why on the sale, while another package on the same price list is taxed
    as before;
  * changing the switch reaches an order that is not paid yet, in both
    directions, and never changes an order that is already paid;
  * the switch is not shown on the public price list.
"""
import _test_env  # noqa: F401 — must run before `import server`
from unittest.mock import patch

import pytest
import server
from _test_loop import run
from domains.photo_orders import engine
from test_photo_special_orders import TAG, _auth, _cleanup, _create, _email, _http, _special_body, _staff  # noqa: F401 — _cleanup tidies this file's rows too

RATE = 6.75
PACKAGES = [
    {"name": "3 Edited Digitals", "price": 30, "digitals": 3, "taxable": False},
    {"name": "8x10 Framed Print", "price": 35, "digitals": 0, "print": "8×10"},          # no switch sent: taxed
]


@pytest.fixture(autouse=True)
def _tax_on():
    prev = run(server.db.settings.find_one({}, {"_id": 0, "sales_tax": 1})) or {}
    run(server.db.settings.update_one({}, {"$set": {"sales_tax": {"enabled": True, "rate_pct": RATE, "label": "Sales Tax"}}}, upsert=True))
    yield
    run(server.db.settings.update_one({}, {"$set": {"sales_tax": prev.get("sales_tax") or {"enabled": False}}}, upsert=True))


def _order(base, owner, key):
    r = run(_http.post(base, json={"primary_contact": "Walk Up", "email": _email(), "package_key": key}, headers=_auth(owner)))
    assert r.status_code == 200, r.text
    return r.json()["order"]


def _preview(base, owner, order):
    return run(_http.post(f"{base}/{order['id']}/preview", headers=_auth(owner))).json()


def _switch(owner, sp, key, taxable):
    packages = [dict(pk) for pk in run(server.db.photo_specials.find_one({"id": sp["id"]}, {"_id": 0}))["photo_packages"]]
    next(pk for pk in packages if pk["key"] == key)["taxable"] = taxable
    body = {**_special_body(), "name": sp["name"], "dates": sp["dates"], "photo_packages": packages}
    r = run(_http.put(f"/api/admin/photo-specials/{sp['id']}", json=body, headers=_auth(owner)))
    assert r.status_code == 200, r.text
    return r.json()


def test_a_package_with_the_tax_switch_off_is_sold_with_no_tax_and_the_others_are_taxed_as_before():
    owner = _staff()
    sp = _create(owner, photo_packages=PACKAGES)
    assert [(pk["key"], pk["taxable"]) for pk in sp["photo_packages"]] == [("3-edited-digitals", False), ("8x10-framed-print", True)]
    pub = run(_http.get(f"/api/public/photo-specials/{sp['slug']}")).json()
    assert all("taxable" not in p for p in pub["packages"]), "the public price list says nothing about tax"
    base = f"/api/admin/photo-specials/{sp['id']}/photo-orders"

    digital, framed = _order(base, owner, "3-edited-digitals"), _order(base, owner, "8x10-framed-print")
    untaxed = _preview(base, owner, digital)
    assert (untaxed["subtotal"], untaxed["tax_amount"], untaxed["total"]) == (30.0, 0.0, 30.0)
    taxed = _preview(base, owner, framed)
    assert (taxed["subtotal"], taxed["tax_amount"], taxed["total"]) == (35.0, 2.36, 37.36)

    # Paid at the register: no tax on the sale, and the sale says why.
    run(server.db.cash_drawer_sessions.insert_one({"date": server.business_today().isoformat(), "opened_by": TAG,
                                                   "opening_cash": 100.0, "opened_at": server.now_iso()}))

    async def _noop(*a, **k):
        return None
    with patch.object(server, "_issue_pos_token", new=_noop):
        pay = run(_http.post(f"{base}/{digital['id']}/checkout", headers=_auth(owner),
                             json={"tenders": [{"method": "cash", "amount": 30.0, "tendered_amount": 30.0}], "idempotency_key": "tax-switch-0001"}))
    assert pay.status_code == 200, pay.text
    paid = pay.json()["order"]
    assert (paid["status"], paid["tax_amount"], paid["total"]) == ("paid", 0.0, 30.0)
    line = run(server.db.pos_sales.find_one({"id": paid["pos_sale_id"]}, {"_id": 0}))["line_items"][0]
    assert line["taxable"] is False and line["tax_exempt_reason"] == engine.NO_TAX_REASON

    # The switch is turned back ON: an order not paid yet is taxed again; the one already paid is not touched.
    waiting = _order(base, owner, "3-edited-digitals")
    assert _preview(base, owner, waiting)["tax_amount"] == 0.0
    _switch(owner, sp, "3-edited-digitals", True)
    again = _preview(base, owner, waiting)
    assert (again["tax_amount"], again["total"]) == (2.03, 32.03)
    still = run(server.db.photo_special_orders.find_one({"id": digital["id"]}, {"_id": 0}))
    assert (still["tax_amount"], still["total"]) == (0.0, 30.0)

    # ...and OFF again, for the framed print this time: its unpaid order follows at once, before any new order is made.
    _switch(owner, sp, "8x10-framed-print", False)
    off = _preview(base, owner, framed)
    assert (off["subtotal"], off["tax_amount"], off["total"]) == (35.0, 0.0, 35.0)


def test_a_package_saved_before_the_switch_existed_is_still_taxed():
    assert engine.package_tax({"key": "old", "name": "Old", "price": 30}) == {"taxable": True, "tax_exempt_reason": None}
    assert engine.package_tax({"taxable": False}) == {"taxable": False, "tax_exempt_reason": engine.NO_TAX_REASON}
    assert engine.PhotoPackageIn(name="No switch sent", price=30).taxable is True
    # The price list an older screen sends (no `taxable` at all) saves every package as taxed.
    saved = engine.normalize_packages([engine.PhotoPackageIn(name="3 Edited Digitals", price=30, digitals=3)], None)
    assert saved[0]["taxable"] is True
