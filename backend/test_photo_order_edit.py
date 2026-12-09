"""Correcting a photo order's customer details after it is paid.

A mistyped email would send the photos to the wrong address, and a paid
order can't be deleted and made again. The order's Edit window sends only
the details that changed. What these pin:

  * a paid (or already sent) order's name, email, phone, dogs and notes can
    be corrected, and nothing else about it moves: package, price, money,
    status;
  * Send then emails the corrected address;
  * a broken email is refused and the order keeps the one it had.
"""
import _test_env  # noqa: F401 — must run before `import server`
from unittest.mock import patch

import server
from _test_loop import run
from test_photo_special_orders import _auth, _cleanup, _create, _email, _http, _staff  # noqa: F401 — _cleanup tidies this file's rows too


def _paid_order(owner):
    sp = _create(owner)
    base = f"/api/admin/photo-specials/{sp['id']}/photo-orders"
    r = run(_http.post(base, json={"primary_contact": "Walk Up", "email": "walkup@exmaple.com", "dogs": ["Biscuit"],
                                    "package_key": "3-edited-digitals"}, headers=_auth(owner)))
    assert r.status_code == 200, r.text
    order = r.json()["order"]
    # As the register leaves it once paid.
    run(server.db.photo_special_orders.update_one({"id": order["id"]}, {"$set": {"status": "paid", "total": 32.03, "receipt_number": "R-1",
                                                                                  "pos_sale_id": "sale-1"}}))
    return base, order


def test_a_paid_orders_details_can_be_corrected_and_the_photos_go_to_the_new_address():
    owner = _staff()
    base, order = _paid_order(owner)
    fixed = _email()
    r = run(_http.patch(f"{base}/{order['id']}", json={"email": fixed.upper(), "dogs": ["Biscuit", "Waffles"], "notes": "Santa hat"},
                        headers=_auth(owner)))
    assert r.status_code == 200, r.text
    after = r.json()["order"]
    assert (after["email"], after["dogs"], after["notes"]) == (fixed, ["Biscuit", "Waffles"], "Santa hat")
    # Nothing else moved.
    assert (after["status"], after["total"], after["receipt_number"], after["package_key"], after["primary_contact"]) == \
        ("paid", 32.03, "R-1", "3-edited-digitals", "Walk Up")

    import email_service
    mailed = []

    async def capture(*, to_email, event, order, link, message=""):
        mailed.append(to_email)
        return True
    with patch.object(email_service, "send_event_photos_ready", new=capture):
        r = run(_http.post(f"{base}/{order['id']}/send", json={"delivery_link": "https://drive.example/walkup"}, headers=_auth(owner)))
    assert r.status_code == 200, r.text
    assert mailed == [fixed], "the photos go to the corrected address"

    # Sent already, and the address was wrong after all: it can still be corrected, to send again.
    again = _email()
    r = run(_http.patch(f"{base}/{order['id']}", json={"email": again}, headers=_auth(owner)))
    assert r.status_code == 200 and r.json()["order"]["email"] == again and r.json()["order"]["status"] == "sent"


def test_a_broken_email_is_refused_and_the_order_keeps_its_own():
    owner = _staff()
    base, order = _paid_order(owner)
    r = run(_http.patch(f"{base}/{order['id']}", json={"email": "walkup at example"}, headers=_auth(owner)))
    assert r.status_code == 422
    kept = run(server.db.photo_special_orders.find_one({"id": order["id"]}, {"_id": 0, "email": 1}))
    assert kept["email"] == "walkup@exmaple.com"
