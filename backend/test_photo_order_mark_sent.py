"""Marking a photo order sent by hand.

The photos sometimes reach the customer some other way (handed over at the
desk, sent from ShootProof itself). "Mark sent" records that WITHOUT emailing
anyone. What this pins:

  * a paid order becomes "sent", with who and when, and no email goes out;
  * pressing it again changes nothing (same sent_at);
  * an unpaid order is refused, and stays unpaid;
  * "Not sent yet" (status back to ready) clears the by-hand sent record.
"""
import _test_env  # noqa: F401 — must run before `import server`
from unittest.mock import patch

import server
from _test_loop import run
from test_photo_special_orders import _auth, _cleanup, _create, _http, _staff  # noqa: F401 — _cleanup tidies this file's rows too


def _order(owner, paid=True):
    sp = _create(owner)
    base = f"/api/admin/photo-specials/{sp['id']}/photo-orders"
    r = run(_http.post(base, json={"primary_contact": "Walk Up", "email": "walkup@example.com", "dogs": ["Biscuit"],
                                    "package_key": "3-edited-digitals"}, headers=_auth(owner)))
    assert r.status_code == 200, r.text
    order = r.json()["order"]
    if paid:
        run(server.db.photo_special_orders.update_one({"id": order["id"]}, {"$set": {"status": "paid", "total": 32.03, "pos_sale_id": "sale-1"}}))
    return base, order


def test_mark_sent_records_it_and_emails_nobody():
    owner = _staff()
    base, order = _order(owner)
    import email_service
    mailed = []

    async def capture(**kw):
        mailed.append(kw)
        return True
    with patch.object(email_service, "send_event_photos_ready", new=capture):
        r = run(_http.post(f"{base}/{order['id']}/mark-sent", headers=_auth(owner)))
        assert r.status_code == 200, r.text
        got = r.json()["order"]
        assert got["status"] == "sent" and got["sent_at"] and got["sent_manually"] is True
        assert got["sent_by"]["id"] == owner["id"]
        assert r.json()["summary"]["sent"] == 1 and r.json()["summary"]["to_send"] == 0

        again = run(_http.post(f"{base}/{order['id']}/mark-sent", headers=_auth(owner)))
        assert again.status_code == 200 and again.json()["order"]["sent_at"] == got["sent_at"]
    assert mailed == [], "marking sent by hand emails nobody"

    back = run(_http.patch(f"{base}/{order['id']}", json={"status": "ready"}, headers=_auth(owner)))
    assert back.status_code == 200 and back.json()["order"]["status"] == "ready"
    assert not back.json()["order"]["sent_at"] and not back.json()["order"]["sent_manually"]


def test_an_unpaid_order_cannot_be_marked_sent():
    owner = _staff()
    base, order = _order(owner, paid=False)
    r = run(_http.post(f"{base}/{order['id']}/mark-sent", headers=_auth(owner)))
    assert r.status_code == 409
    kept = run(server.db.photo_special_orders.find_one({"id": order["id"]}, {"_id": 0, "status": 1}))
    assert kept["status"] == "ordered"
